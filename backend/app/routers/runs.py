"""Run ledger: immutable snapshots and idempotent per-page results reported by the panel."""

from __future__ import annotations

from typing import Any, Literal

from fastapi import APIRouter, Depends
from pydantic import BaseModel, Field

from app.errors import AppError
from app.flowforge import ledger, storage
from app.flowforge.policy import PolicyContext, first_error, validate_pipeline
from app.quota import current_user
from app.ratelimit import ledger_guard, rate_guard

router = APIRouter(prefix="/v1/runs", tags=["runs"])


class RunContext(BaseModel):
    page_count: int = Field(default=0, ge=0, le=10000)


class RunCreate(BaseModel):
    pipeline: dict[str, Any]
    pipeline_id: str | None = Field(default=None, max_length=100)
    pipeline_version: int | None = Field(default=None, ge=1)
    master_page_id: str = Field(min_length=1, max_length=100)
    document_id: str | None = Field(default=None, max_length=200)
    context: RunContext = Field(default_factory=RunContext)


class Reason(BaseModel):
    code: str = Field(max_length=40)
    message: str = Field(max_length=300)


class StepReport(BaseModel):
    type: str = Field(max_length=40)
    status: Literal["ok", "warning", "failed", "skipped"]
    detail: str = Field(default="", max_length=300)


class ResultReport(BaseModel):
    idempotency_key: str = Field(min_length=1, max_length=200)
    status: Literal["complete", "partial", "failed", "needs_review"]
    page_id: str | None = Field(default=None, max_length=200)
    page_name: str | None = Field(default=None, max_length=200)
    reasons: list[Reason] = Field(default_factory=list, max_length=50)
    steps: list[StepReport] = Field(default_factory=list, max_length=10)


class FinishRequest(BaseModel):
    cancelled: bool = False


@router.post("", status_code=201)
def create_run(body: RunCreate, user_id: str = Depends(rate_guard)) -> dict:
    ctx = PolicyContext(
        existing_pages=body.context.page_count,
        palettes=storage.palettes_map(user_id),
        glossaries=storage.glossaries_map(user_id),
    )
    result = validate_pipeline(body.pipeline, ctx, "run")
    if not result["ok"]:
        raise AppError(422, "invalid_pipeline", first_error(result) or "This pipeline has problems to fix first.")
    return ledger.create_run(
        user_id,
        result["pipeline"],
        result["outputs"],
        pipeline_id=body.pipeline_id,
        pipeline_version=body.pipeline_version,
        master_page_id=body.master_page_id,
        document_id=body.document_id,
    )


@router.get("")
def list_runs(user_id: str = Depends(current_user)) -> dict:
    return {"items": ledger.list_runs(user_id)}


@router.get("/{run_id}")
def get_run(run_id: str, user_id: str = Depends(current_user)) -> dict:
    return ledger.get_run(user_id, run_id)


@router.post("/{run_id}/outputs/{output_key}/claim")
def claim(run_id: str, output_key: str, user_id: str = Depends(ledger_guard)) -> dict:
    return ledger.claim_output(user_id, run_id, output_key)


@router.post("/{run_id}/outputs/{output_key}/result")
def result(run_id: str, output_key: str, body: ResultReport, user_id: str = Depends(ledger_guard)) -> dict:
    return ledger.report_result(user_id, run_id, output_key, body.model_dump())


@router.post("/{run_id}/finish")
def finish(run_id: str, body: FinishRequest | None = None, user_id: str = Depends(ledger_guard)) -> dict:
    return ledger.finish_run(user_id, run_id, bool(body and body.cancelled))
