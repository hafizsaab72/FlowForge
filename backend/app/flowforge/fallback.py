"""Deterministic, rule-based planner.

Used when the AI service is unavailable or returns an invalid plan twice, and as the mock responder for
the "pipelines.plan" task. Returns a pipeline in the planner (LLM output) shape:

    {"campaign": str, "steps": [{"id", "type", "params": {...every key...}}], "notes": [str]}

The policy validates the result like any other draft, so unsupported languages are kept here on purpose
and rejected there with a friendly reason.
"""

from __future__ import annotations

import re
from typing import Any

from app.flowforge.catalog import DEFAULT_PRIORITY, FORMAT_PRESETS, TONES
from app.flowforge.policy import CANONICAL_ORDER, DEFAULT_MIN_FONT_PCT, DEFAULT_NAMING, DEFAULT_STRATEGY

NO_PALETTE_NOTE = "No saved palette matched. Pick one in the plan."

# --------------------------------------------------------------------------- languages

_LANGUAGE_TERMS: dict[str, tuple[str, ...]] = {
    "es": ("spanish", "español", "espanol", "castellano"),
    "fr": ("french", "français", "francais"),
    "de": ("german", "deutsch"),
    "it": ("italian", "italiano"),
    "pt": ("portuguese", "português", "portugues", "brazilian"),
    "nl": ("dutch", "nederlands", "flemish"),
    "ja": ("japanese",),
    "zh": ("chinese", "mandarin", "cantonese"),
    "ko": ("korean",),
    "ar": ("arabic",),
    "he": ("hebrew",),
    "hi": ("hindi",),
    "ru": ("russian",),
    "el": ("greek",),
    "th": ("thai",),
    "sv": ("swedish",),
    "tr": ("turkish",),
    "uk": ("ukrainian",),
    "bn": ("bengali",),
    "fa": ("persian", "farsi"),
}
# Case-sensitive terms (avoid matching the verb "polish").
_CASED_TERMS: dict[str, tuple[str, ...]] = {"pl": ("Polish", "POLISH")}
# Codes accepted as whole words: lowercase only where unambiguous in English prompts.
_LOWER_CODES = ("es", "fr", "nl")
_UPPER_CODES = ("ES", "FR", "DE", "IT", "PT", "NL")
# Region variants such as es-MX or pt_BR.
_REGION_CODE = re.compile(r"(?<![\w-])([a-z]{2})[-_][A-Z]{2}(?![\w-])")

_NO_TRANSLATION_STRONG = re.compile(
    r"\b(no\s+translations?|without\s+(?:any\s+)?translations?|same\s+language|keep\s+(?:it\s+)?in\s+english)\b",
    re.IGNORECASE,
)
# "don't translate" only means "no translation" when nothing follows it in the sentence.
_NO_TRANSLATION_WEAK = re.compile(
    r"\b(?:don[’']?t|do\s+not|never)\s+translate(?:\s+(?:it|this|anything|the\s+(?:copy|text)))?\s*(?:[.!,;]|$)",
    re.IGNORECASE,
)

# --------------------------------------------------------------------------- formats

_FORMAT_TERMS: list[tuple[str, str]] = [
    ("instagram stories", "instagram_story"),
    ("instagram story", "instagram_story"),
    ("instagram reels", "instagram_story"),
    ("instagram reel", "instagram_story"),
    ("instagram portrait", "instagram_portrait"),
    ("instagram square", "instagram_square"),
    ("instagram post", "instagram_square"),
    ("instagram feed", "instagram_square"),
    ("feed post", "instagram_square"),
    ("stories", "instagram_story"),
    ("story", "instagram_story"),
    ("reels", "instagram_story"),
    ("reel", "instagram_story"),
    ("linkedin", "linkedin_post"),
    ("square", "instagram_square"),
    ("portrait", "instagram_portrait"),
    ("facebook", "facebook_post"),
    ("twitter", "x_post"),
    ("tweet", "x_post"),
    ("x post", "x_post"),
    ("youtube", "youtube_thumbnail"),
    ("thumbnail", "youtube_thumbnail"),
    ("pinterest", "pinterest_pin"),
    ("instagram", "instagram_square"),
]
_FORMAT_RE = re.compile(
    r"(?<!\w)("
    + "|".join(re.escape(term).replace(r"\ ", r"[\s-]+") for term, _ in sorted(_FORMAT_TERMS, key=lambda t: -len(t[0])))
    + r")(?!\w)",
    re.IGNORECASE,
)
_FORMAT_LOOKUP = {term: fid for term, fid in _FORMAT_TERMS}
_SIZE_RE = re.compile(r"(?<!\d)(\d{2,5})\s*[x×X]\s*(\d{2,5})(?!\d)")
_SAME_SIZE = re.compile(r"\b(same\s+(?:size|dimensions|format)|keep\s+the\s+(?:size|format))\b", re.IGNORECASE)

