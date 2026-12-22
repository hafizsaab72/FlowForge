import json

import pytest

from app.flowforge import translation
from app.flowforge.translation import Term, build_terms, compile_terms, mask, restore
from app.llm import register_mock
from tests.conftest import USER


@pytest.fixture(autouse=True)
def _restore_mocks():
    yield
    register_mock(translation.TRANSLATE_TASK, translation._mock_translate)
    register_mock(translation.SHORTEN_TASK, translation._mock_shorten)


def translate(client, items, headers=USER, **body):
    payload = {"locale": "es", "tone": "neutral", "glossary_id": None, "protected_strings": [], "items": items, **body}
    return client.post("/v1/translate", json=payload, headers=headers)


def make_glossary(client, **body):
    payload = {"name": "Brand", "terms": [], "do_not_translate": [], **body}
    response = client.post("/v1/glossaries", json=payload, headers=USER)
    assert response.status_code == 201, response.text
    return response.json()


# --------------------------------------------------------------------------- masking unit tests


def test_mask_whole_word_case_insensitive_longest_first():
    pattern, lookup = compile_terms([Term("Lumina", None), Term("Lumina Air", None), Term("Shop now", "Compra ya")])
    masked = mask("LUMINA AIR by Lumina. Luminary. shop now!", pattern, lookup)
    assert masked.text == "⟦P0⟧ by ⟦P1⟧. Luminary. ⟦P2⟧!"
    assert masked.restore == {"⟦P0⟧": "LUMINA AIR", "⟦P1⟧": "Lumina", "⟦P2⟧": "Compra ya"}
    assert masked.originals["⟦P2⟧"] == "shop now"


def test_mask_terms_with_symbols():
    pattern, lookup = compile_terms([Term("C++", None), Term("50%", None)])
    masked = mask("Learn C++ for 50% off", pattern, lookup)
    assert masked.text == "Learn ⟦P0⟧ for ⟦P1⟧ off"


def test_restore_reports_missing_and_drops_invented_tokens():
    pattern, lookup = compile_terms([Term("Lumina", None)])
    masked = mask("Lumina sale", pattern, lookup)
    assert restore("Rebajas ⟦P0⟧", masked) == ("Rebajas Lumina", [])
    assert restore("Rebajas", masked) == ("Rebajas", ["Lumina"])
    assert restore("⟦P0⟧ ⟦P0⟧", masked) == ("Lumina Lumina", ["Lumina"])
    assert restore("Rebajas ⟦P0⟧ ⟦P7⟧", masked) == ("Rebajas Lumina ", [])


def test_restore_handles_reordered_tokens():
    pattern, lookup = compile_terms([Term("Lumina", None), Term("Shop now", "Compra ya")])
    masked = mask("Shop now at Lumina", pattern, lookup)
    assert masked.text == "⟦P0⟧ at ⟦P1⟧"
    # Word order changes in translation: tokens restore by identity, not position.
    assert restore("En ⟦P1⟧: ⟦P0⟧", masked) == ("En Lumina: Compra ya", [])


def test_garbled_or_swapped_tokens_are_reported_missing():
    pattern, lookup = compile_terms([Term("Lumina", None), Term("Aura", None)])
    masked = mask("Lumina and Aura", pattern, lookup)
    for output in ("⟦ P0 ⟧ y ⟦P1⟧", "⟦p0⟧ y ⟦P1⟧", "[[P0]] y ⟦P1⟧", "⟦P1⟧ y ⟦P1⟧"):
        _, missing = restore(output, masked)
        assert "Lumina" in missing, output


def test_token_shaped_source_text_is_kept_and_never_collides():
    pattern, lookup = compile_terms([Term("Lumina", None)])
    masked = mask("Code ⟦P0⟧ for Lumina", pattern, lookup)
    assert masked.text == "Code ⟦P0⟧ for ⟦P1⟧"  # the mask skips the token already in the text
    assert restore("Código ⟦P0⟧ para ⟦P1⟧", masked) == ("Código ⟦P0⟧ para Lumina", [])
    assert restore("Código ⟦P0⟧ para", masked) == ("Código ⟦P0⟧ para", ["Lumina"])
    no_terms = mask("Code ⟦P3⟧", None, {})
    assert restore("Código ⟦P3⟧ ⟦P9⟧", no_terms) == ("Código ⟦P3⟧ ", [])


