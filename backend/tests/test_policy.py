import json

import pytest

from app.flowforge.catalog import FORMAT_PRESETS, normalize_hex, resolve_locale, slugify
from app.flowforge.models import Pipeline
from app.flowforge.policy import (
    CANONICAL_ORDER,
    DEFAULT_NAMING,
    DEPENDENCIES,
    STRUCTURAL_CODES,
    PolicyContext,
    render_name,
    structural_errors,
    summarize,
    validate_pipeline,
)

PALETTE = {"id": "pal_dark", "name": "Dark", "tokens": [{"from": "#ffffff", "to": "#0f1a2e"}]}
GLOSSARY = {"id": "glo_1", "name": "Brand", "terms": [], "do_not_translate": []}
CTX = PolicyContext(existing_pages=1, palettes={"pal_dark": PALETTE}, glossaries={"glo_1": GLOSSARY})


def loc(*locales, **params):
    return {"type": "localize_copy", "params": {"locales": list(locales or ("es", "fr")), **params}}


def theme(**params):
    params.setdefault("palette_id", "pal_dark")
    return {"type": "apply_brand_theme", "params": params}


def adapt(*formats, **params):
    items = [{"id": f} if isinstance(f, str) else f for f in (formats or ("instagram_story",))]
    return {"type": "adapt_canvas", "params": {"formats": items, **params}}


def fit(**params):
    return {"type": "fit_text", "params": params}


def create(**params):
    return {"type": "create_outputs", "params": params}


def pipe(*steps, campaign="summer-sale"):
    return {"campaign": campaign, "steps": [{"id": f"s{i}", **step} for i, step in enumerate(steps, start=1)]}


def run(pipeline, mode="validate", ctx=CTX):
    return validate_pipeline(pipeline, ctx, mode)


def codes(result, severity=None):
    return [i["code"] for i in result["issues"] if severity is None or i["severity"] == severity]


def step_params(result, step_type):
    return next(s["params"] for s in result["pipeline"]["steps"] if s["type"] == step_type)


# --------------------------------------------------------------------------- happy path


def test_full_pipeline_is_ok_and_normalised():
    result = run(pipe(loc("es", "fr"), theme(), adapt("instagram_story", "linkedin_post"), fit(), create()))
    assert result["ok"], result["issues"]
    assert result["issues"] == []
    assert result["output_count"] == 4
    assert result["max_outputs"] == 98
    assert [o["key"] for o in result["outputs"]] == [
        "es__instagram_story",
        "es__linkedin_post",
        "fr__instagram_story",
        "fr__linkedin_post",
    ]
    assert result["outputs"][0]["name"] == "summer-sale-es-instagram-story"
    assert result["outputs"][0]["format"] == FORMAT_PRESETS["instagram_story"]
    Pipeline.model_validate(result["pipeline"])


def test_constants_exported():
    assert CANONICAL_ORDER == ["localize_copy", "apply_brand_theme", "adapt_canvas", "fit_text", "create_outputs"]
    assert DEPENDENCIES["fit_text"] == ["localize_copy", "adapt_canvas"]
    assert set(DEPENDENCIES["create_outputs"]) == set(CANONICAL_ORDER) - {"create_outputs"}
    assert {"unknown_action", "duplicate_step", "bad_order", "create_not_last", "missing_create"} <= STRUCTURAL_CODES
    assert {"too_many_steps", "invalid_step"} <= STRUCTURAL_CODES


def test_validation_result_shape():
    result = run(pipe(theme(), create()))
    assert set(result) == {"ok", "pipeline", "issues", "outputs", "output_count", "max_outputs"}
    result = run(pipe(loc("ja"), create()))
    issue = result["issues"][0]
    assert set(issue) == {"severity", "code", "message", "step_id", "field", "value"}


# --------------------------------------------------------------------------- structure


def test_unknown_action_is_error():
    result = run(pipe(loc(), {"type": "resize_video", "params": {}}, create()))
    assert "unknown_action" in codes(result, "error")
    assert not result["ok"]
    assert structural_errors(result)
    issue = next(i for i in result["issues"] if i["code"] == "unknown_action")
    assert issue["value"] == "resize_video"


def test_duplicate_step_is_error():
    result = run(pipe(loc("es"), loc("fr"), create()))
    assert "duplicate_step" in codes(result, "error")


def test_too_many_steps():
    result = run(pipe(loc(), theme(), adapt(), fit(), theme(), create()))
    assert "too_many_steps" in codes(result, "error")


