"""Pipeline policy: validates and normalises a pipeline (raw JSON dict) against the schema and rules.

Pure functions, no I/O. Works on raw dicts because LLM output and user-edited pipelines arrive as JSON;
problems are reported as friendly issues instead of exceptions.

    result = validate_pipeline(raw, PolicyContext(existing_pages=3, palettes=..., glossaries=...), "validate")
    result["ok"], result["pipeline"], result["issues"], result["outputs"]

Modes:
- "plan": lenient where a planner draft can be repaired (unsupported languages removed with a warning,
  missing create step added, duplicate page names made unique), strict elsewhere.
- "validate" / "run": strict.
- "save": strict, but the page cap is skipped (a saved pipeline can be run in a roomier document).
"""

from __future__ import annotations

import math
import re
from dataclasses import dataclass, field
from typing import Any, Literal

from app.flowforge.catalog import (
    DEFAULT_PRIORITY,
    FORMAT_PRESETS,
    MAX_PAGES,
    ROLES,
    STEP_LABELS,
    SUPPORTED_LOCALES,
    TONES,
    as_int,
    normalize_hex,
    resolve_locale,
    slugify,
)

Mode = Literal["plan", "validate", "save", "run"]

STEP_TYPES: tuple[str, ...] = ("localize_copy", "apply_brand_theme", "adapt_canvas", "fit_text", "create_outputs")
CANONICAL_ORDER: list[str] = list(STEP_TYPES)
TRANSFORM_TYPES: tuple[str, ...] = ("localize_copy", "apply_brand_theme", "adapt_canvas")
DEPENDENCIES: dict[str, list[str]] = {
    "fit_text": ["localize_copy", "adapt_canvas"],
    "create_outputs": ["localize_copy", "apply_brand_theme", "adapt_canvas", "fit_text"],
}
STRUCTURAL_CODES = {
    "unknown_action",
    "duplicate_step",
    "bad_order",
    "create_not_last",
    "missing_create",
    "too_many_steps",
    "invalid_step",
}

MAX_STEPS = 5
MAX_STEP_ID = 40
MAX_LOCALES = 6
MAX_PROTECTED = 50
MAX_PROTECTED_LEN = 200
MAX_TOKENS = 24
MAX_LOCKED = 200
MAX_LOCKED_LEN = 100
MAX_FORMATS = 8
MAX_FORMAT_NAME = 40
MIN_SIDE, MAX_SIDE = 100, 8000
MAX_ASPECT = 8
MIN_FONT_PCT, MAX_FONT_PCT, DEFAULT_MIN_FONT_PCT = 50, 100, 70
MIN_LINES, MAX_LINES = 1, 20
MAX_NAMING = 120
MAX_OUTPUT_NAME = 80
MAX_CAMPAIGN = 40
DEFAULT_CAMPAIGN = "campaign"
DEFAULT_NAMING = "{campaign}-{locale}-{format}"
DEFAULT_TONE = "neutral"
DEFAULT_STRATEGY = "cover_background"
STRATEGIES: tuple[str, ...] = ("scale_fit", "cover_background")
NAMING_PLACEHOLDERS: tuple[str, ...] = ("campaign", "locale", "format", "index", "width", "height")

_PLACEHOLDER = re.compile(r"\{([^{}]*)\}")
_REPEATED_SEPARATOR = re.compile(r"([-_ ])\1+")
_MIXED_SEPARATORS = re.compile(r"[-_]{2,}")
_SUPPORTED_TEXT = ", ".join(SUPPORTED_LOCALES.values())


@dataclass
class PolicyContext:
    existing_pages: int = 0
    palettes: dict[str, dict] = field(default_factory=dict)  # id -> {"id", "name", "tokens"}
    glossaries: dict[str, dict] = field(default_factory=dict)  # id -> glossary


MAX_ISSUES = 60  # bounds the response for hostile input; has_errors stays exact
MAX_PARSED_STEPS = 20  # steps beyond this are not parsed (too_many_steps is already reported)


