from app import __version__


def test_health(client):
    response = client.get("/health")
    assert response.status_code == 200
    assert response.json() == {"status": "ok"}


def test_meta_reports_provider_model_version(client):
    data = client.get("/v1/meta").json()
    assert data["provider"] == "mock"
    assert data["model"] == "mock-1"
    assert data["version"] == __version__


def test_meta_uses_llm_model_override(make_client):
    client = make_client(LLM_MODEL="custom-model")
    assert client.get("/v1/meta").json()["model"] == "custom-model"


def test_unknown_route_returns_json_error(client):
    response = client.get("/nope")
    assert response.status_code == 404
    assert response.json()["error"]["code"] == "http_404"


def test_validation_error_is_friendly(client):
    response = client.post("/v1/pipelines/plan", json={"prompt": 5}, headers={"X-User-Id": "u"})
    assert response.status_code == 422
    assert response.json()["error"]["code"] == "invalid_request"