# --------------------------------------------------------------------------- theme, tone, fit

_THEME_WORD = re.compile(
    r"\b(dark|light|night|inverted)\b(?:[\s-]+[a-z]+){0,2}?[\s-]+(?:palette|theme|version|mode|colou?rs?)\b",
    re.IGNORECASE,
)
_THEME_ANY = re.compile(r"\b(palette|theme|brand\s+colou?rs?|colou?r\s+scheme)\b", re.IGNORECASE)

_TONE_TERMS = {
    "formal": "formal",
    "professional": "formal",
    "friendly": "friendly",
    "casual": "friendly",
    "warm": "friendly",
    "playful": "playful",
    "fun": "playful",
}
_TONE_RE = re.compile(r"\b(" + "|".join(_TONE_TERMS) + r")\b", re.IGNORECASE)

_MIN_PCT_RE = re.compile(
    r"(?:at\s+least|min(?:imum)?\.?|no\s+(?:less|smaller)\s+than|not\s+below)\s*(\d{1,3})\s*%"
    r"|(\d{1,3})\s*%\s*of\s+(?:its|the|their)\s+original\s+size",
    re.IGNORECASE,
)
_NUMBER_WORDS = {"one": 1, "two": 2, "three": 3, "four": 4, "five": 5, "six": 6, "seven": 7, "eight": 8}
_MAX_LINES_RE = re.compile(r"\b(\d{1,2}|" + "|".join(_NUMBER_WORDS) + r")\s+lines?\b", re.IGNORECASE)

# --------------------------------------------------------------------------- protected strings, campaign

_PROTECT_TRIGGER = re.compile(
    r"\b(?:keep|protect|preserve|(?:don[’']?t|do\s+not|never)\s+translate)\b",
    re.IGNORECASE,
)
_QUOTED = re.compile(r'"([^"\n]{1,200})"|“([^”\n]{1,200})”|‘([^’\n]{1,200})’|(?<!\w)\'([^\'\n]{1,200}?)\'(?!\w)')
_CAMPAIGN_QUOTED = re.compile(
    r"campaign\s+(?:called\s+|named\s+)?[\"“]([^\"”\n]{1,60})[\"”]|[\"“]([^\"”\n]{1,60})[\"”]\s+campaign",
    re.IGNORECASE,
)
_CAMPAIGN_AFTER = re.compile(r"\bcampaign\s+(?:called\s+|named\s+)?([A-Za-z0-9][\w-]{0,39})", re.IGNORECASE)
_CAMPAIGN_BEFORE = re.compile(r"\b([A-Za-z0-9][\w-]{0,39})\s+campaign\b", re.IGNORECASE)
_CAMPAIGN_STOP = {
    "a",
    "an",
    "the",
    "this",
    "that",
    "our",
    "my",
    "your",
    "new",
    "for",
    "to",
    "in",
    "on",
    "of",
    "and",
    "with",
    "is",
    "as",
    "by",
    "from",
    "same",
    "whole",
    "entire",
    "its",
    "it",
    "which",
    "each",
    "every",
}


def _phrase_re(term: str, flags: int = re.IGNORECASE) -> re.Pattern[str]:
    escaped = re.escape(term).replace(r"\ ", r"\s+")
    return re.compile(r"(?<!\w)" + escaped + r"(?!\w)", flags)


# --------------------------------------------------------------------------- detectors


def detect_locales(prompt: str) -> list[str]:
    found: list[tuple[int, str]] = []
    for code, terms in _LANGUAGE_TERMS.items():
        for term in terms:
            for match in _phrase_re(term).finditer(prompt):
                found.append((match.start(), code))
    for code, terms in _CASED_TERMS.items():
        for term in terms:
            for match in _phrase_re(term, 0).finditer(prompt):
                found.append((match.start(), code))
    for code in _LOWER_CODES:
        for match in re.finditer(r"(?<![\w-])" + code + r"(?![\w-])", prompt):
            found.append((match.start(), code))
    for code in _UPPER_CODES:
        for match in re.finditer(r"(?<![\w-])" + code + r"(?![\w-])", prompt):
            found.append((match.start(), code.lower()))
    for match in _REGION_CODE.finditer(prompt):
        if match.group(1) in _LANGUAGE_TERMS:
            found.append((match.start(), match.group(1)))
    locales: list[str] = []
    for _, code in sorted(found):
        if code not in locales:
            locales.append(code)
    return locales


def wants_no_translation(prompt: str) -> bool:
    return bool(_NO_TRANSLATION_STRONG.search(prompt) or _NO_TRANSLATION_WEAK.search(prompt))