class _Issues:
    def __init__(self) -> None:
        self.items: list[dict] = []
        self._errors = False

    def add(
        self,
        severity: str,
        code: str,
        message: str,
        step_id: str | None = None,
        field: str | None = None,
        value: Any = None,
    ) -> None:
        if value is not None and not isinstance(value, str | int | float | bool):
            value = str(value)
        if isinstance(value, str):
            value = value[:200]
        elif isinstance(value, float) and not math.isfinite(value):
            value = str(value)
        if severity == "error":
            self._errors = True
        if len(self.items) >= MAX_ISSUES:
            return
        self.items.append(
            {"severity": severity, "code": code, "message": message, "step_id": step_id, "field": field, "value": value}
        )

    def error(self, code: str, message: str, **kw: Any) -> None:
        self.add("error", code, message, **kw)

    def warning(self, code: str, message: str, **kw: Any) -> None:
        self.add("warning", code, message, **kw)

    @property
    def has_errors(self) -> bool:
        return self._errors


# ---------------------------------------------------------------------------
# Small normalisers
# ---------------------------------------------------------------------------


def normalize_campaign(value: Any) -> str:
    if not isinstance(value, str):
        return DEFAULT_CAMPAIGN
    return slugify(value, MAX_CAMPAIGN) or DEFAULT_CAMPAIGN


def format_slug(fmt: dict | None) -> str:
    return slugify(fmt["name"]) if fmt else ""


def render_name(naming: str, campaign: str, locale: str | None, fmt: dict | None, index: int) -> str:
    values = {
        "campaign": campaign,
        "locale": locale or "",
        "format": format_slug(fmt),
        "width": str(fmt["width"]) if fmt else "",
        "height": str(fmt["height"]) if fmt else "",
        "index": str(index),
    }
    name = _PLACEHOLDER.sub(lambda m: values.get(m.group(1), m.group(0)), naming)
    name = _REPEATED_SEPARATOR.sub(r"\1", name.strip())
    name = _MIXED_SEPARATORS.sub(lambda m: m.group(0)[0], name)
    name = name.strip("-_ ")[:MAX_OUTPUT_NAME].strip("-_ ")
    return name or campaign


def output_key(locale: str | None, fmt: dict | None) -> str:
    return f"{locale or 'orig'}__{fmt['id'] if fmt else 'master'}"


def _string_list(value: Any) -> list:
    return value if isinstance(value, list) else []


# ---------------------------------------------------------------------------
# Step normalisers
# ---------------------------------------------------------------------------