@pytest.mark.parametrize("steps", [None, [], "nope", 5])
def test_steps_must_be_a_non_empty_list(steps):
    result = run({"campaign": "x", "steps": steps})
    assert "invalid_step" in codes(result, "error")
    assert not result["ok"]


def test_non_dict_pipeline():
    result = run(["not", "a", "dict"])
    assert not result["ok"]
    assert "invalid_step" in codes(result)


def test_non_dict_step_and_params():
    result = run({"campaign": "x", "steps": ["oops", {"type": "localize_copy", "params": "bad"}, create()]})
    assert codes(result, "error").count("invalid_step") >= 2


def test_missing_ids_are_generated():
    raw = {"steps": [loc("es"), create()]}
    result = run(raw)
    assert result["ok"], result["issues"]
    assert [s["id"] for s in result["pipeline"]["steps"]] == ["s1", "s2"]


def test_generated_ids_avoid_existing():
    raw = {"steps": [{"id": "s2", **loc("es")}, create()]}
    ids = [s["id"] for s in run(raw)["pipeline"]["steps"]]
    assert len(set(ids)) == 2 and ids[0] == "s2"


def test_duplicate_ids_error_in_validate_regenerated_in_plan():
    raw = {"steps": [{"id": "a", **loc("es")}, {"id": "a", **create()}]}
    assert "invalid_step" in codes(run(raw), "error")
    planned = run(raw, "plan")
    assert planned["ok"], planned["issues"]
    ids = [s["id"] for s in planned["pipeline"]["steps"]]
    assert len(set(ids)) == 2


def test_long_id_is_error():
    raw = {"steps": [{"id": "x" * 41, **loc("es")}, create()]}
    assert "invalid_step" in codes(run(raw), "error")


def test_missing_create_error_in_validate():
    result = run(pipe(loc()))
    assert "missing_create" in codes(result, "error")


def test_missing_create_added_in_plan():
    result = run(pipe(loc("es")), "plan")
    assert result["ok"], result["issues"]
    assert "missing_create" in codes(result, "warning")
    assert result["pipeline"]["steps"][-1]["type"] == "create_outputs"
    assert result["pipeline"]["steps"][-1]["params"] == {"naming": DEFAULT_NAMING}


@pytest.mark.parametrize("mode", ["plan", "validate", "run", "save"])
def test_create_not_last(mode):
    result = run(pipe(loc(), create(), theme()), mode)
    assert "create_not_last" in codes(result, "error")


def test_no_transform():
    result = run(pipe(fit(), create()))
    assert "no_transform" in codes(result, "error")
    assert "nothing_to_fit" in codes(result, "warning")


def test_only_create_is_no_transform():
    assert "no_transform" in codes(run(pipe(create())), "error")


# --------------------------------------------------------------------------- order


@pytest.mark.parametrize(
    "order",
    [
        ["localize_copy", "apply_brand_theme", "adapt_canvas", "fit_text", "create_outputs"],
        ["apply_brand_theme", "localize_copy", "adapt_canvas", "fit_text", "create_outputs"],
        ["localize_copy", "adapt_canvas", "apply_brand_theme", "fit_text", "create_outputs"],
        ["adapt_canvas", "localize_copy", "fit_text", "apply_brand_theme", "create_outputs"],
        ["adapt_canvas", "apply_brand_theme", "localize_copy", "fit_text", "create_outputs"],
        ["apply_brand_theme", "adapt_canvas", "localize_copy", "fit_text", "create_outputs"],
    ],
)
def test_allowed_orders(order):
    builders = {
        "localize_copy": loc,
        "apply_brand_theme": theme,
        "adapt_canvas": adapt,
        "fit_text": fit,
        "create_outputs": create,
    }
    result = run(pipe(*(builders[t]() for t in order)))
    assert result["ok"], result["issues"]


@pytest.mark.parametrize(
    ("steps", "dep"),
    [
        ([fit(), loc(), create()], "localize_copy"),
        ([loc(), fit(), adapt(), create()], "adapt_canvas"),
        ([fit(), adapt(), loc(), create()], "localize_copy"),
    ],
)
def test_fit_before_dependency_is_bad_order(steps, dep):
    result = run(pipe(*steps))
    bad = [i for i in result["issues"] if i["code"] == "bad_order"]
    assert bad and bad[0]["severity"] == "error"
    assert dep in {i["value"] for i in bad}
    assert structural_errors(result)


