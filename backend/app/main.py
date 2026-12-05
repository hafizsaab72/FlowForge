"""FastAPI application factory.

Feature routers live in app/routers/<feature>.py and are mounted automatically: each module
must define `router = APIRouter(prefix="/v1/<feature>", tags=["<feature>"])`.
"""

from __future__ import annotations

import importlib
import logging
import pkgutil
from contextlib import asynccontextmanager

from fastapi import Depends, FastAPI
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from app import __version__, routers
from app.config import get_settings
from app.errors import error_body, install_error_handlers
from app.flowforge.ledger import purge_expired_runs
from app.quota import current_user, is_unlimited, usage_today
from app.safety import model_check_configured, model_check_required
from app.store import init_db

logging.basicConfig(level=logging.INFO, format="%(asctime)s %(levelname)s %(name)s: %(message)s")
logger = logging.getLogger("app")
# httpx logs every request URL at INFO (the Gemini provider uses httpx). Keep those loggers to warnings
# and errors so outbound calls don't flood the logs.
for _name in ("httpx", "httpcore"):
    logging.getLogger(_name).setLevel(logging.WARNING)


class CatchAllMiddleware:
    """Turns unexpected exceptions into JSON 500s *inside* CORSMiddleware, so the browser
    still receives CORS headers and the panel can show a friendly message."""

    def __init__(self, app: ASGIApp):
        self.app = app

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return
        started = False

        async def tracking_send(message: Message) -> None:
            nonlocal started
            if message["type"] == "http.response.start":
                started = True
            await send(message)

        try:
            await self.app(scope, receive, tracking_send)
        except Exception:
            logger.exception("unhandled error")
            if started:
                raise
            response = JSONResponse(
                error_body("internal_error", "Something went wrong on our side. Please try again in a moment."),
                status_code=500,
            )
            await response(scope, receive, send)


class BodySizeLimitMiddleware:
    """Rejects request bodies larger than MAX_UPLOAD_MB with a JSON 413."""

    def __init__(self, app: ASGIApp, max_bytes: int):
        self.app = app
        self.max_bytes = max_bytes

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        too_large = JSONResponse(
            error_body("payload_too_large", "That file is too large. Please choose a smaller one."), status_code=413
        )
        headers = dict(scope.get("headers") or [])
        length = headers.get(b"content-length")
        if length is not None and length.isdigit() and int(length) > self.max_bytes:
            await too_large(scope, receive, send)
            return

        received = 0

        class _TooLarge(Exception):
            pass

        async def limited_receive() -> Message:
            nonlocal received
            message = await receive()
            if message["type"] == "http.request":
                received += len(message.get("body", b""))
                if received > self.max_bytes:
                    raise _TooLarge
            return message

        try:
            await self.app(scope, limited_receive, send)
        except _TooLarge:
            await too_large(scope, receive, send)


def _include_feature_routers(app: FastAPI) -> None:
    for module_info in sorted(pkgutil.iter_modules(routers.__path__), key=lambda m: m.name):
        if module_info.name.startswith("_"):
            continue
        module = importlib.import_module(f"{routers.__name__}.{module_info.name}")
        router = getattr(module, "router", None)
        if router is not None:
            app.include_router(router)


@asynccontextmanager
async def lifespan(_: FastAPI):
    init_db()
    purge_expired_runs()
    settings = get_settings()
    logger.info(
        "starting %s %s (provider=%s model=%s origins=%s)",
        settings.app_name,
        __version__,
        settings.llm_provider,
        settings.model,
        settings.origins,
    )
    if model_check_required() and not model_check_configured():
        logger.error(
            "No model-based safety check is configured: set OPENAI_API_KEY or SAFETY_CLASSIFIER=on. "
            "Until then every AI request and glossary/palette save is refused with 503 safety_unavailable."
        )
    yield


def create_app() -> FastAPI:
    settings = get_settings()
    app = FastAPI(
        title=settings.app_name,
        version=__version__,
        lifespan=lifespan,
        docs_url=None if settings.environment == "production" else "/docs",
        redoc_url=None,
    )
    install_error_handlers(app)

    # Order matters: the last middleware added runs first. CORS must wrap everything so that
    # error responses (413, 500) still carry CORS headers.
    app.add_middleware(CatchAllMiddleware)
    app.add_middleware(BodySizeLimitMiddleware, max_bytes=settings.max_upload_bytes)
    app.add_middleware(
        CORSMiddleware,
        allow_origins=settings.origins,
        allow_credentials=False,
        allow_methods=["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
        allow_headers=["Content-Type", "X-User-Id", "Accept"],
        max_age=600,
    )

    @app.middleware("http")
    async def resource_policy(request, call_next):
        # Lets the add-on iframe (Express uses COEP: credentialless) load images served by this API.
        response = await call_next(request)
        response.headers.setdefault("Cross-Origin-Resource-Policy", "cross-origin")
        # Never let a browser reinterpret a response as another content type.
        response.headers.setdefault("X-Content-Type-Options", "nosniff")
        return response

    @app.get("/health", tags=["meta"])
    def health() -> dict:
        return {"status": "ok"}

    @app.get("/v1/meta", tags=["meta"])
    def meta() -> dict:
        return {
            "name": settings.app_name,
            "version": __version__,
            "provider": settings.llm_provider,
            "model": settings.model,
        }

    @app.get("/v1/usage", tags=["meta"])
    def usage(user_id: str = Depends(current_user)) -> dict:
        return {
            "used": usage_today(user_id),
            "limit": settings.daily_quota,
            "unlimited": is_unlimited(user_id),
        }

    _include_feature_routers(app)
    return app


app = create_app()