def _localize(params: dict, sid: str, ctx: PolicyContext, plan: bool, issues: _Issues) -> dict:
    raw_locales = params.get("locales")
    if isinstance(raw_locales, str):
        raw_locales = [part for part in re.split(r"[,;\s]+", raw_locales) if part]
    locales: list[str] = []
    rejected: set[str] = set()
    for item in _string_list(raw_locales):
        if not isinstance(item, str):
            issues.error("invalid_locale", "A language could not be read.", step_id=sid, field="locales", value=item)
            continue
        res = resolve_locale(item)
        if res is None:
            continue
        if not res.supported:
            if res.code not in rejected:
                rejected.add(res.code)
                if plan:
                    issues.warning("unsupported_locale", res.reason, step_id=sid, field="locales", value=res.code)
                else:
                    issues.error("unsupported_locale", res.reason, step_id=sid, field="locales", value=res.code)
            continue
        if res.normalized:
            issues.warning(
                "locale_normalized",
                f'Using {res.name} ({res.code}) for "{item.strip()[:40]}".',
                step_id=sid,
                field="locales",
                value=item,
            )
        if res.code not in locales:
            locales.append(res.code)
    if not locales:
        issues.error(
            "missing_locales", f"Choose at least one language ({_SUPPORTED_TEXT}).", step_id=sid, field="locales"
        )
    elif len(locales) > MAX_LOCALES:
        issues.error("too_many_locales", f"Choose up to {MAX_LOCALES} languages.", step_id=sid, field="locales")

    tone = params.get("tone")
    if tone is None or (isinstance(tone, str) and not tone.strip()):
        tone = DEFAULT_TONE
    elif isinstance(tone, str) and tone.strip().lower() in TONES:
        tone = tone.strip().lower()
    else:
        message = f"Choose a tone: {', '.join(TONES)}."
        if plan:
            issues.warning(
                "invalid_tone",
                "The tone was not recognised, so Neutral is used.",
                step_id=sid,
                field="tone",
                value=tone,
            )
            tone = DEFAULT_TONE
        else:
            issues.error("invalid_tone", message, step_id=sid, field="tone", value=tone)
            tone = DEFAULT_TONE

    glossary_id = params.get("glossary_id")
    if not isinstance(glossary_id, str) or not glossary_id.strip():
        if glossary_id not in (None, ""):
            issues.error("unknown_glossary", "That glossary could not be read.", step_id=sid, field="glossary_id")
        glossary_id = None
    else:
        glossary_id = glossary_id.strip()
        if glossary_id not in ctx.glossaries:
            if plan:
                issues.warning(
                    "unknown_glossary",
                    "The suggested glossary was not found, so no glossary is used.",
                    step_id=sid,
                    field="glossary_id",
                    value=glossary_id,
                )
                glossary_id = None
            else:
                issues.error(
                    "unknown_glossary",
                    "That glossary no longer exists. Choose another one or remove it.",
                    step_id=sid,
                    field="glossary_id",
                    value=glossary_id,
                )

    protected: list[str] = []
    seen_protected: set[str] = set()
    for item in _string_list(params.get("protected_strings")):
        if len(protected) > MAX_PROTECTED:
            break  # enough to report the cap; avoids work proportional to hostile input
        if not isinstance(item, str):
            continue
        text = item.strip()
        if not text:
            continue
        if len(text) > MAX_PROTECTED_LEN:
            issues.error(
                "invalid_protected",
                f"Protected words can be up to {MAX_PROTECTED_LEN} characters.",
                step_id=sid,
                field="protected_strings",
                value=text[:40],
            )
            continue
        if text not in seen_protected:
            seen_protected.add(text)
            protected.append(text)
    if len(protected) > MAX_PROTECTED:
        if plan:
            issues.warning(
                "too_many_protected",
                f"Only the first {MAX_PROTECTED} protected words are kept.",
                step_id=sid,
                field="protected_strings",
            )
            protected = protected[:MAX_PROTECTED]
        else:
            issues.error(
                "too_many_protected",
                f"Add up to {MAX_PROTECTED} protected words.",
                step_id=sid,
                field="protected_strings",
            )
    return {"locales": locales, "tone": tone, "glossary_id": glossary_id, "protected_strings": protected}


def normalize_tokens(raw_tokens: Any, issues: _Issues, sid: str | None = None) -> list[dict]:
    tokens: list[dict] = []
    seen: set[str] = set()
    for item in _string_list(raw_tokens):
        if not isinstance(item, dict):
            issues.error("invalid_color", "A colour pair could not be read.", step_id=sid, field="tokens")
            continue
        pair = {}
        for key in ("from", "to"):
            color = normalize_hex(item.get(key))
            if color is None:
                shown = item.get(key)
                issues.error(
                    "invalid_color",
                    f'"{str(shown)[:20]}" is not a valid colour. Use a hex value like #0F1A2E.'
                    if shown not in (None, "")
                    else "Each colour pair needs a hex value like #0F1A2E.",
                    step_id=sid,
                    field="tokens",
                    value=shown,
                )
            pair[key] = color
        if pair["from"] is None or pair["to"] is None:
            continue
        if pair["from"] in seen:
            issues.error(
                "duplicate_color",
                f"{pair['from']} is replaced more than once. Keep one pair per colour.",
                step_id=sid,
                field="tokens",
                value=pair["from"],
            )
            continue
        seen.add(pair["from"])
        tokens.append(pair)
    return tokens


