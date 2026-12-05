"""LLM provider abstraction.

Feature code calls two functions and never talks to a vendor SDK directly:

    complete_json(task, system, user, schema, images=None) -> dict   # validated against `schema`
    complete_text(task, system, user, images=None) -> str

`task` is a short stable name such as "captions.generate". It selects the mock responder when
LLM_PROVIDER=mock (the default), and it shows up in logs.

Register deterministic mock output for each task next to the feature code:

    from app.llm import MockRequest, register_mock

    def _mock_captions(req: MockRequest) -> dict:
        return {"captions": ["A sunny day", "Bright and bold"]}

    register_mock("captions.generate", _mock_captions)

Without a registered responder the mock provider builds a minimal object from the schema, so
nothing breaks, but tests should register real-looking data.

Schemas: JSON Schema objects. For best results with structured outputs, give every object
"additionalProperties": false and list all properties in "required". Constraints the providers
do not enforce (minLength, maximum, ...) are stripped from the request and checked here instead.
"""

from __future__ import annotations

import base64
import contextlib
import json
import logging
from collections.abc import Callable
from dataclasses import dataclass, field
from functools import lru_cache
from typing import Any, Protocol

import jsonschema

from app.config import Settings, get_settings
from app.errors import AppError

logger = logging.getLogger("app.llm")


# ---------------------------------------------------------------------------
# Errors (all subclass AppError, so routes can let them propagate)
# ---------------------------------------------------------------------------


class LLMError(AppError):
    def __init__(self, message: str = "The AI service is busy right now. Please try again in a moment."):
        super().__init__(502, "llm_unavailable", message)


class LLMRefusal(AppError):
    def __init__(self) -> None:
        super().__init__(
            422, "llm_refused", "This request can't be completed. Please try rephrasing or using different content."
        )


class LLMInvalidOutput(AppError):
    def __init__(self) -> None:
        super().__init__(502, "llm_invalid_output", "The AI returned an unexpected result. Please try again.")


# ---------------------------------------------------------------------------
# Mock provider registry
# ---------------------------------------------------------------------------


@dataclass
class MockRequest:
    task: str
    system: str
    user: str
    schema: dict | None = None
    images: list[bytes] = field(default_factory=list)
    attempt: int = 0  # 1 on the retry after invalid output


MockResponder = Callable[[MockRequest], Any]
_MOCKS: dict[str, MockResponder] = {}


def register_mock(task: str, responder: MockResponder) -> None:
    """Register deterministic output for `task` (dict for complete_json, str for complete_text)."""
    _MOCKS[task] = responder


def unregister_mock(task: str) -> None:
    _MOCKS.pop(task, None)


