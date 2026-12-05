"""Pipelines: catalog, planning from natural language, validation, and saved (versioned) pipelines."""

from __future__ import annotations

import logging
from typing import Annotated, Any

from fastapi import APIRouter, Depends, Query, Response
from pydantic import BaseModel, Field

from app.errors import AppError
from app.flowforge import planner, storage
from app.flowforge.catalog import catalog
from app.flowforge.policy import PolicyContext, first_error, summarize, validate_pipeline
from app.quota import current_user, quota_guard
from app.ratelimit import rate_guard
from app.safety import check_input

logger = logging.getLogger("app.pipelines")

router = APIRouter(prefix="/v1/pipelines", tags=["pipelines"])


# Everything in a plan request reaches the model prompt, so every string is short and shaped.
ShortCode = Annotated[str, Field(max_length=40)]
HexColor = Annotated[str, Field(pattern=r"^#?[0-9A-Fa-f]{3,8}$")]


class PlanFields(BaseModel):
    locales: list[ShortCode] | None = Field(default=None, max_length=20)
    formats: list[ShortCode] | None = Field(default=None, max_length=20)
    palette_id: str | None = Field(default=None, max_length=40)
    tone: str | None = Field(default=None, max_length=20)


class TextInfo(BaseModel):
    id: str = Field(default="", max_length=200)
    role: str = Field(default="other", pattern=r"^[a-z_]{1,20}$")
    chars: int = Field(default=0, ge=0, le=100000)


class PlanContext(BaseModel):
    page_width: float | None = Field(default=None, ge=0, le=100000, allow_inf_nan=False)
    page_height: float | None = Field(default=None, ge=0, le=100000, allow_inf_nan=False)
    page_count: int = Field(default=1, ge=0, le=10000)
    texts: list[TextInfo] = Field(default_factory=list, max_length=200)
    image_count: int = Field(default=0, ge=0, le=100000)
    colors: list[HexColor] = Field(default_factory=list, max_length=64)
    unsupported_count: int = Field(default=0, ge=0, le=100000)


class PlanRequest(BaseModel):
    prompt: str = Field(min_length=1, max_length=2000)
    fields: PlanFields | None = None
    context: PlanContext = Field(default_factory=PlanContext)


class ValidateContext(BaseModel):
    page_count: int = Field(default=0, ge=0, le=10000)


class ValidateRequest(BaseModel):
    pipeline: dict[str, Any]
    context: ValidateContext = Field(default_factory=ValidateContext)


class SaveRequest(BaseModel):
    name: str = Field(max_length=200)
    pipeline: dict[str, Any]


class UpdateRequest(BaseModel):
    name: str | None = Field(default=None, max_length=200)
    pipeline: dict[str, Any]


def _context(user_id: str, page_count: int) -> PolicyContext:
    return PolicyContext(
        existing_pages=page_count,
        palettes=storage.palettes_map(user_id),
        glossaries=storage.glossaries_map(user_id),
    )


def _validated_for_save(user_id: str, pipeline: dict) -> dict:
    result = validate_pipeline(pipeline, _context(user_id, 0), "save")
    if not result["ok"]:
        raise AppError(422, "invalid_pipeline", first_error(result) or "This pipeline has problems to fix first.")
    return result["pipeline"]


@router.get("/catalog")
def get_catalog() -> dict:
    return catalog()


@router.post("/plan")
def plan_pipeline(body: PlanRequest, user_id: str = Depends(quota_guard)) -> dict:
    prompt = body.prompt.strip()
    if not prompt:
        raise AppError(422, "invalid_request", "Describe what you want to create first.")
    check_input(prompt)
    fields = body.fields.model_dump() if body.fields else {}
    context = body.context.model_dump()
    palettes = storage.list_palettes(user_id)
    glossaries = storage.list_glossaries(user_id)
    return planner.plan(prompt, fields, context, palettes, glossaries)


@router.post("/validate")
def validate(body: ValidateRequest, user_id: str = Depends(current_user)) -> dict:
    return validate_pipeline(body.pipeline, _context(user_id, body.context.page_count), "validate")


@router.get("")
def list_saved(user_id: str = Depends(current_user)) -> dict:
    palettes = storage.palettes_map(user_id)
    items = []
    for row, pipeline in storage.list_pipelines(user_id):
        items.append({**row, "summary": summarize(pipeline, palettes)})
    return {"items": items}


@router.post("")
def save(body: SaveRequest, response: Response, user_id: str = Depends(rate_guard)) -> dict:
    name = storage.clean_name(body.name, "pipeline")
    pipeline = _validated_for_save(user_id, body.pipeline)
    saved, created = storage.save_pipeline_by_name(user_id, name, pipeline)
    response.status_code = 201 if created else 200
    logger.info("pipeline %s saved (version %d)", saved["id"], saved["version"])
    return saved


@router.get("/{pipeline_id}")
def get_saved(
    pipeline_id: str, version: int | None = Query(default=None, ge=1), user_id: str = Depends(current_user)
) -> dict:
    return storage.get_pipeline(user_id, pipeline_id, version)


@router.put("/{pipeline_id}")
def update_saved(pipeline_id: str, body: UpdateRequest, user_id: str = Depends(rate_guard)) -> dict:
    name = storage.clean_name(body.name, "pipeline") if body.name is not None else None
    storage.get_pipeline(user_id, pipeline_id)  # 404 before validation
    pipeline = _validated_for_save(user_id, body.pipeline)
    return storage.update_pipeline(user_id, pipeline_id, name, pipeline)


@router.delete("/{pipeline_id}", status_code=204)
def delete_saved(pipeline_id: str, user_id: str = Depends(rate_guard)) -> Response:
    storage.delete_pipeline(user_id, pipeline_id)
    return Response(status_code=204)