def _theme(params: dict, sid: str, ctx: PolicyContext, plan: bool, issues: _Issues) -> dict:
    locked: list[str] = []
    seen_locked: set[str] = set()
    raw_locked = _string_list(params.get("locked_node_ids"))
    for item in raw_locked:
        if len(locked) > MAX_LOCKED:
            break  # enough to report the cap
        if isinstance(item, str) and item.strip():
            if len(item) > MAX_LOCKED_LEN:
                issues.error(
                    "invalid_locked_nodes", "A locked element id is too long.", step_id=sid, field="locked_node_ids"
                )
                continue
            if item not in seen_locked:
                seen_locked.add(item)
                locked.append(item)
    if len(locked) > MAX_LOCKED:
        issues.error("invalid_locked_nodes", f"Lock up to {MAX_LOCKED} elements.", step_id=sid, field="locked_node_ids")

    palette_id = params.get("palette_id")
    palette_id = palette_id.strip() if isinstance(palette_id, str) and palette_id.strip() else None
    if palette_id is not None:
        palette = ctx.palettes.get(palette_id)
        if palette is not None:
            # Resolve the palette's current tokens so a run snapshot is immutable.
            tokens = normalize_tokens(palette.get("tokens"), _Issues(), sid)
            return {"palette_id": palette_id, "tokens": tokens, "locked_node_ids": locked}
        if plan:
            issues.warning(
                "unknown_palette",
                "The suggested palette was not found. Pick one in the plan.",
                step_id=sid,
                field="palette_id",
                value=palette_id,
            )
            palette_id = None
        else:
            issues.error(
                "unknown_palette",
                "That palette no longer exists. Choose another palette.",
                step_id=sid,
                field="palette_id",
                value=palette_id,
            )
            tokens = normalize_tokens(params.get("tokens"), _Issues(), sid)
            return {"palette_id": palette_id, "tokens": tokens, "locked_node_ids": locked}

    raw_tokens = _string_list(params.get("tokens"))
    tokens = normalize_tokens(raw_tokens, issues, sid)
    if not raw_tokens:
        issues.error("missing_tokens", "Choose a palette or add colour pairs.", step_id=sid, field="tokens")
    elif len(tokens) > MAX_TOKENS:
        issues.error("too_many_tokens", f"A theme can swap up to {MAX_TOKENS} colours.", step_id=sid, field="tokens")
    return {"palette_id": None, "tokens": tokens, "locked_node_ids": locked}


def _custom_format(item: dict, sid: str, issues: _Issues) -> dict | None:
    width, height = as_int(item.get("width")), as_int(item.get("height"))
    raw_name = item.get("name")
    shown = raw_name.strip()[:40] if isinstance(raw_name, str) and raw_name.strip() else None
    if width is None or height is None:
        issues.error(
            "invalid_format",
            "Give each custom format a width and height in whole pixels.",
            step_id=sid,
            field="formats",
            value=shown or item.get("id"),
        )
        return None
    size = f"{width}x{height}"
    if not (MIN_SIDE <= width <= MAX_SIDE and MIN_SIDE <= height <= MAX_SIDE):
        issues.error(
            "invalid_format",
            f"{size} is outside the allowed size. Width and height must be between {MIN_SIDE} and {MAX_SIDE} pixels.",
            step_id=sid,
            field="formats",
            value=size,
        )
        return None
    if max(width, height) > MAX_ASPECT * min(width, height):
        issues.error(
            "invalid_format",
            f"{size} is too narrow or too wide. Keep the aspect ratio within {MAX_ASPECT}:1.",
            step_id=sid,
            field="formats",
            value=size,
        )
        return None
    if isinstance(raw_name, str) and raw_name.strip():
        name = " ".join(raw_name.split())
        if len(name) > MAX_FORMAT_NAME:
            issues.error(
                "invalid_format",
                f"Format names can be up to {MAX_FORMAT_NAME} characters.",
                step_id=sid,
                field="formats",
                value=name[:40],
            )
            return None
    else:
        name = f"Custom {size}"
    return {"id": None, "name": name, "width": width, "height": height}


