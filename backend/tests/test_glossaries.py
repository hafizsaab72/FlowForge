import pytest

from tests.conftest import USER

OTHER = {"X-User-Id": "test-user-2"}


def create(client, name="Brand", terms=None, dnt=None, headers=USER):
    body = {"name": name, "terms": terms or [], "do_not_translate": dnt or []}
    return client.post("/v1/glossaries", json=body, headers=headers)


def test_glossary_crud(client):
    terms = [
        {"source": " Shop now ", "translations": {"es": "Compra ya", "FR": "Achetez", "de": "  "}},
        {"source": "Free shipping", "translations": {"pt-BR": "Frete grátis"}},
    ]
    response = create(client, terms=terms, dnt=["Lumina", " ", "Lumina", "SunGlow"])
    assert response.status_code == 201, response.text
    glossary = response.json()
    assert set(glossary) == {"id", "name", "terms", "do_not_translate", "updated_at"}
    assert glossary["id"].startswith("glo_") and len(glossary["id"]) == 16
    assert glossary["terms"] == [
        {"source": "Shop now", "translations": {"es": "Compra ya", "fr": "Achetez"}},
        {"source": "Free shipping", "translations": {"pt": "Frete grátis"}},
    ]
    assert glossary["do_not_translate"] == ["Lumina", "SunGlow"]
    gid = glossary["id"]

    assert client.get(f"/v1/glossaries/{gid}", headers=USER).json() == glossary
    assert client.get("/v1/glossaries", headers=USER).json() == {"items": [glossary]}

    updated = client.put(f"/v1/glossaries/{gid}", json={"do_not_translate": ["Lumina"]}, headers=USER).json()
    assert updated["do_not_translate"] == ["Lumina"]
    assert updated["terms"] == glossary["terms"]
    assert updated["name"] == "Brand"

    assert client.delete(f"/v1/glossaries/{gid}", headers=USER).status_code == 204
    assert client.get(f"/v1/glossaries/{gid}", headers=USER).status_code == 404


def test_duplicate_name_is_409(client):
    create(client, "Brand")
    response = create(client, "BRAND")
    assert response.status_code == 409
    assert response.json()["error"]["code"] == "name_taken"


@pytest.mark.parametrize(
    ("terms", "dnt", "code"),
    [
        ([{"source": "Hi", "translations": {"ja": "こんにちは"}}], [], "unsupported_locale"),
        ([{"source": "", "translations": {}}], [], "invalid_term"),
        ([{"source": "x" * 201, "translations": {}}], [], "invalid_term"),
        ([{"source": "Hi", "translations": {"es": "x" * 201}}], [], "invalid_term"),
        ([{"source": "Hi", "translations": {}}, {"source": "hi", "translations": {}}], [], "duplicate_term"),
        ([{"source": f"t{i}", "translations": {}} for i in range(201)], [], "too_many_terms"),
        ([], ["x" * 201], "invalid_term"),
        ([], [f"w{i}" for i in range(201)], "too_many_terms"),
    ],
)
def test_validation(client, terms, dnt, code):
    response = create(client, terms=terms, dnt=dnt)
    assert response.status_code == 422
    assert response.json()["error"]["code"] == code


def test_unsupported_locale_message_is_friendly(client):
    response = create(client, terms=[{"source": "Hi", "translations": {"ja": "やあ"}}])
    assert "Japanese uses a non-Latin script" in response.json()["error"]["message"]


def test_name_validation(client):
    assert create(client, name="").status_code == 422
    assert create(client, name="x" * 61).status_code == 422


def test_content_safety(client):
    response = create(client, dnt=["sieg heil"])
    assert response.status_code == 422 and response.json()["error"]["code"] == "content_blocked"


def test_glossaries_isolated(client):
    gid = create(client).json()["id"]
    assert client.get(f"/v1/glossaries/{gid}", headers=OTHER).status_code == 404
    assert client.put(f"/v1/glossaries/{gid}", json={"name": "x"}, headers=OTHER).status_code == 404
    assert client.delete(f"/v1/glossaries/{gid}", headers=OTHER).status_code == 404
    assert client.get("/v1/glossaries", headers=OTHER).json() == {"items": []}
    # Another user's glossary cannot be used for translation either.
    body = {"locale": "es", "glossary_id": gid, "items": [{"id": "n1", "text": "Hi"}]}
    assert client.post("/v1/translate", json=body, headers=OTHER).status_code == 422
