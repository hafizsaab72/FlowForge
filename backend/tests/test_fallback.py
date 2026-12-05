import pytest

from app.flowforge.fallback import NO_PALETTE_NOTE, apply_fields, parse_prompt
from app.flowforge.planner import PLAN_SCHEMA
from app.flowforge.policy import PolicyContext, validate_pipeline
from app.llm import _validation_error

DARK = {"id": "pal_dark", "name": "Dark", "tokens": [{"from": "#FFFFFF", "to": "#0F1A2E"}]}
NIGHT_SKY = {"id": "pal_night", "name": "Night sky", "tokens": [{"from": "#FFFFFF", "to": "#000000"}]}
LIGHT = {"id": "pal_light", "name": "Light", "tokens": [{"from": "#000000", "to": "#FFFFFF"}]}
PALETTES = [DARK, LIGHT]


def ctx(palettes=PALETTES, glossaries=(), existing=1):
    return PolicyContext(
        existing_pages=existing,
        palettes={p["id"]: p for p in palettes},
        glossaries={g["id"]: g for g in glossaries},
    )


def plan(prompt, fields=None, palettes=PALETTES, glossaries=()):
    out = parse_prompt(prompt, fields, list(palettes), list(glossaries))
    assert _validation_error(out, PLAN_SCHEMA) is None, out
    return out, validate_pipeline(out, ctx(palettes, glossaries), "plan")


def types(out):
    return [s["type"] for s in out["steps"]]


def params(out, step_type):
    return next(s["params"] for s in out["steps"] if s["type"] == step_type)


def test_prompt_a():
    out, result = plan(
        "Create Spanish and French versions. Make an Instagram Story and a LinkedIn post for each language. "
        "Use the Dark palette."
    )
    assert types(out) == ["localize_copy", "apply_brand_theme", "adapt_canvas", "fit_text", "create_outputs"]
    assert [s["id"] for s in out["steps"]] == ["s1", "s2", "s3", "s4", "s5"]
    assert params(out, "localize_copy")["locales"] == ["es", "fr"]
    assert params(out, "apply_brand_theme")["palette_id"] == "pal_dark"
    assert [f["id"] for f in params(out, "adapt_canvas")["formats"]] == ["instagram_story", "linkedin_post"]
    assert result["ok"], result["issues"]
    assert result["output_count"] == 4


def test_prompt_b():
    out, result = plan(
        "German, Dutch and Portuguese versions of this post, same size. Keep text at least 80% of its original size."
    )
    assert types(out) == ["localize_copy", "fit_text", "create_outputs"]
    assert params(out, "localize_copy")["locales"] == ["de", "nl", "pt"]
    assert params(out, "fit_text")["min_font_pct"] == 80
    assert result["ok"] and result["output_count"] == 3


def test_prompt_c():
    out, result = plan("Make a dark version of this post. No translation.")
    assert types(out) == ["apply_brand_theme", "create_outputs"]
    assert params(out, "apply_brand_theme")["palette_id"] == "pal_dark"
    assert result["ok"] and result["output_count"] == 1


def test_prompt_e():
    out, result = plan("Italian version as a square post, an Instagram Story and a LinkedIn post.")
    assert params(out, "localize_copy")["locales"] == ["it"]
    assert [f["id"] for f in params(out, "adapt_canvas")["formats"]] == [
        "instagram_square",
        "instagram_story",
        "linkedin_post",
    ]
    assert result["ok"] and result["output_count"] == 3


def test_japanese_rejected_spanish_kept():
    out, result = plan("Japanese and Spanish versions")
    assert params(out, "localize_copy")["locales"] == ["ja", "es"]
    issue = next(i for i in result["issues"] if i["code"] == "unsupported_locale")
    assert issue["severity"] == "warning"
    assert issue["message"].startswith("Japanese uses a non-Latin script.")
    assert result["pipeline"]["steps"][0]["params"]["locales"] == ["es"]
    assert result["ok"]


@pytest.mark.parametrize(
    ("prompt", "expected"),
    [
        ("Versión en español y français", ["es", "fr"]),
        ("Deutsch and Nederlands please", ["de", "nl"]),
        ("castellano, italiano, português", ["es", "it", "pt"]),
        ("Brazilian and Flemish versions", ["pt", "nl"]),
        ("Make ES, FR and IT versions", ["es", "fr", "it"]),
        ("Versions for es-MX and pt_BR", ["es", "pt"]),
        ("Polish, Swedish and Turkish versions", ["pl", "sv", "tr"]),
        (
            "Chinese, Korean, Arabic, Hebrew, Hindi, Russian, Greek, Thai, Ukrainian",
            ["zh", "ko", "ar", "he", "hi", "ru", "el", "th", "uk"],
        ),
        ("polish the headline and make a dark version", []),
        ("Make it pop with a 12 pt font", []),
    ],
)
def test_language_detection(prompt, expected):
    out = parse_prompt(prompt, None, PALETTES, [])
    locales = params(out, "localize_copy")["locales"] if "localize_copy" in types(out) else []
    assert locales == expected