def test_fit_without_localize_or_adapt_warns():
    result = run(pipe(theme(), fit(), create()))
    assert result["ok"]
    assert codes(result, "warning") == ["nothing_to_fit"]


# --------------------------------------------------------------------------- localize_copy


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        (["es-MX"], ["es"]),
        (["pt_BR"], ["pt"]),
        (["PT"], ["pt"]),
        (["Spanish"], ["es"]),
        (["es", "ES", "es-ES"], ["es"]),
    ],
)
def test_locale_normalisation_warns(raw, expected):
    result = run(pipe(loc(*raw), create()))
    assert result["ok"], result["issues"]
    assert step_params(result, "localize_copy")["locales"] == expected
    assert "locale_normalized" in codes(result, "warning")


def test_locales_deduped_without_warning():
    result = run(pipe(loc("es", "fr", "es"), create()))
    assert step_params(result, "localize_copy")["locales"] == ["es", "fr"]
    assert result["issues"] == []


def test_locales_string_is_accepted():
    result = run(pipe({"type": "localize_copy", "params": {"locales": "es, fr"}}, create()))
    assert step_params(result, "localize_copy")["locales"] == ["es", "fr"]


@pytest.mark.parametrize(
    ("code", "fragment"),
    [
        ("ja", "Japanese uses a non-Latin script"),
        ("zh", "Chinese uses a non-Latin script"),
        ("ar", "Arabic uses a non-Latin script"),
        ("ru", "Russian uses a non-Latin script"),
        ("pl", "Polish is not available in this release"),
        ("sv", "Swedish is not available in this release"),
        ("tr", "Turkish is not available in this release"),
        ("xx", "not a language this release recognises"),
    ],
)
def test_unsupported_locale_error_in_validate(code, fragment):
    result = run(pipe(loc("es", code), create()))
    issue = next(i for i in result["issues"] if i["code"] == "unsupported_locale")
    assert issue["severity"] == "error"
    assert fragment in issue["message"]
    assert issue["step_id"] == "s1" and issue["field"] == "locales"
    assert not result["ok"]


def test_unsupported_locale_message_lists_supported():
    message = resolve_locale("pl").reason
    assert message.endswith("Supported: Spanish, French, German, Italian, Portuguese, Dutch.")
    assert "Latin-script languages only, because many template fonts lack the glyphs." in resolve_locale("ja").reason


def test_unsupported_locale_removed_with_warning_in_plan():
    result = run(pipe(loc("ja", "es"), create()), "plan")
    assert result["ok"], result["issues"]
    assert step_params(result, "localize_copy")["locales"] == ["es"]
    issue = next(i for i in result["issues"] if i["code"] == "unsupported_locale")
    assert issue["severity"] == "warning" and issue["value"] == "ja"


def test_only_unsupported_in_plan_gives_missing_locales():
    result = run(pipe(loc("ja"), create()), "plan")
    assert "missing_locales" in codes(result, "error")


def test_empty_locales():
    result = run(pipe({"type": "localize_copy", "params": {"locales": []}}, create()))
    assert "missing_locales" in codes(result, "error")


def test_six_locales_ok():
    result = run(pipe(loc("es", "fr", "de", "it", "pt", "nl"), create()))
    assert result["ok"]
    assert result["output_count"] == 6


@pytest.mark.parametrize("tone", ["neutral", "formal", "friendly", "playful", "FORMAL", None])
def test_valid_tones(tone):
    result = run(pipe(loc("es", tone=tone), create()))
    assert result["ok"]
    assert step_params(result, "localize_copy")["tone"] == (tone or "neutral").lower()


def test_invalid_tone_error_in_validate_default_in_plan():
    assert "invalid_tone" in codes(run(pipe(loc("es", tone="sarcastic"), create())), "error")
    planned = run(pipe(loc("es", tone="sarcastic"), create()), "plan")
    assert planned["ok"]
    assert "invalid_tone" in codes(planned, "warning")
    assert step_params(planned, "localize_copy")["tone"] == "neutral"


def test_glossary_must_exist():
    assert run(pipe(loc("es", glossary_id="glo_1"), create()))["ok"]
    result = run(pipe(loc("es", glossary_id="glo_missing"), create()))
    assert "unknown_glossary" in codes(result, "error")
    planned = run(pipe(loc("es", glossary_id="glo_missing"), create()), "plan")
    assert planned["ok"]
    assert step_params(planned, "localize_copy")["glossary_id"] is None


