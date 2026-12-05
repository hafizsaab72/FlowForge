"""Gemini provider wiring, tested offline by replacing httpx.post (no API key used)."""

import logging

import httpx
import pytest

from app import llm
from app.config import get_settings
from app.errors import AppError

SCHEMA = {
    "type": "object",
    "properties": {"title": {"type": "string", "maxLength": 20}},
    "required": ["title"],
    "additionalProperties": False,
}
PNG = b"\x89PNG\r\n\x1a\n" + b"0" * 16
KEY = "test-gemini-key-not-real"


def _reply(text: str, finish: str = "STOP") -> dict:
    return {"candidates": [{"finishReason": finish, "content": {"parts": [{"text": text}]}}]}


@pytest.fixture
def gemini(make_client, monkeypatch):
    make_client(LLM_PROVIDER="gemini", GEMINI_API_KEY=KEY)
    calls: list[dict] = []
    replies: list[tuple[int, dict]] = []

    def fake_post(url, headers=None, json=None, timeout=None):
        calls.append({"url": url, "headers": headers, "json": json})
        status, body = replies.pop(0)
        return httpx.Response(status, json=body, request=httpx.Request("POST", url))

    monkeypatch.setattr(httpx, "post", fake_post)
    provider = llm.GeminiProvider(get_settings())
    monkeypatch.setattr(llm, "get_provider", lambda: provider)
    return provider, calls, replies


def test_requires_key(make_client):
    make_client(LLM_PROVIDER="gemini")
    with pytest.raises(RuntimeError, match="GEMINI_API_KEY"):
        llm.GeminiProvider(get_settings())


def test_default_models_and_meta(gemini):
    provider, _, _ = gemini
    assert provider.models == ["gemini-3.5-flash-lite", "gemini-3.1-flash-lite"]
    assert provider.model == "gemini-3.5-flash-lite"


def test_json_request_shape_and_result(gemini):
    _, calls, replies = gemini
    replies.append((200, _reply('{"title": "Hello"}')))
    out = llm.complete_json("demo.task", "Be brief.", "Say hello", SCHEMA, images=[PNG])
    assert out == {"title": "Hello"}
    call = calls[0]
    assert call["url"].endswith("/gemini-3.5-flash-lite:generateContent")
    assert call["headers"]["x-goog-api-key"] == KEY
    body = call["json"]
    assert body["systemInstruction"]["parts"][0]["text"] == "Be brief."
    parts = body["contents"][0]["parts"]
    assert parts[0]["inlineData"]["mimeType"] == "image/png"
    assert parts[-1]["text"] == "Say hello"
    config = body["generationConfig"]
    assert config["responseMimeType"] == "application/json"
    assert config["thinkingConfig"] == {"thinkingLevel": "low"}
    # Unsupported constraints are stripped from what the model sees; validation still runs here.
    assert "maxLength" not in config["responseJsonSchema"]["properties"]["title"]


def test_text_has_no_schema(gemini):
    _, calls, replies = gemini
    replies.append((200, _reply("plain words")))
    assert llm.complete_text("demo.text", "sys", "user") == "plain words"
    assert "responseJsonSchema" not in calls[0]["json"]["generationConfig"]


def test_busy_model_falls_through_to_next(gemini):
    _, calls, replies = gemini
    replies += [(429, {"error": {"status": "RESOURCE_EXHAUSTED"}}), (200, _reply('{"title": "Second"}'))]
    assert llm.complete_json("demo.task", "s", "u", SCHEMA) == {"title": "Second"}
    assert calls[1]["url"].endswith("/gemini-3.1-flash-lite:generateContent")


def test_all_models_busy_is_llm_error(gemini):
    _, _, replies = gemini
    replies += [(503, {}), (500, {})]
    with pytest.raises(llm.LLMError):
        llm.complete_json("demo.task", "s", "u", SCHEMA)


def test_safety_finish_is_refusal(gemini):
    _, _, replies = gemini
    replies.append((200, _reply("", finish="SAFETY")))
    with pytest.raises(llm.LLMRefusal):
        llm.complete_json("demo.task", "s", "u", SCHEMA)


def test_blocked_prompt_is_refusal(gemini):
    _, _, replies = gemini
    replies.append((200, {"promptFeedback": {"blockReason": "PROHIBITED_CONTENT"}}))
    with pytest.raises(llm.LLMRefusal):
        llm.complete_text("demo.text", "s", "u")


