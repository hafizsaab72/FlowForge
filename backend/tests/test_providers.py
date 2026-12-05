"""Provider request/response wiring, tested offline with a mock HTTP transport (no API keys used)."""

import json

import httpx2
import pytest

from app import llm
from app.config import get_settings

SCHEMA = {
    "type": "object",
    "properties": {"title": {"type": "string", "maxLength": 20}},
    "required": ["title"],
    "additionalProperties": False,
}
PNG = b"\x89PNG\r\n\x1a\n" + b"0" * 16


def _anthropic_message(text: str, stop_reason: str = "end_turn") -> dict:
    return {
        "id": "msg_test",
        "type": "message",
        "role": "assistant",
        "model": "claude-sonnet-5-5",
        "content": [{"type": "text", "text": text}],
        "stop_reason": stop_reason,
        "stop_sequence": None,
        "usage": {"input_tokens": 10, "output_tokens": 5},
    }


@pytest.fixture
def anthropic_provider(make_client, monkeypatch):
    make_client(LLM_PROVIDER="anthropic", ANTHROPIC_API_KEY="test-key")
    seen: list[httpx2.Request] = []
    replies: list[dict] = []

    def handler(request: httpx2.Request) -> httpx2.Response:
        seen.append(request)
        return httpx2.Response(200, json=replies.pop(0))

    import anthropic

    provider = llm.AnthropicProvider(get_settings())
    provider.client = anthropic.Anthropic(
        api_key="test-key", max_retries=0, http_client=httpx2.Client(transport=httpx2.MockTransport(handler))
    )
    monkeypatch.setattr(llm, "get_provider", lambda: provider)
    return provider, seen, replies


def test_anthropic_structured_output_with_image(anthropic_provider):
    _, seen, replies = anthropic_provider
    replies.append(_anthropic_message('{"title": "Hello"}'))
    assert llm.complete_json("t.x", "system prompt", "describe", SCHEMA, images=[PNG]) == {"title": "Hello"}
    body = json.loads(seen[0].content)
    assert body["model"] == "claude-sonnet-5-5"
    assert body["system"] == "system prompt"
    assert body["output_config"]["format"]["type"] == "json_schema"
    assert "maxLength" not in body["output_config"]["format"]["schema"]["properties"]["title"]
    assert body["fallbacks"] == "default"
    assert "server-side-fallback-2026-07-01" in seen[0].headers["anthropic-beta"]
    image = body["messages"][0]["content"][0]
    assert image["type"] == "image" and image["source"]["media_type"] == "image/png"


def test_anthropic_invalid_then_valid_retries(anthropic_provider):
    _, seen, replies = anthropic_provider
    replies += [_anthropic_message('{"title": "' + "x" * 30 + '"}'), _anthropic_message('{"title": "Short"}')]
    assert llm.complete_json("t.x", "s", "u", SCHEMA) == {"title": "Short"}
    assert len(seen) == 2


def test_anthropic_refusal_maps_to_friendly_error(anthropic_provider):
    _, _, replies = anthropic_provider
    replies.append(_anthropic_message("", stop_reason="refusal"))
    with pytest.raises(llm.LLMRefusal):
        llm.complete_json("t.x", "s", "u", SCHEMA)


def test_openai_structured_output(make_client):
    make_client(LLM_PROVIDER="openai", OPENAI_API_KEY="test-key")
    seen: list[httpx2.Request] = []

    def handler(request: httpx2.Request) -> httpx2.Response:
        seen.append(request)
        return httpx2.Response(
            200,
            json={
                "id": "resp_test",
                "object": "response",
                "created_at": 0,
                "model": "gpt-5.5",
                "status": "completed",
                "output": [
                    {
                        "type": "message",
                        "id": "msg_1",
                        "role": "assistant",
                        "status": "completed",
                        "content": [{"type": "output_text", "text": '{"title": "Hi"}', "annotations": []}],
                    }
                ],
                "parallel_tool_calls": True,
                "tool_choice": "auto",
                "tools": [],
            },
        )

    import openai

    provider = llm.OpenAIProvider(get_settings())
    provider.client = openai.OpenAI(
        api_key="test-key", max_retries=0, http_client=httpx2.Client(transport=httpx2.MockTransport(handler))
    )
    req = llm.MockRequest(task="t.x", system="s", user="u", schema=SCHEMA, images=[PNG])
    assert provider.json(req, 100) == {"title": "Hi"}
    body = json.loads(seen[0].content)
    assert body["text"]["format"]["type"] == "json_schema"
    assert body["input"][0]["content"][1]["image_url"].startswith("data:image/png;base64,")


def test_real_provider_requires_key(make_client):
    make_client(LLM_PROVIDER="anthropic", ANTHROPIC_API_KEY="")
    with pytest.raises(RuntimeError):
        llm.AnthropicProvider(get_settings())
