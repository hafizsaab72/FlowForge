from tests.conftest import USER


def _call(client, headers=USER):
    return client.post("/v1/pipelines/plan", json={"prompt": "Spanish version"}, headers=headers)


def test_missing_user_id_is_401(client):
    response = client.post("/v1/pipelines/plan", json={"prompt": "Spanish version"})
    assert response.status_code == 401
    assert response.json()["error"]["code"] == "missing_user"


def test_quota_blocks_after_limit(make_client):
    client = make_client(DAILY_QUOTA="2")
    assert _call(client).status_code == 200
    assert _call(client).status_code == 200
    blocked = _call(client)
    assert blocked.status_code == 429
    assert blocked.json()["error"]["code"] == "quota_exceeded"
    assert client.get("/v1/usage", headers=USER).json() == {"used": 2, "limit": 2, "unlimited": False}


def test_quota_is_per_user(make_client):
    client = make_client(DAILY_QUOTA="1")
    assert _call(client).status_code == 200
    assert _call(client, {"X-User-Id": "someone-else"}).status_code == 200
    assert _call(client).status_code == 429


def test_reviewer_unlimited_bypass(make_client):
    client = make_client(DAILY_QUOTA="1", REVIEWER_UNLIMITED="reviewer-1, reviewer-2")
    reviewer = {"X-User-Id": "reviewer-2"}
    for _ in range(3):
        assert _call(client, reviewer).status_code == 200
    assert client.get("/v1/usage", headers=reviewer).json()["unlimited"] is True


def test_reviewer_unlimited_star(make_client):
    client = make_client(DAILY_QUOTA="1", REVIEWER_UNLIMITED="*")
    for _ in range(3):
        assert _call(client).status_code == 200
