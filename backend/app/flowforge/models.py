"""Typed model of a *normalised* pipeline (the output of policy.validate_pipeline).

Requests accept raw dicts so the policy can report friendly issues; these models document the wire
format (OpenAPI) and let code and tests check that a normalised pipeline is well-formed.
"""

from __future__ import annotations

from typing import Annotated, Literal

from pydantic import BaseModel, ConfigDict, Field


class _Strict(BaseModel):
    model_config = ConfigDict(extra="forbid")


class LocalizeParams(_Strict):
    locales: list[str] = Field(min_length=1, max_length=6)
    tone: Literal["neutral", "formal", "friendly", "playful"] = "neutral"
    glossary_id: str | None = None
    protected_strings: list[str] = Field(default_factory=list, max_length=50)


class ColorToken(_Strict):
    from_: str = Field(alias="from", pattern=r"^#[0-9A-F]{6}$")
    to: str = Field(pattern=r"^#[0-9A-F]{6}$")


class ThemeParams(_Strict):
    palette_id: str | None = None
    tokens: list[ColorToken] = Field(min_length=1, max_length=24)
    locked_node_ids: list[str] = Field(default_factory=list, max_length=200)


class Format(_Strict):
    id: str
    name: str = Field(min_length=1, max_length=40)
    width: int = Field(ge=100, le=8000)
    height: int = Field(ge=100, le=8000)


class AdaptParams(_Strict):
    formats: list[Format] = Field(min_length=1, max_length=8)
    strategy: Literal["scale_fit", "cover_background"] = "cover_background"


class FitParams(_Strict):
    min_font_pct: int = Field(default=70, ge=50, le=100)
    max_lines: int | None = Field(default=None, ge=1, le=20)
    priority: list[Literal["headline", "body", "cta", "legal", "other"]]


class CreateParams(_Strict):
    naming: str = Field(default="{campaign}-{locale}-{format}", max_length=120)


class LocalizeStep(_Strict):
    id: str = Field(min_length=1, max_length=40)
    type: Literal["localize_copy"]
    params: LocalizeParams


class ThemeStep(_Strict):
    id: str = Field(min_length=1, max_length=40)
    type: Literal["apply_brand_theme"]
    params: ThemeParams


class AdaptStep(_Strict):
    id: str = Field(min_length=1, max_length=40)
    type: Literal["adapt_canvas"]
    params: AdaptParams


class FitStep(_Strict):
    id: str = Field(min_length=1, max_length=40)
    type: Literal["fit_text"]
    params: FitParams


class CreateStep(_Strict):
    id: str = Field(min_length=1, max_length=40)
    type: Literal["create_outputs"]
    params: CreateParams


Step = Annotated[LocalizeStep | ThemeStep | AdaptStep | FitStep | CreateStep, Field(discriminator="type")]


class Pipeline(_Strict):
    campaign: str = Field(pattern=r"^[a-z0-9-]{1,40}$")
    steps: list[Step] = Field(min_length=1, max_length=5)