def test_build_terms_glossary():
    glossary = {
        "terms": [
            {"source": "Shop now", "translations": {"es": "Compra ya"}},
            {"source": "Free shipping", "translations": {"fr": "Livraison gratuite"}},
        ],
        "do_not_translate": ["SunGlow"],
    }
    terms, hints = build_terms(["Lumina"], glossary, "es")
    assert [(t.source, t.replacement) for t in terms] == [
        ("Lumina", None),
        ("SunGlow", None),
        ("Shop now", "Compra ya"),
    ]
    assert hints == ["Free shipping"]


# --------------------------------------------------------------------------- /v1/translate


def test_pseudo_translation(client):
    response = translate(client, [{"id": "n1", "text": "Summer Sale: 30% off everything", "role": "headline"}])
    assert response.status_code == 200
    assert response.json() == {
        "locale": "es",
        "items": [{"id": "n1", "text": "[es] Summer Sale: 30% off everything", "protected_ok": True, "missing": []}],
    }


def test_region_locale_normalised(client):
    response = translate(client, [{"id": "n1", "text": "Hello"}], locale="pt-BR")
    assert response.json()["locale"] == "pt"
    assert response.json()["items"][0]["text"] == "[pt] Hello"


def test_protected_string_survives(client):
    seen = {}

    def spy(req):
        seen["user"] = req.user
        return translation._mock_translate(req)

    register_mock(translation.TRANSLATE_TASK, spy)
    response = translate(
        client, [{"id": "n1", "text": "Meet Lumina, the new lamp", "role": "body"}], protected_strings=["lumina"]
    )
    item = response.json()["items"][0]
    assert item == {"id": "n1", "text": "[es] Meet Lumina, the new lamp", "protected_ok": True, "missing": []}
    assert "Lumina" not in seen["user"] and "⟦P0⟧" in seen["user"]


def test_forced_glossary_term_and_do_not_translate(client):
    glossary = make_glossary(
        client,
        terms=[
            {"source": "Shop now", "translations": {"es": "Compra ya", "fr": "Achetez"}},
            {"source": "Free shipping", "translations": {"fr": "Livraison gratuite"}},
        ],
        do_not_translate=["SunGlow"],
    )
    seen = {}

    def spy(req):
        seen["system"] = req.system
        return translation._mock_translate(req)

    register_mock(translation.TRANSLATE_TASK, spy)
    items = [
        {"id": "cta", "text": "Shop now", "role": "cta"},
        {"id": "body", "text": "SunGlow with free shipping", "role": "body"},
    ]
    data = translate(client, items, glossary_id=glossary["id"]).json()
    assert data["items"][0]["text"] == "[es] Compra ya"
    assert data["items"][1]["text"] == "[es] SunGlow with free shipping"
    assert all(item["protected_ok"] for item in data["items"])
    # A term without a Spanish translation is passed as a hint.
    assert "Free shipping" in seen["system"]
    assert "Spanish" in seen["system"]


def test_unknown_glossary(client):
    response = translate(client, [{"id": "n1", "text": "Hi"}], glossary_id="glo_missing")
    assert response.status_code == 422
    assert response.json()["error"]["code"] == "unknown_glossary"


def test_dropped_token_retried_then_flagged(client):
    calls = []

    def drops(req):
        calls.append(req.user)
        payload = json.JSONDecoder().raw_decode(req.user)[0]
        return {"items": [{"id": i["id"], "text": i["text"].replace("⟦P0⟧", "Lumen")} for i in payload["items"]]}

    register_mock(translation.TRANSLATE_TASK, drops)
    items = [{"id": "n1", "text": "Lumina lamp"}, {"id": "n2", "text": "No terms here"}]
    data = translate(client, items, protected_strings=["Lumina"]).json()
    assert len(calls) == 2
    assert "n2" not in calls[1] and "t1" not in calls[1]  # only the failing item is retried
    assert "tokens" in calls[1]
    assert data["items"][0] == {"id": "n1", "text": "Lumen lamp", "protected_ok": False, "missing": ["Lumina"]}
    assert data["items"][1]["protected_ok"] is True