def test_protected_strings_cleaned():
    params = step_params(
        run(pipe(loc("es", protected_strings=["  Lumina ", "", "Lumina", "SunGlow", 5, "   "]), create())),
        "localize_copy",
    )
    assert params["protected_strings"] == ["Lumina", "SunGlow"]


def test_protected_strings_limits():
    too_long = run(pipe(loc("es", protected_strings=["x" * 201]), create()))
    assert "invalid_protected" in codes(too_long, "error")
    many = [f"word{i}" for i in range(51)]
    assert "too_many_protected" in codes(run(pipe(loc("es", protected_strings=many), create())), "error")
    planned = run(pipe(loc("es", protected_strings=many), create()), "plan")
    assert len(step_params(planned, "localize_copy")["protected_strings"]) == 50


def test_localize_defaults():
    params = step_params(run(pipe(loc("es"), create())), "localize_copy")
    assert params == {"locales": ["es"], "tone": "neutral", "glossary_id": None, "protected_strings": []}


# --------------------------------------------------------------------------- apply_brand_theme


def test_palette_tokens_resolved_into_snapshot():
    result = run(pipe(theme(tokens=[{"from": "#000", "to": "#111"}]), create()))
    assert step_params(result, "apply_brand_theme") == {
        "palette_id": "pal_dark",
        "tokens": [{"from": "#FFFFFF", "to": "#0F1A2E"}],
        "locked_node_ids": [],
    }


def test_unknown_palette():
    result = run(pipe(theme(palette_id="pal_gone"), create()))
    assert "unknown_palette" in codes(result, "error")
    planned = run(pipe(theme(palette_id="pal_gone"), create()), "plan")
    assert "unknown_palette" in codes(planned, "warning")
    assert "missing_tokens" in codes(planned, "error")
    assert step_params(planned, "apply_brand_theme")["palette_id"] is None


def test_missing_tokens_without_palette():
    result = run(pipe(theme(palette_id=None, tokens=[]), create()))
    issue = next(i for i in result["issues"] if i["code"] == "missing_tokens")
    assert issue["message"] == "Choose a palette or add colour pairs."


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("#fff", "#FFFFFF"),
        ("FFF", "#FFFFFF"),
        ("#0f1a2e", "#0F1A2E"),
        ("0F1A2E", "#0F1A2E"),
        ("#0f1a2e80", "#0F1A2E"),
        ("  #AbC  ", "#AABBCC"),
    ],
)
def test_hex_normalisation(raw, expected):
    assert normalize_hex(raw) == expected
    result = run(pipe(theme(palette_id=None, tokens=[{"from": raw, "to": "#000"}]), create()))
    assert result["ok"], result["issues"]
    assert step_params(result, "apply_brand_theme")["tokens"] == [{"from": expected, "to": "#000000"}]


@pytest.mark.parametrize("raw", ["#12", "#12345", "#GGGGGG", "red", "", None, 123, "#1234567"])
def test_invalid_colours(raw):
    assert normalize_hex(raw) is None
    result = run(pipe(theme(palette_id=None, tokens=[{"from": raw, "to": "#000"}]), create()))
    assert "invalid_color" in codes(result, "error")


def test_duplicate_from_colour():
    tokens = [{"from": "#fff", "to": "#000"}, {"from": "#FFFFFF", "to": "#111"}]
    result = run(pipe(theme(palette_id=None, tokens=tokens), create()))
    assert "duplicate_color" in codes(result, "error")


def test_too_many_tokens():
    tokens = [{"from": f"#{i:06X}", "to": "#000"} for i in range(25)]
    assert "too_many_tokens" in codes(run(pipe(theme(palette_id=None, tokens=tokens), create())), "error")
    ok = run(pipe(theme(palette_id=None, tokens=tokens[:24]), create()))
    assert ok["ok"]


def test_locked_node_ids():
    result = run(pipe(theme(locked_node_ids=["n1", "n1", "n2", 4]), create()))
    assert step_params(result, "apply_brand_theme")["locked_node_ids"] == ["n1", "n2"]
    too_many = run(pipe(theme(locked_node_ids=[f"n{i}" for i in range(201)]), create()))
    assert "invalid_locked_nodes" in codes(too_many, "error")
    too_long = run(pipe(theme(locked_node_ids=["x" * 101]), create()))
    assert "invalid_locked_nodes" in codes(too_long, "error")


# --------------------------------------------------------------------------- adapt_canvas


