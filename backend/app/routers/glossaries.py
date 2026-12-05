"""Saved glossaries: forced translations per language and words that are never translated."""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends, Response
from pydantic import BaseModel, Field

from app.flowforge import storage
from app.quota import current_user
from app.ratelimit import rate_guard

router = APIRouter(prefix="/v1/glossaries", tags=["glossaries"])


class GlossaryIn(BaseModel):
    name: str = Field(max_length=200)
    terms: list[dict[str, Any]] = Field(default_factory=list, max_length=1000)
    do_not_translate: list[str] = Field(default_factory=list, max_length=1000)


class GlossaryUpdate(BaseModel):
    name: str | None = Field(default=None, max_length=200)
    terms: list[dict[str, Any]] | None = Field(default=None, max_length=1000)
    do_not_translate: list[str] | None = Field(default=None, max_length=1000)


@router.get("")
def list_glossaries(user_id: str = Depends(current_user)) -> dict:
    return {"items": storage.list_glossaries(user_id)}


@router.post("", status_code=201)
def create_glossary(body: GlossaryIn, user_id: str = Depends(rate_guard)) -> dict:
    return storage.save_glossary(user_id, body.name, body.terms, body.do_not_translate)


@router.get("/{glossary_id}")
def get_glossary(glossary_id: str, user_id: str = Depends(current_user)) -> dict:
    return storage.get_glossary(user_id, glossary_id)


@router.put("/{glossary_id}")
def update_glossary(glossary_id: str, body: GlossaryUpdate, user_id: str = Depends(rate_guard)) -> dict:
    return storage.save_glossary(user_id, body.name, body.terms, body.do_not_translate, glossary_id)


@router.delete("/{glossary_id}", status_code=204)
def delete_glossary(glossary_id: str, user_id: str = Depends(rate_guard)) -> Response:
    storage.delete_glossary(user_id, glossary_id)
    return Response(status_code=204)
