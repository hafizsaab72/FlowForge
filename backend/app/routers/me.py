"""The caller's own data: export everything we hold, or delete it all."""

from __future__ import annotations

import logging

from fastapi import APIRouter, Depends, Response
from sqlalchemy import delete

from app.flowforge import ledger, storage
from app.quota import current_user
from app.ratelimit import rate_guard
from app.store import engine, usage

logger = logging.getLogger("app.me")

router = APIRouter(prefix="/v1/me", tags=["me"])


@router.get("/export")
def export(user_id: str = Depends(current_user)) -> dict:
    return {
        "palettes": storage.list_palettes(user_id),
        "glossaries": storage.list_glossaries(user_id),
        "pipelines": storage.export_pipelines(user_id),
        "runs": ledger.export_runs(user_id),
    }


@router.delete("", status_code=204)
def delete_everything(user_id: str = Depends(rate_guard)) -> Response:
    with engine().begin() as conn:
        storage.delete_user_library(conn, user_id)
        ledger.delete_user_runs(conn, user_id)
        conn.execute(delete(usage).where(usage.c.user_id == user_id))
    logger.info("deleted all data for a user")
    return Response(status_code=204)