def _adapt(params: dict, sid: str, ctx: PolicyContext, plan: bool, issues: _Issues) -> dict:
    formats: list[dict] = []
    sizes: set[tuple[int, int]] = set()
    ids: set[str] = set()
    for item in _string_list(params.get("formats")):
        if isinstance(item, str):
            item = {"id": item}
        if not isinstance(item, dict):
            issues.error("invalid_format", "A format could not be read.", step_id=sid, field="formats")
            continue
        fid = item.get("id")
        if isinstance(fid, str) and fid in FORMAT_PRESETS:
            fmt = dict(FORMAT_PRESETS[fid])
        else:
            fmt = _custom_format(item, sid, issues)
            if fmt is None:
                continue
            base = slugify(fmt["name"]) or f"custom-{fmt['width']}x{fmt['height']}"
            fmt_id, n = base, 2
            while fmt_id in ids or fmt_id in FORMAT_PRESETS:
                fmt_id, n = f"{base}-{n}", n + 1
            fmt["id"] = fmt_id
        size = (fmt["width"], fmt["height"])
        if size in sizes:
            issues.warning(
                "duplicate_format",
                f"{fmt['name']} has the same size as another format, so it was left out.",
                step_id=sid,
                field="formats",
                value=fmt["id"],
            )
            continue
        sizes.add(size)
        ids.add(fmt["id"])
        formats.append(fmt)
    if not formats:
        issues.error("missing_formats", "Choose at least one format.", step_id=sid, field="formats")
    elif len(formats) > MAX_FORMATS:
        issues.error("too_many_formats", f"Choose up to {MAX_FORMATS} formats.", step_id=sid, field="formats")

    strategy = params.get("strategy")
    if strategy is None or strategy == "":
        strategy = DEFAULT_STRATEGY
    elif strategy not in STRATEGIES:
        if plan:
            issues.warning(
                "invalid_strategy",
                "The resize style was not recognised, so Cover background is used.",
                step_id=sid,
                field="strategy",
                value=strategy,
            )
        else:
            issues.error(
                "invalid_strategy",
                "Choose a resize style: scale to fit or cover background.",
                step_id=sid,
                field="strategy",
                value=strategy,
            )
        strategy = DEFAULT_STRATEGY
    return {"formats": formats, "strategy": strategy}


def _fit(params: dict, sid: str, ctx: PolicyContext, plan: bool, issues: _Issues) -> dict:
    raw_pct = params.get("min_font_pct")
    pct = DEFAULT_MIN_FONT_PCT if raw_pct is None else as_int(raw_pct)
    if pct is None or not MIN_FONT_PCT <= pct <= MAX_FONT_PCT:
        message = f"Minimum text size must be a whole number from {MIN_FONT_PCT}% to {MAX_FONT_PCT}%."
        if plan:
            pct = DEFAULT_MIN_FONT_PCT if pct is None else min(max(pct, MIN_FONT_PCT), MAX_FONT_PCT)
            issues.warning("invalid_fit", f"{message} Using {pct}%.", step_id=sid, field="min_font_pct", value=raw_pct)
        else:
            issues.error("invalid_fit", message, step_id=sid, field="min_font_pct", value=raw_pct)
            pct = DEFAULT_MIN_FONT_PCT

    raw_lines = params.get("max_lines")
    lines = None if raw_lines is None else as_int(raw_lines)
    if raw_lines is not None and (lines is None or not MIN_LINES <= lines <= MAX_LINES):
        message = f"Maximum lines must be a whole number from {MIN_LINES} to {MAX_LINES}, or empty."
        if plan:
            lines = None if lines is None else min(max(lines, MIN_LINES), MAX_LINES)
            issues.warning("invalid_fit", message, step_id=sid, field="max_lines", value=raw_lines)
        else:
            issues.error("invalid_fit", message, step_id=sid, field="max_lines", value=raw_lines)
            lines = None

    priority: list[str] = []
    for role in _string_list(params.get("priority")):
        role_key = role.strip().lower() if isinstance(role, str) else role
        if role_key not in ROLES:
            issues.warning(
                "invalid_priority",
                f"Unknown text role left out of the priority. Roles: {', '.join(ROLES)}.",
                step_id=sid,
                field="priority",
                value=role,
            )
            continue
        if role_key not in priority:
            priority.append(role_key)
    priority += [role for role in DEFAULT_PRIORITY if role not in priority]
    return {"min_font_pct": pct, "max_lines": lines, "priority": priority}