def detect_formats(prompt: str) -> list[dict]:
    if _SAME_SIZE.search(prompt):
        return []
    found: list[tuple[int, dict]] = []
    for match in _FORMAT_RE.finditer(prompt):
        term = re.sub(r"[\s-]+", " ", match.group(1).lower())
        fid = _FORMAT_LOOKUP.get(term)
        if fid:
            found.append((match.start(), dict(FORMAT_PRESETS[fid])))
    for match in _SIZE_RE.finditer(prompt):
        width, height = int(match.group(1)), int(match.group(2))
        found.append(
            (match.start(), {"id": None, "name": f"Custom {width}x{height}", "width": width, "height": height})
        )
    formats: list[dict] = []
    seen: set[str] = set()
    for _, fmt in sorted(found, key=lambda item: item[0]):
        key = fmt["id"] or fmt["name"]
        if key not in seen:
            seen.add(key)
            formats.append(fmt)
    return formats


def _match_named(prompt: str, items: list[dict]) -> dict | None:
    """Item whose name appears in the prompt as a whole word/phrase; the longest name wins."""
    best = None
    for item in items:
        name = str(item.get("name") or "").strip()
        if name and _phrase_re(name).search(prompt) and (best is None or len(name) > len(best["name"].strip())):
            best = item
    return best


def detect_palette(prompt: str, palettes: list[dict]) -> tuple[bool, str | None]:
    """(theme requested, palette id or None)."""
    named = _match_named(prompt, palettes)
    if named:
        return True, named["id"]
    word_match = _THEME_WORD.search(prompt)
    if word_match:
        word = word_match.group(1).lower()
        for palette in palettes:
            if word in str(palette.get("name") or "").lower():
                return True, palette["id"]
        return True, None
    return bool(_THEME_ANY.search(prompt)), None


def detect_tone(prompt: str) -> str:
    match = _TONE_RE.search(prompt)
    return _TONE_TERMS[match.group(1).lower()] if match else "neutral"


def detect_min_pct(prompt: str) -> int:
    match = _MIN_PCT_RE.search(prompt)
    if not match:
        return DEFAULT_MIN_FONT_PCT
    value = int(match.group(1) or match.group(2))
    return min(max(value, 50), 100)


def detect_max_lines(prompt: str) -> int | None:
    match = _MAX_LINES_RE.search(prompt)
    if not match:
        return None
    raw = match.group(1).lower()
    value = _NUMBER_WORDS.get(raw) or int(raw)
    return min(max(value, 1), 20)


def _sentence_after(text: str, start: int) -> str:
    """Text from `start` to the end of the sentence, ignoring terminators inside double quotes."""
    in_quote = None
    closing = {'"': '"', "“": "”"}
    for i in range(start, len(text)):
        ch = text[i]
        if in_quote:
            if ch == in_quote:
                in_quote = None
            continue
        if ch in closing:
            in_quote = closing[ch]
        elif ch in ".!?\n":
            return text[start:i]
    return text[start:]


def detect_protected(prompt: str) -> list[str]:
    found: list[str] = []
    for trigger in _PROTECT_TRIGGER.finditer(prompt):
        segment = _sentence_after(prompt, trigger.end())
        for match in _QUOTED.finditer(segment):
            text = next(group for group in match.groups() if group is not None).strip()
            if text and text not in found:
                found.append(text)
    return found[:50]


def detect_campaign(prompt: str) -> str:
    match = _CAMPAIGN_QUOTED.search(prompt)
    if match:
        return (match.group(1) or match.group(2)).strip()
    for pattern in (_CAMPAIGN_AFTER, _CAMPAIGN_BEFORE):
        for match in pattern.finditer(prompt):
            word = match.group(1)
            if word.lower() not in _CAMPAIGN_STOP:
                return word
    return "campaign"


# --------------------------------------------------------------------------- step builders


def localize_params(locales: list[str], tone: str = "neutral") -> dict:
    return {"locales": list(locales), "tone": tone, "glossary_id": None, "protected_strings": []}


def theme_params(palette_id: str | None) -> dict:
    return {"palette_id": palette_id, "tokens": [], "locked_node_ids": []}


def adapt_params(formats: list[dict]) -> dict:
    return {"formats": [dict(fmt) for fmt in formats], "strategy": DEFAULT_STRATEGY}


def fit_params(min_pct: int = DEFAULT_MIN_FONT_PCT, max_lines: int | None = None) -> dict:
    return {"min_font_pct": min_pct, "max_lines": max_lines, "priority": list(DEFAULT_PRIORITY)}


def create_params() -> dict:
    return {"naming": DEFAULT_NAMING}