def test_preset_takes_name_and_size_from_catalog():
    result = run(pipe(adapt({"id": "linkedin_post", "name": "whatever", "width": 1, "height": 1}), create()))
    assert result["ok"]
    assert step_params(result, "adapt_canvas")["formats"] == [FORMAT_PRESETS["linkedin_post"]]


def test_all_presets_valid():
    result = run(pipe(adapt(*list(FORMAT_PRESETS)), create()))
    assert result["ok"], result["issues"]
    assert result["output_count"] == 8


def test_custom_format():
    result = run(pipe(adapt({"id": None, "name": "Web banner", "width": 1200, "height": 300}), create()))
    assert result["ok"], result["issues"]
    assert step_params(result, "adapt_canvas")["formats"] == [
        {"id": "web-banner", "name": "Web banner", "width": 1200, "height": 300}
    ]
    assert result["outputs"][0]["name"] == "summer-sale-web-banner"
    assert result["outputs"][0]["key"] == "orig__web-banner"


@pytest.mark.parametrize("fid", [None, "custom", "something_unknown"])
def test_custom_format_without_name(fid):
    result = run(pipe(adapt({"id": fid, "width": 1200, "height": 300}), create()))
    assert result["ok"], result["issues"]
    assert step_params(result, "adapt_canvas")["formats"][0] == {
        "id": "custom-1200x300",
        "name": "Custom 1200x300",
        "width": 1200,
        "height": 300,
    }


def test_custom_ids_unique():
    result = run(
        pipe(
            adapt(
                {"id": None, "name": "Banner", "width": 1200, "height": 300},
                {"id": None, "name": "Banner", "width": 1500, "height": 400},
            ),
            create(naming="{campaign}-{index}"),
        )
    )
    assert [f["id"] for f in step_params(result, "adapt_canvas")["formats"]] == ["banner", "banner-2"]


@pytest.mark.parametrize(
    "fmt",
    [
        {"id": None, "name": "Tiny", "width": 99, "height": 300},
        {"id": None, "name": "Huge", "width": 8001, "height": 4000},
        {"id": None, "name": "Strip", "width": 8000, "height": 900},
        {"id": None, "name": "Float", "width": 1200.5, "height": 300},
        {"id": None, "name": "Text", "width": "1200", "height": 300},
        {"id": None, "name": "x" * 41, "width": 1200, "height": 300},
        {"id": None, "name": "No size"},
        "not_a_preset",
    ],
)
def test_invalid_custom_formats(fmt):
    result = run(pipe(adapt(fmt), create()))
    assert "invalid_format" in codes(result, "error")


def test_aspect_ratio_boundary_ok():
    assert run(pipe(adapt({"id": None, "name": "Wide", "width": 8000, "height": 1000}), create()))["ok"]


def test_duplicate_size_dropped_with_warning():
    result = run(pipe(adapt("instagram_story", {"id": None, "name": "Tall", "width": 1080, "height": 1920}), create()))
    assert result["ok"]
    assert "duplicate_format" in codes(result, "warning")
    assert len(step_params(result, "adapt_canvas")["formats"]) == 1


def test_formats_bounds():
    assert "missing_formats" in codes(run(pipe({"type": "adapt_canvas", "params": {"formats": []}}, create())))
    nine = [{"id": None, "name": f"F{i}", "width": 1000 + i, "height": 1000} for i in range(9)]
    assert "too_many_formats" in codes(run(pipe(adapt(*nine), create(naming="{campaign}-{index}"))), "error")


def test_strategy():
    assert step_params(run(pipe(adapt(), create())), "adapt_canvas")["strategy"] == "cover_background"
    assert step_params(run(pipe(adapt(strategy="scale_fit"), create())), "adapt_canvas")["strategy"] == "scale_fit"
    assert "invalid_strategy" in codes(run(pipe(adapt(strategy="stretch"), create())), "error")
    assert "invalid_strategy" in codes(run(pipe(adapt(strategy="stretch"), create()), "plan"), "warning")


# --------------------------------------------------------------------------- fit_text


def test_fit_defaults():
    params = step_params(run(pipe(loc("es"), fit(), create())), "fit_text")
    assert params == {"min_font_pct": 70, "max_lines": None, "priority": ["headline", "cta", "body", "legal", "other"]}


@pytest.mark.parametrize("pct", [50, 80, 100])
def test_fit_min_pct_valid(pct):
    result = run(pipe(loc("es"), fit(min_font_pct=pct), create()))
    assert result["ok"] and step_params(result, "fit_text")["min_font_pct"] == pct