def _create(params: dict, sid: str, ctx: PolicyContext, plan: bool, issues: _Issues) -> dict:
    naming = params.get("naming")
    if naming is None or (isinstance(naming, str) and not naming.strip()):
        return {"naming": DEFAULT_NAMING}
    problem = None
    if not isinstance(naming, str):
        problem = "The page naming pattern could not be read."
    else:
        naming = naming.strip()
        unknown = [m for m in _PLACEHOLDER.findall(naming) if m not in NAMING_PLACEHOLDERS]
        if len(naming) > MAX_NAMING:
            problem = f"The page naming pattern can be up to {MAX_NAMING} characters."
        elif unknown:
            allowed = ", ".join("{" + p + "}" for p in NAMING_PLACEHOLDERS)
            problem = f"Unknown placeholder {{{unknown[0][:30]}}} in the page naming pattern. Use {allowed}."
    if problem is None:
        return {"naming": naming}
    if plan:
        issues.warning("invalid_naming", f"{problem} The default pattern is used.", step_id=sid, field="naming")
        return {"naming": DEFAULT_NAMING}
    issues.error("invalid_naming", problem, step_id=sid, field="naming", value=naming)
    return {"naming": naming if isinstance(naming, str) else DEFAULT_NAMING}


_NORMALIZERS = {
    "localize_copy": _localize,
    "apply_brand_theme": _theme,
    "adapt_canvas": _adapt,
    "fit_text": _fit,
    "create_outputs": _create,
}


# ---------------------------------------------------------------------------
# Main entry point
# ---------------------------------------------------------------------------


def _parse_steps(raw_steps: list, plan: bool, issues: _Issues) -> list[dict]:
    kept: list[dict] = []
    seen_types: set[str] = set()
    used_ids: set[str] = set()
    pending_ids: list[tuple[int, dict]] = []
    for index, item in enumerate(raw_steps):
        if not isinstance(item, dict):
            issues.error("invalid_step", f"Step {index + 1} could not be read.", field="steps", value=index + 1)
            continue
        stype = item.get("type")
        sid = item.get("id")
        if isinstance(sid, int) and not isinstance(sid, bool):
            sid = str(sid)
        sid = sid.strip() if isinstance(sid, str) and sid.strip() else None
        if stype not in STEP_TYPES:
            shown = str(stype)[:40] if stype not in (None, "") else "(empty)"
            issues.error(
                "unknown_action",
                f'"{shown}" is not an available step. Steps can translate copy, apply a brand theme, adapt the '
                "canvas, fit text and create pages.",
                step_id=sid,
                field="type",
                value=stype,
            )
            continue
        if stype in seen_types:
            issues.error(
                "duplicate_step",
                f"{STEP_LABELS[stype]} appears more than once. Each step can be used once.",
                step_id=sid,
                field="type",
                value=stype,
            )
            continue
        seen_types.add(stype)
        if sid is not None and (len(sid) > MAX_STEP_ID or sid in used_ids):
            if not plan:
                problem = "is too long" if len(sid) > MAX_STEP_ID else "is used twice"
                issues.error(
                    "invalid_step",
                    f"The step id {sid[:MAX_STEP_ID]} {problem}. Step ids must be unique, up to 40 characters.",
                    step_id=sid[:MAX_STEP_ID],
                    field="id",
                    value=sid[:MAX_STEP_ID],
                )
            sid = None
        params = item.get("params")
        if params is None:
            params = {}
        elif not isinstance(params, dict):
            issues.error(
                "invalid_step",
                f"The settings of {STEP_LABELS[stype]} could not be read.",
                step_id=sid,
                field="params",
            )
            params = {}
        step = {"id": sid, "type": stype, "params": params}
        if sid is None:
            pending_ids.append((index, step))
        else:
            used_ids.add(sid)
        kept.append(step)
    for index, step in pending_ids:
        step["id"] = _new_id(used_ids, index + 1)
    return kept