_DEFAULT_PARAMS = {
    "localize_copy": lambda: localize_params([]),
    "apply_brand_theme": lambda: theme_params(None),
    "adapt_canvas": lambda: adapt_params([]),
    "fit_text": fit_params,
    "create_outputs": create_params,
}


def _renumber(steps: list[dict]) -> list[dict]:
    return [{**step, "id": f"s{i}"} for i, step in enumerate(steps, start=1)]


def _ensure_step(plan: dict, stype: str) -> dict:
    """Return the step of `stype`, inserting it at its canonical position when absent."""
    steps = plan["steps"]
    for step in steps:
        if step.get("type") == stype:
            if not isinstance(step.get("params"), dict):
                step["params"] = _DEFAULT_PARAMS[stype]()
            return step
    rank = CANONICAL_ORDER.index(stype)
    position = len(steps)
    for i, step in enumerate(steps):
        if step.get("type") in CANONICAL_ORDER and CANONICAL_ORDER.index(step["type"]) > rank:
            position = i
            break
    used = {step.get("id") for step in steps}
    n = 1
    while f"s{n}" in used:
        n += 1
    new_step = {"id": f"s{n}", "type": stype, "params": _DEFAULT_PARAMS[stype]()}
    steps.insert(position, new_step)
    return new_step


def apply_fields(plan: dict, fields: dict | None) -> dict:
    """Apply structured panel fields on top of a draft plan (planner shape or normalised shape)."""
    if not fields:
        return plan
    plan = {**plan, "steps": [dict(step) for step in plan.get("steps") or [] if isinstance(step, dict)]}
    for step in plan["steps"]:
        if isinstance(step.get("params"), dict):
            step["params"] = dict(step["params"])
    locales = fields.get("locales")
    if isinstance(locales, list) and locales:
        _ensure_step(plan, "localize_copy")["params"]["locales"] = [str(code) for code in locales]
    formats = fields.get("formats")
    if isinstance(formats, list) and formats:
        chosen = [dict(FORMAT_PRESETS[fid]) for fid in formats if isinstance(fid, str) and fid in FORMAT_PRESETS]
        if chosen:
            _ensure_step(plan, "adapt_canvas")["params"]["formats"] = chosen
    palette_id = fields.get("palette_id")
    if isinstance(palette_id, str) and palette_id:
        step = _ensure_step(plan, "apply_brand_theme")
        step["params"]["palette_id"] = palette_id
        step["params"]["tokens"] = []
    tone = fields.get("tone")
    if isinstance(tone, str) and tone in TONES:
        for step in plan["steps"]:
            if step.get("type") == "localize_copy":
                step["params"]["tone"] = tone
    types = {step.get("type") for step in plan["steps"]}
    if types & {"localize_copy", "adapt_canvas"}:
        _ensure_step(plan, "fit_text")
    _ensure_step(plan, "create_outputs")
    return plan


# --------------------------------------------------------------------------- entry point


def _latest(glossaries: list[dict]) -> dict | None:
    if not glossaries:
        return None
    if all(g.get("updated_at") for g in glossaries):
        return max(glossaries, key=lambda g: g["updated_at"])
    return glossaries[0]


def parse_prompt(
    prompt: str,
    fields: dict | None = None,
    palettes: list[dict] | None = None,
    glossaries: list[dict] | None = None,
) -> dict[str, Any]:
    palettes = palettes or []
    glossaries = glossaries or []
    notes: list[str] = []
    steps: list[dict] = []

    locales = [] if wants_no_translation(prompt) else detect_locales(prompt)
    if locales:
        params = localize_params(locales, detect_tone(prompt))
        params["protected_strings"] = detect_protected(prompt)
        glossary = _match_named(prompt, glossaries)
        if glossary is None and glossaries:
            glossary = _latest(glossaries)
            notes.append(f"Using glossary {str(glossary.get('name'))[:60]}.")
        params["glossary_id"] = glossary["id"] if glossary else None
        steps.append({"type": "localize_copy", "params": params})

    theme_requested, palette_id = detect_palette(prompt, palettes)
    if theme_requested:
        steps.append({"type": "apply_brand_theme", "params": theme_params(palette_id)})
        if palette_id is None and not (fields or {}).get("palette_id"):
            notes.append(NO_PALETTE_NOTE)

    formats = detect_formats(prompt)
    if formats:
        steps.append({"type": "adapt_canvas", "params": adapt_params(formats)})

    if locales or formats:
        steps.append({"type": "fit_text", "params": fit_params(detect_min_pct(prompt), detect_max_lines(prompt))})
    steps.append({"type": "create_outputs", "params": create_params()})

    plan = {"campaign": detect_campaign(prompt), "steps": _renumber(steps), "notes": notes}
    plan = apply_fields(plan, fields)
    plan["steps"] = _renumber(plan["steps"])
    return plan