def test_bad_key_is_error_and_key_never_logged(gemini, caplog):
    _, calls, replies = gemini
    replies.append((403, {"error": {"status": "PERMISSION_DENIED", "message": "API key not valid"}}))
    with caplog.at_level(logging.DEBUG), pytest.raises(AppError):
        llm.complete_text("demo.text", "s", "secret user text")
    assert len(calls) == 1  # a bad key is not retried on other models
    assert KEY not in caplog.text
    assert "secret user text" not in caplog.text


def test_invalid_json_is_retried_then_validated(gemini):
    _, calls, replies = gemini
    replies += [(200, _reply('{"title": "This title is far too long to pass"}')), (200, _reply('{"title": "Short"}'))]
    assert llm.complete_json("demo.task", "s", "u", SCHEMA) == {"title": "Short"}
    assert len(calls) == 2


# --------------------------------------------------------------------------- FlowForge's own LLM calls


def test_gemini_schema_rewrites_nullable_enums():
    schema = {"type": ["string", "null"], "enum": ["neutral", "formal", None]}
    assert llm.gemini_schema(schema) == {"anyOf": [{"type": "string", "enum": ["neutral", "formal"]}, {"type": "null"}]}
    assert llm.gemini_schema({"enum": ["localize_copy"]}) == {"type": "string", "enum": ["localize_copy"]}
    nested = llm.gemini_schema({"type": "array", "items": {"type": "string", "enum": ["headline", "cta"]}})
    assert nested == {"type": "array", "items": {"type": "string", "enum": ["headline", "cta"]}}


def _no_null_enums(node) -> bool:
    if isinstance(node, list):
        return all(_no_null_enums(item) for item in node)
    if not isinstance(node, dict):
        return True
    if None in (node.get("enum") or []):
        return False
    if "enum" in node and "type" not in node:
        return False
    return all(_no_null_enums(value) for value in node.values())


def test_plan_endpoint_uses_gemini_with_a_compatible_schema(gemini, make_client):
    import json

    from app.flowforge import planner
    from tests.test_pipelines import CONTEXT, PROMPT_A

    _, calls, replies = gemini
    client = make_client(LLM_PROVIDER="gemini", GEMINI_API_KEY=KEY)
    draft = planner._mock_plan(
        llm.MockRequest(
            task=planner.TASK,
            system="",
            user=planner.build_user_message(
                PROMPT_A, {"locales": None, "formats": None, "palette_id": None, "tone": None}, CONTEXT, [], []
            ),
        )
    )
    replies.append((200, _reply(json.dumps(draft))))
    response = client.post(
        "/v1/pipelines/plan", json={"prompt": PROMPT_A, "context": CONTEXT}, headers={"X-User-Id": "u"}
    )
    assert response.status_code == 200, response.text
    assert response.json()["source"] == "model"
    config = calls[0]["json"]["generationConfig"]
    assert config["maxOutputTokens"] == 8000 + 2048  # thinking headroom on top of the plan budget
    assert _no_null_enums(config["responseJsonSchema"])


def test_translate_and_shorten_endpoints_use_gemini(gemini, make_client):
    import json

    _, calls, replies = gemini
    client = make_client(LLM_PROVIDER="gemini", GEMINI_API_KEY=KEY)
    # The backend sends item ids to the model as t0, t1, ... and maps them back.
    replies.append((200, _reply(json.dumps({"items": [{"id": "t0", "text": "Rebajas de verano"}]}))))
    response = client.post(
        "/v1/translate",
        json={
            "locale": "es",
            "tone": "neutral",
            "glossary_id": None,
            "protected_strings": [],
            "items": [{"id": "n1", "text": "Summer sale", "role": "headline"}],
        },
        headers={"X-User-Id": "u"},
    )
    assert response.status_code == 200, response.text
    assert response.json()["items"][0]["text"] == "Rebajas de verano"
    assert "Summer sale" in calls[0]["json"]["contents"][0]["parts"][-1]["text"]

    replies.append((200, _reply(json.dumps({"text": "Rebajas"}))))
    response = client.post(
        "/v1/translate/shorten",
        json={
            "locale": "es",
            "text": "Rebajas de verano",
            "source_text": "Summer sale",
            "max_chars": 10,
            "role": "headline",
            "protected_strings": [],
            "glossary_id": None,
        },
        headers={"X-User-Id": "u"},
    )
    assert response.status_code == 200, response.text
    assert response.json()["text"] == "Rebajas"