def _new_id(used: set[str], start: int = 1) -> str:
    n = max(start, 1)
    while f"s{n}" in used:
        n += 1
    used.add(f"s{n}")
    return f"s{n}"


def validate_pipeline(raw: Any, ctx: PolicyContext | None = None, mode: Mode = "validate") -> dict:
    """Validate and normalise a pipeline. Never raises for bad input; returns a ValidationResult dict."""
    ctx = ctx or PolicyContext()
    plan = mode == "plan"
    issues = _Issues()
    if not isinstance(raw, dict):
        issues.error("invalid_step", "The pipeline could not be read. Please try again.")
        raw = {}
    campaign = normalize_campaign(raw.get("campaign"))

    raw_steps = raw.get("steps")
    if raw_steps is None:
        raw_steps = []
    if not isinstance(raw_steps, list):
        issues.error("invalid_step", "The pipeline steps could not be read.", field="steps")
        raw_steps = []
    if not raw_steps:
        issues.error("invalid_step", "Add at least one step.", field="steps")
    elif len(raw_steps) > MAX_STEPS:
        issues.error(
            "too_many_steps", f"A pipeline can have up to {MAX_STEPS} steps.", field="steps", value=len(raw_steps)
        )

    steps = _parse_steps(raw_steps[:MAX_PARSED_STEPS], plan, issues)

    # Structure: create_outputs exactly once and last.
    types = [step["type"] for step in steps]
    if "create_outputs" not in types:
        if plan:
            used = {step["id"] for step in steps}
            steps.append({"id": _new_id(used, len(steps) + 1), "type": "create_outputs", "params": {}})
            issues.warning("missing_create", "Added a Create pages step at the end.", field="steps")
        else:
            issues.error("missing_create", "Add a Create pages step at the end.", field="steps")
    elif types[-1] != "create_outputs":
        create_id = steps[types.index("create_outputs")]["id"]
        issues.error("create_not_last", "Create pages must be the last step.", step_id=create_id, field="steps")
    types = [step["type"] for step in steps]

    if not any(t in types for t in TRANSFORM_TYPES):
        issues.error(
            "no_transform",
            "Add at least one step that translates copy, applies a brand theme or adapts the canvas.",
            field="steps",
        )

    # Dependency order.
    position = {t: i for i, t in enumerate(types)}
    if "fit_text" in position:
        fit_id = steps[position["fit_text"]]["id"]
        for dep in DEPENDENCIES["fit_text"]:
            if dep in position and position[dep] > position["fit_text"]:
                why = "the translated text" if dep == "localize_copy" else "the text in each new size"
                issues.error(
                    "bad_order",
                    f"Fit text must come after {STEP_LABELS[dep]}, so it can fit {why}.",
                    step_id=fit_id,
                    field="steps",
                    value=dep,
                )
        if not any(dep in position for dep in DEPENDENCIES["fit_text"]):
            issues.warning(
                "nothing_to_fit",
                "Fit text has nothing to do without Translate copy or Adapt canvas.",
                step_id=fit_id,
                field="steps",
            )

    # Parameters.
    normalized_steps = []
    for step in steps:
        params = _NORMALIZERS[step["type"]](step["params"], step["id"], ctx, plan, issues)
        normalized_steps.append({"id": step["id"], "type": step["type"], "params": params})
    by_type = {step["type"]: step for step in normalized_steps}

    # Outputs.
    locales: list[str | None] = (
        list(by_type["localize_copy"]["params"]["locales"]) if "localize_copy" in by_type else []
    )
    formats: list[dict | None] = list(by_type["adapt_canvas"]["params"]["formats"]) if "adapt_canvas" in by_type else []
    locales = locales or [None]
    formats = formats or [None]
    create = by_type.get("create_outputs")
    naming = create["params"]["naming"] if create else DEFAULT_NAMING

    def build(naming_pattern: str) -> list[dict]:
        result, index = [], 0
        for locale in locales:
            for fmt in formats:
                index += 1
                result.append(
                    {
                        "key": output_key(locale, fmt),
                        "locale": locale,
                        "format": dict(fmt) if fmt else None,
                        "name": render_name(naming_pattern, campaign, locale, fmt, index),
                    }
                )
        return result

    outputs = build(naming)
    duplicates = _duplicate_names(outputs)
    if duplicates:
        if plan and create and "{index}" not in naming and len(naming) + 8 <= MAX_NAMING:
            create["params"]["naming"] = naming = naming + "-{index}"
            outputs = build(naming)
            issues.warning(
                "duplicate_names",
                "Some pages would share a name, so a number was added to each page name.",
                step_id=create["id"],
                field="naming",
            )
        else:
            issues.error(
                "duplicate_names",
                f'Two pages would both be named "{duplicates[0][:80]}". Add {{locale}}, {{format}} or {{index}} '
                "to the page naming pattern.",
                step_id=create["id"] if create else None,
                field="naming",
                value=duplicates[0],
            )

    existing = max(0, int(ctx.existing_pages or 0))
    max_outputs = max(0, MAX_PAGES - existing)
    output_count = len(outputs)
    if mode != "save" and output_count > max_outputs:
        pages = "page" if output_count == 1 else "pages"
        issues.error(
            "page_cap",
            f"This plan makes {output_count} {pages} but the document has room for {max_outputs} more "
            f"(an Adobe Express document holds up to {MAX_PAGES} pages). Remove a language or a format.",
            field="steps",
            value=output_count,
        )

    return {
        "ok": not issues.has_errors,
        "pipeline": {"campaign": campaign, "steps": normalized_steps},
        "issues": issues.items,
        "outputs": outputs,
        "output_count": output_count,
        "max_outputs": max_outputs,
    }


