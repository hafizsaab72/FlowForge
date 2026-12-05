"""Per-user rate guard (app/ratelimit.py) on write endpoints that do not use the daily quota."""

import pytest

from app import ratelimit
from app.errors import AppError
from tests.conftest import USER

TOKENS = [{"from": "#FFFFFF", "to": "#0F1A2E"}]


def test_window_slides(make_client):
    make_client(RATE_LIMIT_PER_MINUTE="2")
    ratelimit.check_rate("u", now=100.0)
    ratelimit.check_rate("u", now=110.0)
    with pytest.raises(AppError) as info:
        ratelimit.check_rate("u", now=120.0)
    assert info.value.status == 429
    assert info.value.code == "rate_limited"
    ratelimit.check_rate("u", now=161.0)  # the first hit left the 60 s window


def test_zero_turns_it_off(make_client):
    make_client(RATE_LIMIT_PER_MINUTE="0")
    for i in range(500):
        ratelimit.check_rate("u", now=float(i) / 1000)


def test_limit_is_per_user(make_client):
    make_client(RATE_LIMIT_PER_MINUTE="1")
    ratelimit.check_rate("a", now=1.0)
    ratelimit.check_rate("b", now=1.0)
    with pytest.raises(AppError):
        ratelimit.check_rate("a", now=2.0)


def test_palette_writes_are_guarded_reads_are_not(make_client):
    client = make_client(RATE_LIMIT_PER_MINUTE="2")
    codes = [
        client.post("/v1/palettes", json={"name": f"P{i}", "tokens": TOKENS}, headers=USER).status_code
        for i in range(3)
    ]
    assert codes == [201, 201, 429]
    assert client.post("/v1/palettes", json={"name": "X", "tokens": TOKENS}, headers=USER).json()["error"]["code"] == (
        "rate_limited"
    )
    assert client.get("/v1/palettes", headers=USER).status_code == 200


@pytest.mark.parametrize(
    ("method", "path", "body"),
    [
        ("post", "/v1/glossaries", {"name": "G", "terms": [], "do_not_translate": ["Lumina"]}),
        ("delete", "/v1/me", None),
    ],
)
def test_other_write_endpoints_are_guarded(make_client, method, path, body):
    client = make_client(RATE_LIMIT_PER_MINUTE="1")
    ratelimit.check_rate(USER["X-User-Id"])  # use up the window
    kwargs = {"headers": USER} if body is None else {"headers": USER, "json": body}
    response = getattr(client, method)(path, **kwargs)
    assert response.status_code == 429


def test_saved_pipeline_writes_are_guarded(make_client):
    client = make_client(RATE_LIMIT_PER_MINUTE="1")
    pipeline = {
        "campaign": "c",
        "steps": [
            {
                "id": "s1",
                "type": "apply_brand_theme",
                "params": {"palette_id": None, "tokens": TOKENS, "locked_node_ids": []},
            },
            {"id": "s2", "type": "create_outputs", "params": {"naming": "{campaign}"}},
        ],
    }
    assert client.post("/v1/pipelines", json={"name": "A", "pipeline": pipeline}, headers=USER).status_code in (
        200,
        201,
    )
    assert client.post("/v1/pipelines", json={"name": "B", "pipeline": pipeline}, headers=USER).status_code == 429
    # Validation does not write and is not guarded.
    assert client.post("/v1/pipelines/validate", json={"pipeline": pipeline}, headers=USER).status_code == 200
