"""Saved colour palettes (colour swap pairs) used by the Apply brand theme step."""

from __future__ import annotations

from typing import Any

from fastapi import APIRouter, Depends, Response
from pydantic import BaseModel, Field

from app.flowforge import storage
from app.quota import current_user
from app.ratelimit import rate_guard

router = APIRouter(prefix="/v1/palettes", tags=["palettes"])


class PaletteIn(BaseModel):
    name: str = Field(max_length=200)
    tokens: list[dict[str, Any]] = Field(max_length=100)


class PaletteUpdate(BaseModel):
    name: str | None = Field(default=None, max_length=200)
    tokens: list[dict[str, Any]] | None = Field(default=None, max_length=100)


@router.get("")
def list_palettes(user_id: str = Depends(current_user)) -> dict:
    return {"items": storage.list_palettes(user_id)}


@router.post("", status_code=201)
def create_palette(body: PaletteIn, user_id: str = Depends(rate_guard)) -> dict:
    return storage.save_palette(user_id, body.name, body.tokens)


@router.get("/{palette_id}")
def get_palette(palette_id: str, user_id: str = Depends(current_user)) -> dict:
    return storage.get_palette(user_id, palette_id)


@router.put("/{palette_id}")
def update_palette(palette_id: str, body: PaletteUpdate, user_id: str = Depends(rate_guard)) -> dict:
    return storage.save_palette(user_id, body.name, body.tokens, palette_id)


@router.delete("/{palette_id}", status_code=204)
def delete_palette(palette_id: str, user_id: str = Depends(rate_guard)) -> Response:
    storage.delete_palette(user_id, palette_id)
    return Response(status_code=204)