@pytest.mark.parametrize("pct", [49, 101, 0, "80", 80.5, True])
def test_fit_min_pct_invalid(pct):
    assert "invalid_fit" in codes(run(pipe(loc("es"), fit(min_font_pct=pct), create())), "error")


def test_fit_min_pct_clamped_in_plan():
    result = run(pipe(loc("es"), fit(min_font_pct=30), create()), "plan")
    assert result["ok"]
    assert step_params(result, "fit_text")["min_font_pct"] == 50


@pytest.mark.parametrize(("lines", "ok"), [(None, True), (1, True), (20, True), (0, False), (21, False), ("2", False)])
def test_fit_max_lines(lines, ok):
    result = run(pipe(loc("es"), fit(max_lines=lines), create()))
    assert result["ok"] is ok


def test_fit_priority_completed_and_deduped():
    result = run(pipe(loc("es"), fit(priority=["cta", "cta", "legal", "banana"]), create()))
    assert step_params(result, "fit_text")["priority"] == ["cta", "legal", "headline", "body", "other"]
    assert "invalid_priority" in codes(result, "warning")


# --------------------------------------------------------------------------- create_outputs and naming


def test_naming_default():
    assert step_params(run(pipe(loc("es"), create(naming=None)), "validate"), "create_outputs") == {
        "naming": DEFAULT_NAMING
    }


@pytest.mark.parametrize("naming", ["{campaign}_{locale}_{width}x{height}", "{index}-{format}", "promo-{locale}"])
def test_naming_valid(naming):
    assert run(pipe(loc("es"), adapt(), fit(), create(naming=naming)))["ok"]


def test_naming_unknown_placeholder():
    result = run(pipe(loc("es"), create(naming="{campaign}-{lang}")))
    issue = next(i for i in result["issues"] if i["code"] == "invalid_naming")
    assert issue["severity"] == "error" and "{lang}" in issue["message"]
    planned = run(pipe(loc("es"), create(naming="{campaign}-{lang}")), "plan")
    assert step_params(planned, "create_outputs")["naming"] == DEFAULT_NAMING
    assert "invalid_naming" in codes(planned, "warning")


def test_naming_too_long():
    assert "invalid_naming" in codes(run(pipe(loc("es"), create(naming="x" * 121))), "error")


def test_name_rendering_without_locale_or_format():
    result = run(pipe(theme(), create()))
    assert result["outputs"] == [{"key": "orig__master", "locale": None, "format": None, "name": "summer-sale"}]


def test_name_rendering_placeholders():
    fmt = FORMAT_PRESETS["x_post"]
    assert render_name("{campaign}_{locale}_{width}x{height}-{index}", "c", "fr", fmt, 3) == "c_fr_1600x900-3"
    assert render_name("{campaign}--{locale}__{format}", "c", None, None, 1) == "c"
    assert render_name("{campaign} - {locale}", "c", "es", None, 1) == "c - es"
    assert render_name("{campaign}-{locale}-{format}", "c", "es", fmt, 1) == "c-es-x-post"
    assert render_name("{locale}", "c", None, None, 1) == "c"
    assert render_name("{campaign}_{locale}-{format}", "c", None, fmt, 1) == "c_x-post"
    assert len(render_name("x" * 120, "c", None, None, 1)) == 80


def test_duplicate_names_error_in_validate():
    result = run(
        pipe(loc("es"), adapt("instagram_story", "linkedin_post"), fit(), create(naming="{campaign}-{locale}"))
    )
    assert "duplicate_names" in codes(result, "error")


def test_duplicate_names_fixed_in_plan():
    raw = pipe(loc("es"), adapt("instagram_story", "linkedin_post"), fit(), create(naming="{campaign}-{locale}"))
    result = run(raw, "plan")
    assert result["ok"], result["issues"]
    assert "duplicate_names" in codes(result, "warning")
    assert [o["name"] for o in result["outputs"]] == ["summer-sale-es-1", "summer-sale-es-2"]
    # The fix lives in the naming pattern, so the normalised plan re-validates cleanly.
    assert run(result["pipeline"])["ok"]


# --------------------------------------------------------------------------- campaign


