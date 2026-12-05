"""Error type and handlers. Every error response has the shape:

    {"error": {"code": "machine_readable_code", "message": "Friendly text for the panel."}}

The panel shows `message` directly, so keep it short, polite and free of internals.
"""

import logging

from fastapi import FastAPI, Request
from fastapi.exceptions import RequestValidationError
from fastapi.responses import JSONResponse
from starlette.exceptions import HTTPException as StarletteHTTPException

logger = logging.getLogger("app")


class AppError(Exception):
    def __init__(self, status: int, code: str, message: str):
        super().__init__(message)
        self.status = status
        self.code = code
        self.message = message


def error_body(code: str, message: str) -> dict:
    return {"error": {"code": code, "message": message}}


_HTTP_MESSAGES = {
    401: "Please reopen the add-on and try again.",
    404: "Not found.",
    405: "Method not allowed.",
    413: "That file is too large. Please choose a smaller one.",
}


def install_error_handlers(app: FastAPI) -> None:
    @app.exception_handler(AppError)
    async def _app_error(_: Request, exc: AppError) -> JSONResponse:
        return JSONResponse(error_body(exc.code, exc.message), status_code=exc.status)

    @app.exception_handler(StarletteHTTPException)
    async def _http_error(_: Request, exc: StarletteHTTPException) -> JSONResponse:
        message = _HTTP_MESSAGES.get(exc.status_code, "Something went wrong. Please try again.")
        return JSONResponse(
            error_body(f"http_{exc.status_code}", message),
            status_code=exc.status_code,
            headers=getattr(exc, "headers", None),
        )

    @app.exception_handler(RequestValidationError)
    async def _validation_error(_: Request, exc: RequestValidationError) -> JSONResponse:
        # Log where and what kind of error only: exc.errors() also carries the rejected input,
        # which can be page text, glossary terms or protected words.
        logger.info(
            "validation error: %s", [(".".join(map(str, e.get("loc", ()))), e.get("type")) for e in exc.errors()]
        )
        return JSONResponse(
            error_body("invalid_request", "Some information is missing or invalid. Please try again."),
            status_code=422,
        )

    @app.exception_handler(Exception)
    async def _unhandled(_: Request, exc: Exception) -> JSONResponse:
        logger.exception("unhandled error", exc_info=exc)
        return JSONResponse(
            error_body("internal_error", "Something went wrong on our side. Please try again in a moment."),
            status_code=500,
        )