@pytest.mark.parametrize(
    "prompt",
    [
        "Spanish palette swap. No translation.",
        "Use the Dark theme in the same language",
        "Make a dark version, do not translate.",
        "Make a light version without translation",
    ],
)
def test_no_translation(prompt):
    out = parse_prompt(prompt, None, PALETTES, [])
    assert "localize_copy" not in types(out)


def test_dont_translate_with_quote_is_protection_not_no_translation():
    out, result = plan('Spanish version, don\'t translate "Lumina".')
    assert params(out, "localize_copy")["protected_strings"] == ["Lumina"]
    assert result["ok"]


@pytest.mark.parametrize(
    ("prompt", "expected"),
    [
        ('French version. Keep "Lumina" and "SunGlow Pro" as they are.', ["Lumina", "SunGlow Pro"]),
        ("French version. Protect “Lumina”.", ["Lumina"]),
        ("French version, never translate ‘Lumina Air’.", ["Lumina Air"]),
        ("French version, do not translate 'Lumina'.", ["Lumina"]),
        ('French version. "Lumina" is the brand. Keep text big.', []),
    ],
)
def test_protected_strings(prompt, expected):
    out = parse_prompt(prompt, None, PALETTES, [])
    assert params(out, "localize_copy")["protected_strings"] == expected


@pytest.mark.parametrize(
    ("prompt", "expected"),
    [
        ("Spanish version as an Instagram post", ["instagram_square"]),
        ("Make stories and reels", ["instagram_story"]),
        ("A feed post, a portrait and a story", ["instagram_square", "instagram_portrait", "instagram_story"]),
        ("Facebook, Twitter, YouTube and Pinterest", ["facebook_post", "x_post", "youtube_thumbnail", "pinterest_pin"]),
        ("an X post and a thumbnail", ["x_post", "youtube_thumbnail"]),
        ("a dark version, same size, for Instagram story", []),
        ("just a dark version", []),
    ],
)
def test_format_detection(prompt, expected):
    out = parse_prompt(prompt, None, PALETTES, [])
    formats = params(out, "adapt_canvas")["formats"] if "adapt_canvas" in types(out) else []
    assert [f["id"] for f in formats] == expected


@pytest.mark.parametrize("size", ["1200x300", "1200 x 300", "1200×300", "1200X300"])
def test_explicit_sizes(size):
    out, result = plan(f"Make a banner of {size} with the Dark palette")
    assert params(out, "adapt_canvas")["formats"] == [
        {"id": None, "name": "Custom 1200x300", "width": 1200, "height": 300}
    ]
    assert result["ok"], result["issues"]
    assert result["pipeline"]["steps"][-2]["type"] == "fit_text"
    assert result["outputs"][0]["key"] == "orig__custom-1200x300"


def test_explicit_size_mixed_with_preset():
    out = parse_prompt("LinkedIn post and a 728x90 leaderboard", None, [], [])
    assert [f["name"] for f in params(out, "adapt_canvas")["formats"]] == ["LinkedIn post", "Custom 728x90"]


@pytest.mark.parametrize(
    ("prompt", "tone"),
    [
        ("Spanish version, formal please", "formal"),
        ("Spanish version, keep it professional", "formal"),
        ("Spanish version, casual and warm", "friendly"),
        ("Spanish version, friendly", "friendly"),
        ("Spanish version, make it fun", "playful"),
        ("Spanish version, playful", "playful"),
        ("Spanish version", "neutral"),
    ],
)
def test_tone(prompt, tone):
    assert params(parse_prompt(prompt, None, [], []), "localize_copy")["tone"] == tone


@pytest.mark.parametrize(
    ("prompt", "pct"),
    [
        ("Spanish version, keep text at least 80%", 80),
        ("Spanish version, 85% of its original size", 85),
        ("Spanish version, min 60%", 60),
        ("Spanish version, minimum 30%", 50),
        ("Spanish version, at least 150%", 100),
        ("Spanish version", 70),
    ],
)
def test_min_pct(prompt, pct):
    assert params(parse_prompt(prompt, None, [], []), "fit_text")["min_font_pct"] == pct


@pytest.mark.parametrize(
    ("prompt", "lines"),
    [
        ("Spanish version, max 2 lines", 2),
        ("Spanish version, headline in two lines", 2),
        ("Spanish version, 3 lines at most", 3),
        ("Spanish version", None),
    ],
)
def test_max_lines(prompt, lines):
    assert params(parse_prompt(prompt, None, [], []), "fit_text")["max_lines"] == lines


def test_palette_longest_name_wins():
    out = parse_prompt("Use the Night sky palette", None, [DARK, NIGHT_SKY], [])
    assert params(out, "apply_brand_theme")["palette_id"] == "pal_night"


def test_palette_by_theme_word():
    out = parse_prompt("Make a night mode version", None, [DARK, NIGHT_SKY], [])
    assert params(out, "apply_brand_theme")["palette_id"] == "pal_night"
    out = parse_prompt("Make a light theme version", None, PALETTES, [])
    assert params(out, "apply_brand_theme")["palette_id"] == "pal_light"


