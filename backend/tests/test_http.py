from tests.conftest import ORIGIN, USER


def test_cors_preflight_allowed_origin(client):
    response = client.options(
        "/v1/pipelines/plan",
        headers={
            "Origin": ORIGIN,
            "Access-Control-Request-Method": "POST",
            "Access-Control-Request-Headers": "content-type,x-user-id",
        },
    )
    assert response.status_code == 200
    assert response.headers["access-control-allow-origin"] == ORIGIN
    assert "x-user-id" in response.headers["access-control-allow-headers"].lower()


def test_cors_rejects_unknown_origin(client):
    response = client.get("/health", headers={"Origin": "https://evil.example.com"})
    assert "access-control-allow-origin" not in response.headers


def test_cors_multiple_origins(make_client):
    addon = "https://abc123.wxp.adobe-addons.com"
    client = make_client(ALLOWED_ORIGINS=f"{addon}, {ORIGIN}")
    response = client.get("/health", headers={"Origin": addon})
    assert response.headers["access-control-allow-origin"] == addon


def test_error_responses_keep_cors_headers(make_client):
    client = make_client(DAILY_QUOTA="0")
    response = client.post("/v1/pipelines/plan", json={"prompt": "Spanish version"}, headers={**USER, "Origin": ORIGIN})
    assert response.status_code == 429
    assert response.headers["access-control-allow-origin"] == ORIGIN


def test_body_size_limit(make_client):
    client = make_client(MAX_UPLOAD_MB="0.001")  # ~1 KB
    response = client.post("/v1/pipelines/plan", json={"prompt": "x" * 5000}, headers={**USER, "Origin": ORIGIN})
    assert response.status_code == 413
    assert response.json()["error"]["code"] == "payload_too_large"
    assert response.headers["access-control-allow-origin"] == ORIGIN


def test_corp_header_present(client):
    assert client.get("/health").headers["cross-origin-resource-policy"] == "cross-origin"


def test_unhandled_error_is_json_500_with_cors(make_client):
    from app.llm import register_mock, unregister_mock

    def boom(req):
        raise RuntimeError("boom")

    register_mock("pipelines.plan", boom)
    try:
        client = make_client()
        client.__dict__["raise_server_exceptions"] = False
        response = client.post(
            "/v1/pipelines/plan", json={"prompt": "Spanish version"}, headers={**USER, "Origin": ORIGIN}
        )
    finally:
        from app.flowforge.planner import TASK, _mock_plan

        unregister_mock(TASK)
        register_mock(TASK, _mock_plan)
    assert response.status_code == 500
    assert response.json()["error"]["code"] == "internal_error"
    assert response.headers["access-control-allow-origin"] == ORIGIN


def test_nosniff_header_present(client):
    assert client.get("/health").headers["x-content-type-options"] == "nosniff"
    assert client.get("/v1/palettes", headers=USER).headers["x-content-type-options"] == "nosniff"


def test_validation_errors_do_not_log_user_content(client, caplog):
    import logging

    secret = "Confidential launch headline 7731"
    body = {"locale": "es", "items": [{"id": "n1", "text": secret * 100}]}  # over the 2000-character limit
    with caplog.at_level(logging.INFO, logger="app"):
        response = client.post("/v1/translate", json=body, headers={"X-User-Id": "u1"})
    assert response.status_code == 422
    assert "validation error" in caplog.text
    assert "items.0.text" in caplog.text
    assert secret not in caplog.text