def test_dropped_token_fixed_on_retry(client):
    calls = []

    def flaky(req):
        calls.append(1)
        result = translation._mock_translate(req)
        if len(calls) == 1:
            for item in result["items"]:
                item["text"] = item["text"].replace("⟦P0⟧", "")
        return result

    register_mock(translation.TRANSLATE_TASK, flaky)
    data = translate(client, [{"id": "n1", "text": "Lumina lamp"}], protected_strings=["Lumina"]).json()
    assert len(calls) == 2
    assert data["items"][0] == {"id": "n1", "text": "[es] Lumina lamp", "protected_ok": True, "missing": []}


def test_reordered_tokens_end_to_end(client):
    def reorders(req):
        payload = json.JSONDecoder().raw_decode(req.user)[0]
        return {"items": [{"id": i["id"], "text": "En ⟦P1⟧: ⟦P0⟧"} for i in payload["items"]]}

    register_mock(translation.TRANSLATE_TASK, reorders)
    data = translate(client, [{"id": "n1", "text": "Lumina at Aura"}], protected_strings=["Lumina", "Aura"]).json()
    assert data["items"][0] == {"id": "n1", "text": "En Aura: Lumina", "protected_ok": True, "missing": []}


def test_persistently_garbled_token_is_never_ok(client):
    def garbles(req):
        payload = json.JSONDecoder().raw_decode(req.user)[0]
        return {"items": [{"id": i["id"], "text": i["text"].replace("⟦P0⟧", "⟦ P0 ⟧")} for i in payload["items"]]}

    register_mock(translation.TRANSLATE_TASK, garbles)
    data = translate(client, [{"id": "n1", "text": "Lumina lamp"}], protected_strings=["Lumina"]).json()
    assert data["items"][0]["protected_ok"] is False
    assert data["items"][0]["missing"] == ["Lumina"]


def test_empty_text_returned_unchanged_without_llm(client):
    calls = []

    def spy(req):
        calls.append(1)
        return translation._mock_translate(req)

    register_mock(translation.TRANSLATE_TASK, spy)
    data = translate(client, [{"id": "n1", "text": "   "}, {"id": "n2", "text": ""}]).json()
    assert calls == []
    assert [i["text"] for i in data["items"]] == ["   ", ""]


def test_items_keep_order_and_ids(client):
    items = [{"id": f"n{i}", "text": f"Text {i}"} for i in range(5)]
    data = translate(client, items).json()
    assert [i["id"] for i in data["items"]] == [f"n{i}" for i in range(5)]


@pytest.mark.parametrize("locale", ["ja", "pl", "xx"])
def test_unsupported_locale_is_400(client, locale):
    response = translate(client, [{"id": "n1", "text": "Hi"}], locale=locale)
    assert response.status_code == 400
    assert response.json()["error"]["code"] == "unsupported_locale"
    assert "Supported" in response.json()["error"]["message"] or "non-Latin" in response.json()["error"]["message"]


def test_limits(client):
    assert translate(client, []).status_code == 422
    assert translate(client, [{"id": f"n{i}", "text": "x"} for i in range(61)]).status_code == 422
    assert translate(client, [{"id": "n1", "text": "x" * 2001}]).status_code == 422
    too_much = translate(client, [{"id": f"n{i}", "text": "x" * 2000} for i in range(7)])
    assert too_much.status_code == 422
    assert too_much.json()["error"]["code"] == "too_much_text"
    assert translate(client, [{"id": "n1", "text": "x"}], tone="angry").status_code == 422


def test_translate_safety(client):
    response = translate(client, [{"id": "n1", "text": "sieg heil"}])
    assert response.status_code == 422
    assert response.json()["error"]["code"] == "content_blocked"


def test_translate_output_safety(client):
    register_mock(
        translation.TRANSLATE_TASK,
        lambda req: {"items": [{"id": "t0", "text": "sieg heil"}]},
    )
    response = translate(client, [{"id": "n1", "text": "Hello"}])
    assert response.status_code == 422
    assert response.json()["error"]["code"] == "content_blocked"


def test_translate_quota(make_client):
    client = make_client(DAILY_QUOTA="1")
    assert translate(client, [{"id": "n1", "text": "Hi"}]).status_code == 200
    assert translate(client, [{"id": "n1", "text": "Hi"}]).status_code == 429


# --------------------------------------------------------------------------- /v1/translate/shorten


def shorten(client, text, max_chars, **body):
    payload = {
        "locale": "es",
        "text": text,
        "source_text": None,
        "max_chars": max_chars,
        "role": "headline",
        "protected_strings": [],
        "glossary_id": None,
        **body,
    }
    return client.post("/v1/translate/shorten", json=payload, headers=USER)