def _duplicate_names(outputs: list[dict]) -> list[str]:
    seen: set[str] = set()
    duplicates: list[str] = []
    for output in outputs:
        if output["name"] in seen and output["name"] not in duplicates:
            duplicates.append(output["name"])
        seen.add(output["name"])
    return duplicates


def first_error(result: dict) -> str | None:
    return next((issue["message"] for issue in result["issues"] if issue["severity"] == "error"), None)


def structural_errors(result: dict) -> list[dict]:
    return [i for i in result["issues"] if i["severity"] == "error" and i["code"] in STRUCTURAL_CODES]


def summarize(pipeline: dict, palettes: dict[str, dict] | None = None) -> dict:
    """Short summary of a normalised pipeline for list views."""
    palettes = palettes or {}
    by_type = {step["type"]: step for step in pipeline.get("steps", [])}
    locales = by_type["localize_copy"]["params"]["locales"] if "localize_copy" in by_type else []
    formats = by_type["adapt_canvas"]["params"]["formats"] if "adapt_canvas" in by_type else []
    palette = None
    if "apply_brand_theme" in by_type:
        pid = by_type["apply_brand_theme"]["params"].get("palette_id")
        palette = palettes.get(pid, {}).get("name") if pid else None
    return {
        "locales": list(locales),
        "formats": [fmt["name"] for fmt in formats],
        "palette": palette,
        "output_count": max(len(locales), 1) * max(len(formats), 1),
        "steps": [step["type"] for step in pipeline.get("steps", [])],
    }