@pytest.mark.parametrize(
    ("raw", "expected"),
    [
        ("Summer Sale!", "summer-sale"),
        ("summer-sale", "summer-sale"),
        ("  Été 2026  ", "ete-2026"),
        ("", "campaign"),
        (None, "campaign"),
        (42, "campaign"),
        ("x" * 60, "x" * 40),
        ("!!!", "campaign"),
    ],
)
def test_campaign_slug(raw, expected):
    assert run(pipe(loc("es"), create(), campaign=raw))["pipeline"]["campaign"] == expected


# --------------------------------------------------------------------------- outputs and page cap


def test_output_order_locales_outer_formats_inner():
    result = run(pipe(loc("de", "it"), adapt("x_post", "pinterest_pin", "facebook_post"), fit(), create()))
    assert [o["key"] for o in result["outputs"]] == [
        "de__x_post",
        "de__pinterest_pin",
        "de__facebook_post",
        "it__x_post",
        "it__pinterest_pin",
        "it__facebook_post",
    ]


def test_format_only_outputs():
    result = run(pipe(adapt("x_post", "pinterest_pin"), fit(), create()))
    assert [o["key"] for o in result["outputs"]] == ["orig__x_post", "orig__pinterest_pin"]
    assert all(o["locale"] is None for o in result["outputs"])


@pytest.mark.parametrize(("existing", "expected"), [(0, 99), (1, 98), (50, 49), (99, 0), (150, 0), (-5, 99)])
def test_max_outputs(existing, expected):
    result = run(pipe(loc("es"), create()), ctx=PolicyContext(existing_pages=existing))
    assert result["max_outputs"] == expected


def test_page_cap_error_message():
    ctx = PolicyContext(existing_pages=94)
    result = run(
        pipe(
            loc("es", "fr", "de"), adapt("x_post", "pinterest_pin", "facebook_post", "linkedin_post"), fit(), create()
        ),
        ctx=ctx,
    )
    issue = next(i for i in result["issues"] if i["code"] == "page_cap")
    assert issue["message"] == (
        "This plan makes 12 pages but the document has room for 5 more (an Adobe Express document holds up to "
        "99 pages). Remove a language or a format."
    )
    assert not result["ok"]


@pytest.mark.parametrize(("mode", "capped"), [("plan", True), ("validate", True), ("run", True), ("save", False)])
def test_page_cap_per_mode(mode, capped):
    ctx = PolicyContext(existing_pages=98)
    result = run(pipe(loc("es", "fr"), create()), mode, ctx)
    assert ("page_cap" in codes(result, "error")) is capped


def test_exactly_at_cap_is_ok():
    result = run(pipe(loc("es", "fr"), create()), ctx=PolicyContext(existing_pages=97))
    assert result["ok"]


# --------------------------------------------------------------------------- helpers


def test_slugify():
    assert slugify("Instagram Story") == "instagram-story"
    assert slugify("  Ça va?  ") == "ca-va"


def test_summarize():
    result = run(pipe(loc("es", "fr"), theme(), adapt("instagram_story", "linkedin_post"), fit(), create()))
    summary = summarize(result["pipeline"], {"pal_dark": PALETTE})
    assert summary == {
        "locales": ["es", "fr"],
        "formats": ["Instagram Story", "LinkedIn post"],
        "palette": "Dark",
        "output_count": 4,
        "steps": ["localize_copy", "apply_brand_theme", "adapt_canvas", "fit_text", "create_outputs"],
    }


# --------------------------------------------------------------------------- hostile input


def test_injected_fields_are_dropped():
    raw = pipe(loc("es", admin=True), adapt("instagram_story"), create(naming="{campaign}-{locale}"))
    raw["owner"] = "someone-else"
    raw["steps"][0]["extra"] = {"__proto__": 1}
    raw["steps"][1]["params"]["formats"][0].update({"width": 1, "height": 99999})  # preset wins
    result = run(raw)
    assert result["ok"], result["issues"]
    assert set(result["pipeline"]) == {"campaign", "steps"}
    assert set(result["pipeline"]["steps"][0]) == {"id", "type", "params"}
    assert "admin" not in step_params(result, "localize_copy")
    assert step_params(result, "adapt_canvas")["formats"][0]["width"] == 1080
    Pipeline.model_validate(result["pipeline"])


@pytest.mark.parametrize("value", [float("nan"), float("inf"), -float("inf"), -70, 1e308, True, "70", None])
def test_non_finite_and_odd_numbers_never_pass(value):
    raw = pipe(adapt({"id": None, "name": "Odd", "width": value, "height": 500}), fit(min_font_pct=value), create())
    result = run(raw)
    assert not result["ok"]
    assert "invalid_format" in codes(result, "error")
    for issue in result["issues"]:
        assert not (isinstance(issue["value"], float) and issue["value"] != issue["value"])  # no NaN echoed


