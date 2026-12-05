import pytest

from app import llm
from app.llm import LLMInvalidOutput, complete_json, complete_text, provider_schema, register_mock

SCHEMA = {
    "type": "object",
    "properties": {"items": {"type": "array", "items": {"type": "string", "maxLength": 10}, "minItems": 2}},
    "required": ["items"],
    "additionalProperties": False,
}


@pytest.fixture(autouse=True)
def _mock_env(make_client):
    make_client()  # configures LLM_PROVIDER=mock and fresh caches
    yield
    for task in ("t.ok", "t.retry", "t.bad", "t.text"):
        llm.unregister_mock(task)


def test_registered_mock_is_returned():
    register_mock("t.ok", lambda req: {"items": ["a", "b"]})
    assert complete_json("t.ok", "sys", "user", SCHEMA) == {"items": ["a", "b"]}


def test_mock_receives_images():
    seen = {}

    def responder(req):
        seen["images"] = req.images
        return {"items": ["a", "b"]}

    register_mock("t.ok", responder)
    complete_json("t.ok", "sys", "user", SCHEMA, images=[b"\x89PNG\r\n\x1a\n"])
    assert seen["images"] == [b"\x89PNG\r\n\x1a\n"]


def test_invalid_output_is_retried_once():
    register_mock("t.retry", lambda req: {"items": ["ok", "ok"]} if req.attempt else {"items": ["x"]})
    assert complete_json("t.retry", "sys", "user", SCHEMA) == {"items": ["ok", "ok"]}


def test_invalid_output_twice_raises():
    calls = []
    register_mock("t.bad", lambda req: calls.append(1) or {"items": "nope"})
    with pytest.raises(LLMInvalidOutput):
        complete_json("t.bad", "sys", "user", SCHEMA)
    assert len(calls) == 2


def test_unregistered_task_builds_from_schema():
    result = complete_json("t.unknown", "sys", "user", SCHEMA)
    assert isinstance(result["items"], list) and len(result["items"]) >= 2


def test_complete_text_mock():
    register_mock("t.text", lambda req: "hello")
    assert complete_text("t.text", "sys", "user") == "hello"
    assert "t.other" in complete_text("t.other", "sys", "user")


def test_provider_schema_strips_unsupported_constraints():
    out = provider_schema(SCHEMA)
    assert "minItems" not in out["properties"]["items"]
    assert "maxLength" not in out["properties"]["items"]["items"]
    assert out["additionalProperties"] is False


def test_image_media_type_detection():
    assert llm.image_media_type(b"\x89PNG\r\n\x1a\nrest") == "image/png"
    assert llm.image_media_type(b"\xff\xd8\xff\xe0") == "image/jpeg"
    with pytest.raises(llm.AppError):
        llm.image_media_type(b"not an image")


def test_plan_route_uses_mock(client):
    response = client.post("/v1/pipelines/plan", json={"prompt": "French version"}, headers={"X-User-Id": "u1"})
    assert response.status_code == 200
    data = response.json()
    assert data["source"] == "model"
    assert data["validation"]["outputs"][0]["locale"] == "fr"


def test_translate_route_uses_mock(client):
    body = {"locale": "de", "items": [{"id": "n1", "text": "Hello", "role": "headline"}]}
    response = client.post("/v1/translate", json=body, headers={"X-User-Id": "u1"})
    assert response.status_code == 200
    assert response.json()["items"][0]["text"] == "[de] Hello"


def test_translate_route_rejects_unsupported_locale(client):
    body = {"locale": "ja", "items": [{"id": "n1", "text": "Hello"}]}
    response = client.post("/v1/translate", json=body, headers={"X-User-Id": "u1"})
    assert response.status_code == 400
    assert response.json()["error"]["code"] == "unsupported_locale"


def test_retry_log_does_not_quote_model_output(caplog):
    import logging

    secret = "Rebajas de verano Lumina 9921"
    register_mock("t.leak", lambda req: {"items": ["ok", "ok"]} if req.attempt else {"items": [secret]})
    with caplog.at_level(logging.WARNING, logger="app.llm"):
        complete_json("t.leak", "sys", "user", SCHEMA)
    assert "invalid output for t.leak" in caplog.text
    assert secret not in caplog.text
