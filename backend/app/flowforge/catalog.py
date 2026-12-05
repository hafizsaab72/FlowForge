"""Static catalog: supported languages, format presets, tones, text roles, and small helpers."""

from __future__ import annotations

import re
import unicodedata
from dataclasses import dataclass

# An Adobe Express document holds at most 99 pages.
MAX_PAGES = 99

SUPPORTED_LOCALES: dict[str, str] = {
    "es": "Spanish",
    "fr": "French",
    "de": "German",
    "it": "Italian",
    "pt": "Portuguese",
    "nl": "Dutch",
}

# Known languages written in a non-Latin script (template fonts often lack the glyphs).
NON_LATIN_LOCALES: dict[str, str] = {
    "ja": "Japanese",
    "zh": "Chinese",
    "ko": "Korean",
    "ar": "Arabic",
    "he": "Hebrew",
    "hi": "Hindi",
    "ru": "Russian",
    "el": "Greek",
    "th": "Thai",
    "uk": "Ukrainian",
    "bn": "Bengali",
    "fa": "Persian",
}

# Other known languages that are not available in this release.
OTHER_LOCALES: dict[str, str] = {
    "pl": "Polish",
    "sv": "Swedish",
    "tr": "Turkish",
    "da": "Danish",
    "fi": "Finnish",
    "no": "Norwegian",
    "nb": "Norwegian",
    "cs": "Czech",
    "sk": "Slovak",
    "ro": "Romanian",
    "hu": "Hungarian",
    "hr": "Croatian",
    "sl": "Slovenian",
    "bg": "Bulgarian",
    "sr": "Serbian",
    "et": "Estonian",
    "lv": "Latvian",
    "lt": "Lithuanian",
    "ga": "Irish",
    "ca": "Catalan",
    "eu": "Basque",
    "gl": "Galician",
    "id": "Indonesian",
    "ms": "Malay",
    "vi": "Vietnamese",
    "tl": "Filipino",
    "sw": "Swahili",
    "af": "Afrikaans",
    "en": "English",
}

SUPPORTED_LIST_TEXT = ", ".join(SUPPORTED_LOCALES.values())

# Language names (English and native) accepted in place of a code.
_LANGUAGE_NAMES: dict[str, str] = {
    **{name.lower(): code for code, name in {**OTHER_LOCALES, **NON_LATIN_LOCALES, **SUPPORTED_LOCALES}.items()},
    "español": "es",
    "espanol": "es",
    "castellano": "es",
    "français": "fr",
    "francais": "fr",
    "deutsch": "de",
    "italiano": "it",
    "português": "pt",
    "portugues": "pt",
    "brazilian": "pt",
    "brazilian portuguese": "pt",
    "nederlands": "nl",
    "flemish": "nl",
    "mandarin": "zh",
    "farsi": "fa",
}

FORMAT_PRESETS: dict[str, dict] = {
    "instagram_square": {"id": "instagram_square", "name": "Instagram post", "width": 1080, "height": 1080},
    "instagram_portrait": {"id": "instagram_portrait", "name": "Instagram portrait", "width": 1080, "height": 1350},
    "instagram_story": {"id": "instagram_story", "name": "Instagram Story", "width": 1080, "height": 1920},
    "linkedin_post": {"id": "linkedin_post", "name": "LinkedIn post", "width": 1200, "height": 627},
    "facebook_post": {"id": "facebook_post", "name": "Facebook post", "width": 1200, "height": 630},
    "x_post": {"id": "x_post", "name": "X post", "width": 1600, "height": 900},
    "youtube_thumbnail": {"id": "youtube_thumbnail", "name": "YouTube thumbnail", "width": 1280, "height": 720},
    "pinterest_pin": {"id": "pinterest_pin", "name": "Pinterest pin", "width": 1000, "height": 1500},
}

TONES: tuple[str, ...] = ("neutral", "formal", "friendly", "playful")
ROLES: tuple[str, ...] = ("headline", "body", "cta", "legal", "other")
# Default fit priority (most important first).
DEFAULT_PRIORITY: tuple[str, ...] = ("headline", "cta", "body", "legal", "other")