def test_shorten_fits(client):
    data = shorten(client, "[es] Rebajas de verano en toda la tienda", 25).json()
    assert data == {"text": "[es] Rebajas de verano en", "chars": 25, "fits": True, "protected_ok": True, "missing": []}


def test_shorten_keeps_tokens(client):
    data = shorten(client, "[es] Descubre Lumina Air hoy mismo en tienda", 24, protected_strings=["Lumina Air"]).json()
    assert data["text"] == "[es] Descubre Lumina Air"
    assert data["fits"] and data["protected_ok"]


def test_shorten_does_not_fit(client):
    data = shorten(client, "[es] Lumina Air SunGlow Pro", 10, protected_strings=["Lumina Air", "SunGlow Pro"]).json()
    assert data["fits"] is False
    assert "Lumina Air" in data["text"] and "SunGlow Pro" in data["text"]
    assert data["chars"] == len(data["text"])


def test_shorten_keeps_glossary_translation(client):
    glossary = make_glossary(client, terms=[{"source": "Shop now", "translations": {"es": "Compra ya"}}])
    data = shorten(client, "[es] Compra ya y ahorra mucho dinero", 15, glossary_id=glossary["id"]).json()
    assert data["text"] == "[es] Compra ya"
    assert data["protected_ok"]


def test_shorten_already_fits_skips_llm(client):
    calls = []
    register_mock(translation.SHORTEN_TASK, lambda req: calls.append(1) or {"text": "x"})
    data = shorten(client, "Corto", 20).json()
    assert calls == [] and data == {"text": "Corto", "chars": 5, "fits": True, "protected_ok": True, "missing": []}


def test_shorten_retries_when_token_lost(client):
    calls = []

    def lossy(req):
        calls.append(req.user)
        return {"text": "Algo corto"}

    register_mock(translation.SHORTEN_TASK, lossy)
    data = shorten(client, "Descubre Lumina hoy en tienda", 15, protected_strings=["Lumina"]).json()
    assert len(calls) == 2
    assert data["protected_ok"] is False and data["missing"] == ["Lumina"]


def test_shorten_validation_and_safety(client):
    assert shorten(client, "texto", 4).status_code == 422
    assert shorten(client, "texto", 2001).status_code == 422
    assert shorten(client, "texto largo", 5, locale="ja").status_code == 400
    blocked = shorten(client, "sieg heil y mas", 10)
    assert blocked.status_code == 422 and blocked.json()["error"]["code"] == "content_blocked"


@pytest.mark.parametrize(
    ("locale", "raw", "fixed"),
    [
        ("it", "un mondo di creativit\u00a0 festiva!", "un mondo di creatività festiva!"),
        ("it", "Qualit\u00a0", "Qualità"),
        ("fr", "Voil\u00a0, rendez-vous l\u00a0-bas \u00a0 midi", "Voilà, rendez-vous là-bas à midi"),
        ("fr", "Un monde festif\u00a0! 10\u00a0h - 16\u00a0h", "Un monde festif\u00a0! 10\u00a0h - 16\u00a0h"),
        ("de", "Größe über Straße", "Größe über Straße"),
    ],
)
def test_lost_accented_letter_is_repaired(locale, raw, fixed):
    assert translation.repair(raw, locale) == (fixed, False)


def test_garbled_letter_is_retried_then_cleaned(client):
    answers = ["Gr\ufffd\ufffde", "Größe"]

    calls: list[int] = []

    def answer(req):
        ids = [item["id"] for item in translation._payload(req.user)["items"]]
        text = answers[min(len(calls), 1)]
        calls.append(1)
        return {"items": [{"id": i, "text": text} for i in ids]}

    register_mock(translation.TRANSLATE_TASK, answer)
    body = translate(client, [{"id": "a", "text": "Size"}], locale="de").json()
    assert body["items"][0]["text"] == "Größe"
    assert len(calls) == 2


def test_shortened_text_keeps_the_accented_letter(client):
    register_mock(translation.SHORTEN_TASK, lambda req: {"text": "Creativit\u00a0"})
    result = translation.shorten_text("it", "Creatività festiva per tutti", None, 12, "body", [], None)
    assert result["text"] == "Creatività"