@pytest.mark.parametrize(
    ("width", "height", "ok"),
    [(8000, 8000, True), (8001, 1000, False), (99, 500, False), (100, 800, True), (100, 801, False), (0, 0, False)],
)
def test_custom_canvas_bounds(width, height, ok):
    result = run(pipe(adapt({"id": None, "name": "C", "width": width, "height": height}), create()))
    assert result["ok"] is ok


@pytest.mark.parametrize("raw", ["", "  ", "x" * 41, "zh-Hant", "sr-Latn", "‮es", "es\u0000", "e s", "🇪🇸"])
def test_odd_locales_never_pass_as_supported(raw):
    result = run(pipe(loc(raw), create()))
    assert not result["ok"]
    assert all(code in ("es", "fr", "de", "it", "pt", "nl") for code in step_params(result, "localize_copy")["locales"])


def test_huge_lists_are_bounded_and_fast():
    import time

    big = [f"n{i}" for i in range(100_000)]
    started = time.monotonic()
    result = run(
        pipe(
            loc("es", protected_strings=big),
            theme(locked_node_ids=big),
            adapt(*[{"id": None, "name": f"F{i}", "width": 1000, "height": 1000 + i} for i in range(5000)]),
            create(),
        )
    )
    assert time.monotonic() - started < 2.0
    assert not result["ok"]
    assert {"too_many_protected", "invalid_locked_nodes", "too_many_formats"} <= set(codes(result, "error"))


def test_many_steps_bound_the_issue_list():
    result = run({"campaign": "c", "steps": [{"type": f"nope{i}"} for i in range(10_000)]})
    assert not result["ok"]
    assert "too_many_steps" in codes(result, "error")
    assert len(result["issues"]) <= 60


def test_errors_beyond_the_issue_cap_still_fail_validation():
    tokens = [{"from": "#000000", "to": "bad"}] * 100
    result = run(pipe(theme(palette_id=None, tokens=tokens), create()))
    assert len(result["issues"]) <= 60
    assert not result["ok"]


def test_random_hostile_pipelines_never_crash_and_ok_means_well_formed():
    import random

    rng = random.Random(7)
    odd = [None, True, 0, -1, 1.5, float("nan"), "", "x" * 300, [], {}, "es", "{evil}", "#fff", 8001, 1080]
    types = [*CANONICAL_ORDER, "delete_page", "", None]
    for _ in range(3000):
        steps = []
        for stype in rng.sample(types, rng.randint(0, len(types))):
            params = {
                "locales": [rng.choice(["es", "fr", "ja", "pt_BR", rng.choice(odd)]) for _ in range(rng.randint(0, 8))],
                "tone": rng.choice(["neutral", "angry", rng.choice(odd)]),
                "palette_id": rng.choice([None, "pal_dark", "gone"]),
                "tokens": [{"from": rng.choice(["#000", rng.choice(odd)]), "to": "#123456"}],
                "formats": [rng.choice(["instagram_story", "x_post", {"width": rng.choice(odd), "height": 900}])],
                "min_font_pct": rng.choice([50, 70, 101, rng.choice(odd)]),
                "max_lines": rng.choice([None, 3, 0, rng.choice(odd)]),
                "naming": rng.choice([None, "{campaign}", "{index}", rng.choice(odd)]),
            }
            steps.append({"id": rng.choice(["s1", "s2", 3, rng.choice(odd)]), "type": stype, "params": params})
        ctx = PolicyContext(existing_pages=rng.choice([0, 50, 98, 99, -3]), palettes={"pal_dark": PALETTE})
        for mode in ("plan", "validate", "save", "run"):
            result = validate_pipeline({"campaign": rng.choice(odd), "steps": steps}, ctx, mode)
            if result["ok"]:
                Pipeline.model_validate(result["pipeline"])
                names = [o["name"] for o in result["outputs"]]
                assert len(set(names)) == len(names)
                if mode != "save":
                    assert result["output_count"] <= max(0, 99 - max(0, ctx.existing_pages))


def test_the_model_does_not_choose_the_resize_style():
    from app.flowforge.planner import PLAN_SCHEMA, SYSTEM

    assert "scale_fit" not in json.dumps(PLAN_SCHEMA) + SYSTEM