STEP_LABELS: dict[str, str] = {
    "localize_copy": "Translate copy",
    "apply_brand_theme": "Apply brand theme",
    "adapt_canvas": "Adapt canvas",
    "fit_text": "Fit text",
    "create_outputs": "Create pages",
}


def catalog() -> dict:
    """Payload for GET /v1/pipelines/catalog."""
    return {
        "locales": [{"code": code, "name": name} for code, name in SUPPORTED_LOCALES.items()],
        "formats": [dict(preset) for preset in FORMAT_PRESETS.values()],
        "tones": list(TONES),
        "roles": list(ROLES),
        "max_pages": MAX_PAGES,
    }


# ---------------------------------------------------------------------------
# Locales
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class LocaleResolution:
    code: str  # base code, lowercase (or the cleaned input when unrecognised)
    name: str
    supported: bool
    normalized: bool  # the input was changed to reach `code` (region variant, case, name)
    reason: str | None  # friendly rejection reason when not supported


def language_name(code: str) -> str | None:
    return SUPPORTED_LOCALES.get(code) or NON_LATIN_LOCALES.get(code) or OTHER_LOCALES.get(code)


def unsupported_reason(code: str, raw: str | None = None) -> str:
    if code in NON_LATIN_LOCALES:
        return (
            f"{NON_LATIN_LOCALES[code]} uses a non-Latin script. This release supports Latin-script languages "
            "only, because many template fonts lack the glyphs."
        )
    if code in OTHER_LOCALES:
        return f"{OTHER_LOCALES[code]} is not available in this release. Supported: {SUPPORTED_LIST_TEXT}."
    shown = (raw or code).strip()[:40]
    return f'"{shown}" is not a language this release recognises. Supported: {SUPPORTED_LIST_TEXT}.'


def resolve_locale(raw: str) -> LocaleResolution | None:
    """Normalise a locale code or language name. Returns None for empty input."""
    cleaned = raw.strip()
    if not cleaned:
        return None
    key = cleaned.lower().replace("_", "-")
    code = _LANGUAGE_NAMES.get(key) or key.split("-")[0]
    normalized = code != cleaned
    if code in SUPPORTED_LOCALES:
        return LocaleResolution(code, SUPPORTED_LOCALES[code], True, normalized, None)
    name = language_name(code) or cleaned[:40]
    if not re.fullmatch(r"[a-z]{2,3}", code):
        code = cleaned[:40]
    return LocaleResolution(code, name, False, normalized, unsupported_reason(code, cleaned))


# ---------------------------------------------------------------------------
# Small helpers
# ---------------------------------------------------------------------------

_HEX = re.compile(r"[0-9a-fA-F]+")


def normalize_hex(value: object) -> str | None:
    """#RGB, #RRGGBB or #RRGGBBAA (any case, '#' optional) -> '#RRGGBB'. None when invalid."""
    if not isinstance(value, str):
        return None
    text = value.strip().lstrip("#")
    if not _HEX.fullmatch(text or "-"):
        return None
    if len(text) == 3:
        text = "".join(ch * 2 for ch in text)
    elif len(text) == 8:
        text = text[:6]
    elif len(text) != 6:
        return None
    return "#" + text.upper()


def slugify(text: str, max_len: int | None = None) -> str:
    """Lowercase ASCII slug with dashes: 'Instagram Story' -> 'instagram-story'."""
    ascii_text = unicodedata.normalize("NFKD", text).encode("ascii", "ignore").decode("ascii").lower()
    slug = re.sub(r"[^a-z0-9]+", "-", ascii_text).strip("-")
    if max_len is not None:
        slug = slug[:max_len].strip("-")
    return slug


def as_int(value: object) -> int | None:
    """Integer value of an int (or integral float). Booleans and strings are rejected."""
    if isinstance(value, bool):
        return None
    if isinstance(value, int):
        return value
    if isinstance(value, float) and value.is_integer():
        return int(value)
    return None
