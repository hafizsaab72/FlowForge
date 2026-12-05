import pytest

from tests.conftest import USER

OTHER = {"X-User-Id": "test-user-2"}
TOKENS = [{"from": "#fff", "to": "#0f1a2e"}, {"from": "000000", "to": "#FFFFFF80"}]


def create(client, name="Dark", tokens=TOKENS, headers=USER):
    return client.post("/v1/palettes", json={"name": name, "tokens": tokens}, headers=headers)


def test_palette_crud(client):
    response = create(client)
    assert response.status_code == 201
    palette = response.json()
    assert set(palette) == {"id", "name", "tokens", "updated_at"}
    assert palette["id"].startswith("pal_") and len(palette["id"]) == 16
    assert palette["tokens"] == [{"from": "#FFFFFF", "to": "#0F1A2E"}, {"from": "#000000", "to": "#FFFFFF"}]
    assert palette["updated_at"].endswith("Z")
    pid = palette["id"]

    assert client.get(f"/v1/palettes/{pid}", headers=USER).json() == palette
    assert client.get("/v1/palettes", headers=USER).json() == {"items": [palette]}

    updated = client.put(
        f"/v1/palettes/{pid}", json={"name": "Night", "tokens": [{"from": "#111", "to": "#222"}]}, headers=USER
    )
    assert updated.status_code == 200
    assert updated.json()["name"] == "Night"
    assert updated.json()["tokens"] == [{"from": "#111111", "to": "#222222"}]

    renamed = client.put(f"/v1/palettes/{pid}", json={"name": "Midnight"}, headers=USER).json()
    assert renamed["tokens"] == [{"from": "#111111", "to": "#222222"}]

    assert client.delete(f"/v1/palettes/{pid}", headers=USER).status_code == 204
    assert client.get(f"/v1/palettes/{pid}", headers=USER).status_code == 404
    assert client.delete(f"/v1/palettes/{pid}", headers=USER).status_code == 404


def test_palettes_newest_first(client):
    create(client, "One")
    create(client, "Two")
    assert [p["name"] for p in client.get("/v1/palettes", headers=USER).json()["items"]] == ["Two", "One"]


def test_duplicate_name_is_409(client):
    create(client, "Dark")
    response = create(client, "dark")
    assert response.status_code == 409
    assert response.json()["error"]["code"] == "name_taken"
    other = create(client, "Light").json()
    assert client.put(f"/v1/palettes/{other['id']}", json={"name": "DARK"}, headers=USER).status_code == 409


@pytest.mark.parametrize(
    ("tokens", "code"),
    [
        ([], "missing_tokens"),
        ([{"from": "#fff", "to": "nope"}], "invalid_color"),
        ([{"from": "#fff", "to": "#000"}, {"from": "#FFFFFF", "to": "#111"}], "duplicate_color"),
        ([{"from": f"#{i:06X}", "to": "#000"} for i in range(25)], "too_many_tokens"),
    ],
)
def test_token_validation(client, tokens, code):
    response = create(client, tokens=tokens)
    assert response.status_code == 422
    assert response.json()["error"]["code"] == code


@pytest.mark.parametrize("name", ["", "  ", "x" * 61])
def test_name_validation(client, name):
    assert create(client, name=name).status_code == 422


def test_name_safety(client):
    response = create(client, name="sieg heil")
    assert response.status_code == 422 and response.json()["error"]["code"] == "content_blocked"


def test_palettes_isolated(client):
    pid = create(client).json()["id"]
    assert client.get(f"/v1/palettes/{pid}", headers=OTHER).status_code == 404
    assert client.put(f"/v1/palettes/{pid}", json={"name": "Mine"}, headers=OTHER).status_code == 404
    assert client.delete(f"/v1/palettes/{pid}", headers=OTHER).status_code == 404
    assert client.get("/v1/palettes", headers=OTHER).json() == {"items": []}
    assert create(client, "Dark", headers=OTHER).status_code == 201  # names are unique per user only


def test_requires_user(client):
    assert client.get("/v1/palettes").status_code == 401
