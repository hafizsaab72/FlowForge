from tests.conftest import USER

OTHER = {"X-User-Id": "test-user-2"}
PIPELINE = {
    "campaign": "c",
    "steps": [
        {"type": "localize_copy", "params": {"locales": ["es"]}},
        {"type": "create_outputs", "params": {}},
    ],
}


def seed(client, headers):
    client.post("/v1/palettes", json={"name": "Dark", "tokens": [{"from": "#fff", "to": "#000"}]}, headers=headers)
    client.post("/v1/glossaries", json={"name": "Brand", "do_not_translate": ["Lumina"]}, headers=headers)
    client.post("/v1/pipelines", json={"name": "P", "pipeline": PIPELINE}, headers=headers)
    client.post("/v1/pipelines", json={"name": "P", "pipeline": PIPELINE}, headers=headers)  # version 2
    client.post("/v1/runs", json={"pipeline": PIPELINE, "master_page_id": "m"}, headers=headers)
    client.post("/v1/pipelines/plan", json={"prompt": "Spanish version"}, headers=headers)


def test_export(client):
    seed(client, USER)
    data = client.get("/v1/me/export", headers=USER).json()
    assert set(data) == {"palettes", "glossaries", "pipelines", "runs"}
    assert [p["name"] for p in data["palettes"]] == ["Dark"]
    assert data["glossaries"][0]["do_not_translate"] == ["Lumina"]
    assert data["pipelines"][0]["version"] == 2
    assert [v["version"] for v in data["pipelines"][0]["versions"]] == [2, 1]
    assert data["pipelines"][0]["versions"][0]["pipeline"]["campaign"] == "c"
    assert data["runs"][0]["outputs"][0]["output_key"] == "es__master"


def test_delete_everything(client):
    seed(client, USER)
    seed(client, OTHER)
    assert client.get("/v1/usage", headers=USER).json()["used"] == 1
    assert client.delete("/v1/me", headers=USER).status_code == 204
    assert client.get("/v1/me/export", headers=USER).json() == {
        "palettes": [],
        "glossaries": [],
        "pipelines": [],
        "runs": [],
    }
    assert client.get("/v1/usage", headers=USER).json()["used"] == 0
    # Other users are untouched.
    other = client.get("/v1/me/export", headers=OTHER).json()
    assert len(other["palettes"]) == 1 and len(other["runs"]) == 1 and len(other["pipelines"]) == 1
    assert client.get("/v1/usage", headers=OTHER).json()["used"] == 1


def test_me_requires_user(client):
    assert client.delete("/v1/me").status_code == 401
    assert client.get("/v1/me/export").status_code == 401