def _example_from_schema(schema: dict) -> Any:
    """Smallest value that satisfies common schemas. Used when no mock is registered."""
    if "const" in schema:
        return schema["const"]
    if "enum" in schema:
        return schema["enum"][0]
    for key in ("anyOf", "oneOf"):
        if key in schema:
            return _example_from_schema(schema[key][0])
    kind = schema.get("type", "object")
    if isinstance(kind, list):
        kind = next((k for k in kind if k != "null"), "null")
    if kind == "object":
        props = schema.get("properties", {})
        required = schema.get("required", list(props))
        return {name: _example_from_schema(props[name]) for name in required if name in props}
    if kind == "array":
        count = max(schema.get("minItems", 1), 1)
        return [_example_from_schema(schema.get("items", {"type": "string"})) for _ in range(count)]
    if kind == "string":
        return "mock " * max(1, (schema.get("minLength", 4) + 4) // 5)
    if kind == "integer":
        return int(schema.get("minimum", 1))
    if kind == "number":
        return float(schema.get("minimum", 1))
    if kind == "boolean":
        return True
    return None


class Provider(Protocol):
    name: str
    model: str

    def json(self, req: MockRequest, max_tokens: int) -> Any: ...

    def text(self, req: MockRequest, max_tokens: int) -> str: ...


class MockProvider:
    name = "mock"

    def __init__(self, settings: Settings):
        self.model = settings.model

    def json(self, req: MockRequest, max_tokens: int) -> Any:
        responder = _MOCKS.get(req.task)
        if responder is None:
            return _example_from_schema(req.schema or {})
        return responder(req)

    def text(self, req: MockRequest, max_tokens: int) -> str:
        responder = _MOCKS.get(req.task)
        return str(responder(req)) if responder else f"Mock response for {req.task}."


# ---------------------------------------------------------------------------
# Helpers shared by the real providers
# ---------------------------------------------------------------------------

_UNSUPPORTED_KEYS = {
    "minLength",
    "maxLength",
    "minimum",
    "maximum",
    "exclusiveMinimum",
    "exclusiveMaximum",
    "multipleOf",
    "minItems",
    "maxItems",
    "uniqueItems",
    "pattern",
    "format",
}


def provider_schema(schema: Any) -> Any:
    """Copy of `schema` without constraints that structured outputs reject; objects get
    additionalProperties=false. Full validation still runs against the original schema."""
    if isinstance(schema, list):
        return [provider_schema(item) for item in schema]
    if not isinstance(schema, dict):
        return schema
    out = {k: provider_schema(v) for k, v in schema.items() if k not in _UNSUPPORTED_KEYS}
    if "properties" in schema:
        out["properties"] = {k: provider_schema(v) for k, v in schema["properties"].items()}
    if out.get("type") == "object" or "properties" in out:
        out["additionalProperties"] = False
    return out


def image_media_type(data: bytes) -> str:
    if data.startswith(b"\x89PNG\r\n\x1a\n"):
        return "image/png"
    if data.startswith(b"\xff\xd8\xff"):
        return "image/jpeg"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP":
        return "image/webp"
    if data[:6] in (b"GIF87a", b"GIF89a"):
        return "image/gif"
    raise AppError(415, "unsupported_image", "Please use a PNG, JPEG, WebP or GIF image.")


def _b64(data: bytes) -> str:
    return base64.standard_b64encode(data).decode("ascii")


def _parse_json(text: str) -> Any:
    try:
        return json.loads(text)
    except json.JSONDecodeError:
        return None


# ---------------------------------------------------------------------------
# Anthropic (Claude)
# ---------------------------------------------------------------------------

# Models that accept server-side refusal fallbacks ("fallbacks": "default").
_FALLBACK_MODELS = ("claude-opus-5-5", "claude-sonnet-5-5", "claude-fable-5")


class AnthropicProvider:
    name = "anthropic"

    def __init__(self, settings: Settings):
        import anthropic  # lazy import: only needed when this provider is selected

        if not settings.anthropic_api_key:
            raise RuntimeError("LLM_PROVIDER=anthropic requires ANTHROPIC_API_KEY")
        self._anthropic = anthropic
        self.model = settings.model
        self.effort = settings.llm_effort
        self.client = anthropic.Anthropic(
            api_key=settings.anthropic_api_key.get_secret_value(),
            timeout=settings.llm_timeout_seconds,
            max_retries=2,
        )

    def _create(self, req: MockRequest, max_tokens: int, output_format: dict | None):
        content: list[dict] = [
            {"type": "image", "source": {"type": "base64", "media_type": image_media_type(img), "data": _b64(img)}}
            for img in req.images
        ]
        content.append({"type": "text", "text": req.user})
        output_config: dict[str, Any] = {}
        if output_format:
            output_config["format"] = output_format
        if self.effort:
            output_config["effort"] = self.effort
        kwargs: dict[str, Any] = {
            "model": self.model,
            "max_tokens": max_tokens,
            "system": req.system,
            "messages": [{"role": "user", "content": content}],
        }
        if output_config:
            kwargs["output_config"] = output_config
        anthropic = self._anthropic
        try:
            if self.model.startswith(_FALLBACK_MODELS):
                # Re-runs a safety-classifier refusal on Anthropic's recommended fallback model.
                response = self.client.beta.messages.create(
                    **kwargs, betas=["server-side-fallback-2026-07-01"], fallbacks="default"
                )
            else:
                response = self.client.messages.create(**kwargs)
        except anthropic.BadRequestError as exc:
            logger.error("anthropic bad request (%s): %s", req.task, exc.message)
            raise LLMError("The AI couldn't process this request. Please try different content.") from exc
        except (anthropic.AuthenticationError, anthropic.PermissionDeniedError, anthropic.NotFoundError) as exc:
            logger.error("anthropic configuration error (%s): %s", req.task, exc)
            raise LLMError() from exc
        except anthropic.RateLimitError as exc:
            logger.warning("anthropic rate limited (%s)", req.task)
            raise LLMError() from exc
        except anthropic.APIStatusError as exc:
            logger.warning("anthropic status %s (%s)", exc.status_code, req.task)
            raise LLMError() from exc
        except anthropic.APIConnectionError as exc:
            logger.warning("anthropic connection error (%s): %s", req.task, exc)
            raise LLMError() from exc

        if response.stop_reason == "refusal":
            raise LLMRefusal()
        if response.stop_reason == "max_tokens":
            logger.warning("anthropic hit max_tokens (%s)", req.task)
        return "".join(block.text for block in response.content if block.type == "text")

    def json(self, req: MockRequest, max_tokens: int) -> Any:
        fmt = {"type": "json_schema", "schema": provider_schema(req.schema or {"type": "object"})}
        return _parse_json(self._create(req, max_tokens, fmt))

    def text(self, req: MockRequest, max_tokens: int) -> str:
        return self._create(req, max_tokens, None)


# ---------------------------------------------------------------------------
# OpenAI
# ---------------------------------------------------------------------------


class OpenAIProvider:
    name = "openai"

    def __init__(self, settings: Settings):
        import openai  # lazy import

        if not settings.openai_api_key:
            raise RuntimeError("LLM_PROVIDER=openai requires OPENAI_API_KEY")
        self._openai = openai
        self.model = settings.model
        self.effort = settings.llm_effort
        self.client = openai.OpenAI(
            api_key=settings.openai_api_key.get_secret_value(),
            timeout=settings.llm_timeout_seconds,
            max_retries=2,
        )

    def _create(self, req: MockRequest, max_tokens: int, text_format: dict | None) -> str:
        content: list[dict] = [{"type": "input_text", "text": req.user}]
        content += [
            {"type": "input_image", "image_url": f"data:{image_media_type(img)};base64,{_b64(img)}"}
            for img in req.images
        ]
        kwargs: dict[str, Any] = {
            "model": self.model,
            "instructions": req.system,
            "input": [{"role": "user", "content": content}],
            "max_output_tokens": max_tokens,
        }
        if text_format:
            kwargs["text"] = {"format": text_format}
        if self.effort:
            kwargs["reasoning"] = {"effort": self.effort}
        openai = self._openai
        try:
            response = self.client.responses.create(**kwargs)
        except openai.BadRequestError as exc:
            logger.error("openai bad request (%s): %s", req.task, exc)
            raise LLMError("The AI couldn't process this request. Please try different content.") from exc
        except (openai.APIStatusError, openai.APIConnectionError) as exc:
            logger.warning("openai error (%s): %s", req.task, exc)
            raise LLMError() from exc
        return response.output_text

    def json(self, req: MockRequest, max_tokens: int) -> Any:
        fmt = {
            "type": "json_schema",
            "name": req.task.replace(".", "_")[:64] or "output",
            "schema": provider_schema(req.schema or {"type": "object"}),
            "strict": False,
        }
        return _parse_json(self._create(req, max_tokens, fmt))

    def text(self, req: MockRequest, max_tokens: int) -> str:
        return self._create(req, max_tokens, None)


# ---------------------------------------------------------------------------
# Google Gemini (generateContent REST API)
# ---------------------------------------------------------------------------

GEMINI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/models"
_GEMINI_REFUSALS = {"SAFETY", "RECITATION", "BLOCKLIST", "PROHIBITED_CONTENT", "SPII", "IMAGE_SAFETY", "LANGUAGE"}


def gemini_schema(schema: Any) -> Any:
    """Rewrites a provider schema into the JSON Schema subset Gemini's responseJsonSchema accepts.

    Gemini enums hold strings or numbers only, so a nullable enum such as
    {"type": ["string", "null"], "enum": ["a", None]} becomes
    {"anyOf": [{"type": "string", "enum": ["a"]}, {"type": "null"}]}, and an enum without a type gets
    one. Validation still runs against the original schema.
    """
    if isinstance(schema, list):
        return [gemini_schema(item) for item in schema]
    if not isinstance(schema, dict):
        return schema
    out = {k: gemini_schema(v) for k, v in schema.items()}
    if "properties" in schema:
        out["properties"] = {k: gemini_schema(v) for k, v in schema["properties"].items()}
    enum = schema.get("enum")
    if isinstance(enum, list):
        values = [v for v in enum if v is not None]
        kind = out.get("type")
        kinds = kind if isinstance(kind, list) else [kind] if kind else []
        nullable = None in enum or "null" in kinds
        base = next((k for k in kinds if k != "null"), None)
        if base is None:
            base = "string" if all(isinstance(v, str) for v in values) else "number"
        inner = {k: v for k, v in out.items() if k not in ("type", "enum")}
        inner.update({"type": base, "enum": values})
        if nullable:
            return {"anyOf": [inner, {"type": "null"}]}
        return inner
    return out


class _TryNextModel(Exception):
    """This model (or the moment) failed, not the request: ask the next model in the list."""


class GeminiProvider:
    name = "gemini"

    def __init__(self, settings: Settings):
        import httpx  # lazy import

        if not settings.gemini_api_key:
            raise RuntimeError("LLM_PROVIDER=gemini requires GEMINI_API_KEY")
        self._httpx = httpx
        self.models = [m.strip() for m in settings.model.split(",") if m.strip()][:4]
        self.model = self.models[0]
        self._key = settings.gemini_api_key.get_secret_value()
        self._timeout = settings.llm_timeout_seconds

    def _body(self, req: MockRequest, max_tokens: int, schema: dict | None) -> dict[str, Any]:
        parts: list[dict] = [
            {"inlineData": {"mimeType": image_media_type(img), "data": _b64(img)}} for img in req.images
        ]
        parts.append({"text": req.user})
        config: dict[str, Any] = {
            # Thinking tokens count toward the output budget, so leave headroom for them.
            "maxOutputTokens": max_tokens + 2048,
            "thinkingConfig": {"thinkingLevel": "low"},
        }
        if schema is not None:
            config["responseMimeType"] = "application/json"
            config["responseJsonSchema"] = schema
        return {
            "systemInstruction": {"parts": [{"text": req.system}]},
            "contents": [{"role": "user", "parts": parts}],
            "generationConfig": config,
        }

    def _call(self, model: str, body: dict, task: str) -> str:
        httpx = self._httpx
        try:
            response = httpx.post(
                f"{GEMINI_BASE_URL}/{model}:generateContent",
                headers={"content-type": "application/json", "x-goog-api-key": self._key},
                json=body,
                timeout=self._timeout,
            )
        except httpx.HTTPError as exc:
            logger.warning("gemini network error (%s, %s): %s", task, model, type(exc).__name__)
            raise _TryNextModel() from exc
        status = response.status_code
        if status in (404, 408, 429) or status >= 500:
            logger.warning("gemini %s (%s, %s)", status, task, model)
            raise _TryNextModel()
        if status >= 400:
            # Bad key, bad request: not something another model would fix. Log only Google's error status
            # code (e.g. INVALID_ARGUMENT), never the body: it can echo request content.
            code = ""
            with contextlib.suppress(ValueError):
                code = str(((response.json() or {}).get("error") or {}).get("status") or "")[:40]
            logger.error("gemini rejected the request with HTTP %s %s (%s, %s)", status, code, task, model)
            raise LLMError("The AI couldn't process this request. Please try different content.")
        data = response.json() if response.content else {}
        if (data.get("promptFeedback") or {}).get("blockReason"):
            raise LLMRefusal()
        candidates = data.get("candidates") or []
        if not candidates:
            raise _TryNextModel()
        candidate = candidates[0] or {}
        finish = candidate.get("finishReason") or ""
        if finish in _GEMINI_REFUSALS:
            raise LLMRefusal()
        if finish == "MAX_TOKENS":
            logger.warning("gemini hit max tokens (%s, %s)", task, model)
        elif finish and finish != "STOP":
            raise _TryNextModel()
        parts = (candidate.get("content") or {}).get("parts") or []
        text = "".join(p.get("text", "") for p in parts if isinstance(p, dict) and not p.get("thought"))
        if not text.strip():
            raise _TryNextModel()
        return text

    def _create(self, req: MockRequest, max_tokens: int, schema: dict | None) -> str:
        body = self._body(req, max_tokens, schema)
        for model in self.models:
            try:
                return self._call(model, body, req.task)
            except _TryNextModel:
                continue
        raise LLMError()

    def json(self, req: MockRequest, max_tokens: int) -> Any:
        schema = gemini_schema(provider_schema(req.schema or {"type": "object"}))
        return _parse_json(self._create(req, max_tokens, schema))

    def text(self, req: MockRequest, max_tokens: int) -> str:
        return self._create(req, max_tokens, None)


# ---------------------------------------------------------------------------
# Public API
# ---------------------------------------------------------------------------

_PROVIDERS: dict[str, type] = {
    "mock": MockProvider,
    "anthropic": AnthropicProvider,
    "openai": OpenAIProvider,
    "gemini": GeminiProvider,
}


@lru_cache
def _provider_for(provider: str, settings_id: int) -> Provider:
    return _PROVIDERS[provider](get_settings())


def get_provider() -> Provider:
    settings = get_settings()
    return _provider_for(settings.llm_provider, id(settings))


def _validation_error(value: Any, schema: dict) -> str | None:
    if value is None:
        return "Output was not valid JSON."
    error = jsonschema.exceptions.best_match(jsonschema.Draft202012Validator(schema).iter_errors(value))
    return None if error is None else f"{error.json_path}: {error.message}"


def complete_json(
    task: str,
    system: str,
    user: str,
    schema: dict,
    images: list[bytes] | None = None,
    *,
    max_tokens: int = 8000,
) -> dict:
    """Ask the model for JSON matching `schema`. Retries once on invalid output."""
    provider = get_provider()
    req = MockRequest(task=task, system=system, user=user, schema=schema, images=list(images or []))
    for attempt in range(2):
        req.attempt = attempt
        value = provider.json(req, max_tokens)
        problem = _validation_error(value, schema)
        if problem is None:
            return value
        # Log only the JSON path: the validator message can quote model output about the user's page.
        logger.warning("invalid output for %s (attempt %d): %s", task, attempt + 1, problem.split(":", 1)[0])
        req = MockRequest(
            task=task,
            system=system,
            user=f"{user}\n\nYour previous answer did not match the required JSON schema ({problem}). "
            "Reply again with JSON that matches the schema exactly.",
            schema=schema,
            images=req.images,
        )
    raise LLMInvalidOutput()


def complete_text(
    task: str,
    system: str,
    user: str,
    images: list[bytes] | None = None,
    *,
    max_tokens: int = 4000,
) -> str:
    """Ask the model for plain text."""
    req = MockRequest(task=task, system=system, user=user, images=list(images or []))
    text = get_provider().text(req, max_tokens).strip()
    if not text:
        raise LLMInvalidOutput()
    return text