def test_theme_requested_without_matching_palette():
    out, result = plan("Make an inverted version", palettes=[DARK])
    assert params(out, "apply_brand_theme") == {"palette_id": None, "tokens": [], "locked_node_ids": []}
    assert NO_PALETTE_NOTE in out["notes"]
    assert "missing_tokens" in [i["code"] for i in result["issues"]]


def test_theme_requested_with_no_palettes_saved():
    out = parse_prompt("Use the Dark palette", None, [], [])
    assert params(out, "apply_brand_theme")["palette_id"] is None
    assert out["notes"] == [NO_PALETTE_NOTE]


def test_fit_and_create_always_added():
    out = parse_prompt("Spanish version", None, [], [])
    assert types(out) == ["localize_copy", "fit_text", "create_outputs"]
    out = parse_prompt("Dark palette please", None, PALETTES, [])
    assert types(out) == ["apply_brand_theme", "create_outputs"]


def test_nothing_recognised_still_has_create():
    out, result = plan("Make it better")
    assert types(out) == ["create_outputs"]
    assert "no_transform" in [i["code"] for i in result["issues"]]


def test_fields_override():
    fields = {"locales": ["de", "it"], "formats": ["x_post", "nope"], "palette_id": "pal_light", "tone": "formal"}
    out, result = plan("Spanish version as an Instagram Story with the Dark palette", fields)
    assert params(out, "localize_copy")["locales"] == ["de", "it"]
    assert params(out, "localize_copy")["tone"] == "formal"
    assert [f["id"] for f in params(out, "adapt_canvas")["formats"]] == ["x_post"]
    assert params(out, "apply_brand_theme")["palette_id"] == "pal_light"
    assert result["ok"] and result["output_count"] == 2


def test_fields_add_missing_steps_in_canonical_order():
    out, result = plan("Make it better", {"locales": ["fr"], "formats": ["linkedin_post"], "palette_id": "pal_dark"})
    assert types(out) == ["localize_copy", "apply_brand_theme", "adapt_canvas", "fit_text", "create_outputs"]
    assert [s["id"] for s in out["steps"]] == ["s1", "s2", "s3", "s4", "s5"]
    assert result["ok"]


@pytest.mark.parametrize("fields", [None, {}, {"locales": None, "formats": None, "palette_id": None, "tone": None}])
def test_null_fields_are_ignored(fields):
    out = parse_prompt("Spanish version", fields, [], [])
    assert params(out, "localize_copy")["locales"] == ["es"]


def test_apply_fields_on_normalised_pipeline():
    pipeline = {
        "campaign": "c",
        "steps": [
            {"id": "a", "type": "apply_brand_theme", "params": {"palette_id": "x"}},
            {"id": "b", "type": "create_outputs", "params": {}},
        ],
    }
    out = apply_fields(pipeline, {"locales": ["es"]})
    assert [s["type"] for s in out["steps"]] == ["localize_copy", "apply_brand_theme", "fit_text", "create_outputs"]
    assert pipeline["steps"][0]["params"] == {"palette_id": "x"}  # input not mutated


def test_glossary_by_name():
    glossaries = [{"id": "glo_a", "name": "Retail"}, {"id": "glo_b", "name": "Summer terms"}]
    out = parse_prompt("Spanish version using the Summer terms glossary", None, [], glossaries)
    assert params(out, "localize_copy")["glossary_id"] == "glo_b"
    assert out["notes"] == []


def test_glossary_auto_pick_most_recent():
    glossaries = [
        {"id": "glo_old", "name": "Old", "updated_at": "2026-01-01T00:00:00Z"},
        {"id": "glo_new", "name": "Brand words", "updated_at": "2026-06-01T00:00:00Z"},
    ]
    out = parse_prompt("Spanish version", None, [], glossaries)
    assert params(out, "localize_copy")["glossary_id"] == "glo_new"
    assert out["notes"] == ["Using glossary Brand words."]


def test_glossary_auto_pick_first_without_timestamps():
    out = parse_prompt("Spanish version", None, [], [{"id": "glo_1", "name": "One"}, {"id": "glo_2", "name": "Two"}])
    assert params(out, "localize_copy")["glossary_id"] == "glo_1"


def test_no_glossary_without_localize():
    out = parse_prompt("Dark palette", None, PALETTES, [{"id": "glo_1", "name": "One"}])
    assert out["notes"] == []


@pytest.mark.parametrize(
    ("prompt", "campaign"),
    [
        ('Spanish version for the campaign "Summer Sale 2026"', "Summer Sale 2026"),
        ('Spanish version for the "Back to School" campaign', "Back to School"),
        ("Spanish version for campaign spring-launch", "spring-launch"),
        ("Spanish version for the black-friday campaign", "black-friday"),
        ("Spanish version for this campaign", "campaign"),
        ("Spanish version", "campaign"),
    ],
)
def test_campaign(prompt, campaign):
    assert parse_prompt(prompt, None, [], [])["campaign"] == campaign


def test_campaign_slugged_by_policy():
    _, result = plan('Spanish version for the campaign "Summer Sale 2026"')
    assert result["pipeline"]["campaign"] == "summer-sale-2026"
    assert result["outputs"][0]["name"] == "summer-sale-2026-es"
