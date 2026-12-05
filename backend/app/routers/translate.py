"""Translate and shorten copy, with protected strings and glossary terms enforced by masking."""

from __future__ import annotations

from fastapi import APIRouter, Depends
from pydantic import BaseModel, Field

from app.errors import AppError
from app.flowforge import storage
from app.flowforge.catalog import ROLES, TONES, resolve_locale
from app.flowforge.translation import shorten_text, translate_items
from app.quota import quota_guard
from app.safety import check_input, check_output

router = APIRouter(prefix="/v1/translate", tags=["translate"])

MAX_ITEMS = 60
MAX_ITEM_CHARS = 2000
MAX_TOTAL_CHARS = 12000


class Item(BaseModel):
    id: str = Field(min_length=1, max_length=200)
    text: str = Field(max_length=MAX_ITEM_CHARS)
    role: str | None = Field(default=None, max_length=20)


class TranslateRequest(BaseModel):
    locale: str = Field(min_length=1, max_length=40)
    tone: str | None = Field(default="neutral", max_length=20)
    glossary_id: str | None = Field(default=None, max_length=40)
    protected_strings: list[str] = Field(default_factory=list, max_length=50)
    items: list[Item] = Field(min_length=1, max_length=MAX_ITEMS)


class ShortenRequest(BaseModel):
    locale: str = Field(min_length=1, max_length=40)
    text: str = Field(min_length=1, max_length=MAX_ITEM_CHARS)
    source_text: str | None = Field(default=None, max_length=MAX_ITEM_CHARS)
    max_chars: int = Field(ge=5, le=2000)
    role: str | None = Field(default=None, max_length=20)
    protected_strings: list[str] = Field(default_factory=list, max_length=50)
    glossary_id: str | None = Field(default=None, max_length=40)


def _locale(raw: str) -> str:
    res = resolve_locale(raw)
    if res is None or not res.supported:
        reason = res.reason if res else "Choose a language first."
        raise AppError(400, "unsupported_locale", reason)
    return res.code


def _tone(raw: str | None) -> str:
    tone = (raw or "neutral").strip().lower()
    if tone not in TONES:
        raise AppError(422, "invalid_tone", f"Choose a tone: {', '.join(TONES)}.")
    return tone


def _role(raw: str | None) -> str:
    role = (raw or "other").strip().lower()
    return role if role in ROLES else "other"


def _protected(values: list[str]) -> list[str]:
    out: list[str] = []
    for value in values:
        text = value.strip()
        if len(text) > 200:
            raise AppError(422, "invalid_protected", "Protected words can be up to 200 characters.")
        if text and text not in out:
            out.append(text)
    return out


def _glossary(user_id: str, glossary_id: str | None) -> dict | None:
    if not glossary_id:
        return None
    try:
        return storage.get_glossary(user_id, glossary_id)
    except AppError as exc:
        raise AppError(422, "unknown_glossary", "That glossary no longer exists. Choose another one.") from exc


@router.post("")
def translate(body: TranslateRequest, user_id: str = Depends(quota_guard)) -> dict:
    locale = _locale(body.locale)
    tone = _tone(body.tone)
    total = sum(len(item.text) for item in body.items)
    if total > MAX_TOTAL_CHARS:
        raise AppError(
            422, "too_much_text", "There is too much text to translate at once. Please select fewer text frames."
        )
    protected = _protected(body.protected_strings)
    check_input(*(item.text for item in body.items), *protected)
    glossary = _glossary(user_id, body.glossary_id)
    items = [{"id": item.id, "text": item.text, "role": _role(item.role)} for item in body.items]
    results = translate_items(locale, tone, items, protected, glossary)
    check_output(*(result["text"] for result in results))
    return {"locale": locale, "items": results}


@router.post("/shorten")
def shorten(body: ShortenRequest, user_id: str = Depends(quota_guard)) -> dict:
    locale = _locale(body.locale)
    protected = _protected(body.protected_strings)
    check_input(body.text, body.source_text, *protected)
    glossary = _glossary(user_id, body.glossary_id)
    result = shorten_text(locale, body.text, body.source_text, body.max_chars, _role(body.role), protected, glossary)
    check_output(result["text"])
    return result
