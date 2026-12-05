"""Run ledger: immutable pipeline snapshots plus one idempotent row per output page.

The panel claims an output before generating it (claim -> proceed true/false) and reports the result with
the output's idempotency key, so retries never create duplicate pages. Only short codes and messages
written by the panel are stored, never page text.
"""

from __future__ import annotations

import hashlib
import json
import logging
import secrets
from datetime import UTC, datetime, timedelta

from sqlalchemy import delete, insert, select, update

from app.config import get_settings
from app.errors import AppError
from app.flowforge.storage import now_iso
from app.flowforge.tables import run_outputs, runs
from app.store import engine

logger = logging.getLogger("app.runs")

OUTPUT_STATUSES = ("pending", "running", "complete", "partial", "failed", "needs_review")
PRODUCED = ("complete", "needs_review")
MAX_LIST = 20
# Abuse bounds (the panel never gets near them): claims per output page, and runs kept per user (the
# oldest are deleted when a new run starts; History shows the latest MAX_LIST).
MAX_ATTEMPTS = 10
MAX_RUNS_PER_USER = 200


def snapshot_sha256(snapshot: dict) -> str:
    canonical = json.dumps(snapshot, sort_keys=True, separators=(",", ":"), ensure_ascii=False)
    return hashlib.sha256(canonical.encode("utf-8")).hexdigest()


def aggregate_status(statuses: list[str]) -> str:
    if statuses and all(s == "complete" for s in statuses):
        return "complete"
    if statuses and all(s == "failed" for s in statuses):
        return "failed"
    if any(s in ("failed", "partial", "pending", "running") for s in statuses):
        return "partial"
    return "needs_review"


def _counts(statuses: list[str]) -> dict:
    counts = dict.fromkeys(OUTPUT_STATUSES, 0)
    for status in statuses:
        counts[status] = counts.get(status, 0) + 1
    return counts


def _output_out(row) -> dict:
    return {
        "output_key": row.output_key,
        "idempotency_key": row.idempotency_key,
        "name": row.name,
        "locale": row.locale,
        "format": json.loads(row.format_json) if row.format_json else None,
        "status": row.status,
        "page_id": row.page_id,
        "page_name": row.page_name,
        "attempts": row.attempts,
        "reasons": json.loads(row.reasons_json),
        "steps": json.loads(row.steps_json),
        "updated_at": row.updated_at,
    }


def _outputs(conn, run_id: str) -> list:
    """Outputs in creation order (locales outer, formats inner)."""
    return conn.execute(
        select(run_outputs).where(run_outputs.c.run_id == run_id).order_by(run_outputs.c.position)
    ).all()


def _run_summary(row, statuses: list[str]) -> dict:
    return {
        "run_id": row.run_id,
        "status": row.status,
        "created_at": row.created_at,
        "finished_at": row.finished_at,
        "cancelled": bool(row.cancelled),
        "pipeline_id": row.pipeline_id,
        "pipeline_version": row.pipeline_version,
        "master_page_id": row.master_page_id,
        "document_id": row.document_id,
        "output_count": row.output_count,
        "counts": _counts(statuses),
    }


def _run_full(conn, row) -> dict:
    outputs = [_output_out(o) for o in _outputs(conn, row.run_id)]
    statuses = [o["status"] for o in outputs]
    snapshot = json.loads(row.snapshot_json)
    return {
        "run_id": row.run_id,
        "status": row.status,
        "created_at": row.created_at,
        "finished_at": row.finished_at,
        "cancelled": bool(row.cancelled),
        "snapshot": snapshot,
        "snapshot_sha256": row.snapshot_sha256,
        "pipeline_id": row.pipeline_id,
        "pipeline_version": row.pipeline_version,
        "master_page_id": row.master_page_id,
        "document_id": row.document_id,
        "outputs": outputs,
        "counts": _counts(statuses),
    }


def _run_row(conn, user_id: str, run_id: str):
    row = conn.execute(select(runs).where(runs.c.user_id == user_id, runs.c.run_id == run_id)).first()
    if row is None:
        raise AppError(404, "not_found", "That run was not found. It may have expired.")
    return row


def _output_row(conn, run_id: str, output_key: str):
    row = conn.execute(
        select(run_outputs).where(run_outputs.c.run_id == run_id, run_outputs.c.output_key == output_key)
    ).first()
    if row is None:
        raise AppError(404, "not_found", "That page is not part of this run.")
    return row


# ---------------------------------------------------------------------------
# Public API
# ---------------------------------------------------------------------------


def purge_expired_runs() -> int:
    days = get_settings().run_retention_days
    if days <= 0:
        return 0
    cutoff = (datetime.now(UTC) - timedelta(days=days)).isoformat(timespec="microseconds").replace("+00:00", "Z")
    with engine().begin() as conn:
        ids = [r.run_id for r in conn.execute(select(runs.c.run_id).where(runs.c.created_at < cutoff))]
        if ids:
            conn.execute(delete(run_outputs).where(run_outputs.c.run_id.in_(ids)))
            conn.execute(delete(runs).where(runs.c.run_id.in_(ids)))
    if ids:
        logger.info("purged %d expired runs", len(ids))
    return len(ids)


def create_run(
    user_id: str,
    snapshot: dict,
    outputs: list[dict],
    *,
    pipeline_id: str | None,
    pipeline_version: int | None,
    master_page_id: str,
    document_id: str | None,
) -> dict:
    purge_expired_runs()
    run_id = f"run_{secrets.token_hex(6)}"
    stamp = now_iso()
    with engine().begin() as conn:
        _trim_user_runs(conn, user_id, MAX_RUNS_PER_USER - 1)
        conn.execute(
            insert(runs).values(
                run_id=run_id,
                user_id=user_id,
                created_at=stamp,
                finished_at=None,
                status="running",
                cancelled=False,
                pipeline_id=pipeline_id,
                pipeline_version=pipeline_version,
                master_page_id=master_page_id,
                document_id=document_id,
                snapshot_json=json.dumps(snapshot, ensure_ascii=False),
                snapshot_sha256=snapshot_sha256(snapshot),
                output_count=len(outputs),
            )
        )
        for position, output in enumerate(outputs):
            conn.execute(
                insert(run_outputs).values(
                    run_id=run_id,
                    position=position,
                    output_key=output["key"],
                    idempotency_key=f"{run_id}:{output['key']}",
                    name=output["name"],
                    locale=output["locale"],
                    format_json=json.dumps(output["format"]) if output["format"] else None,
                    status="pending",
                    page_id=None,
                    page_name=None,
                    reasons_json="[]",
                    steps_json="[]",
                    attempts=0,
                    updated_at=stamp,
                )
            )
        logger.info("run %s created with %d outputs", run_id, len(outputs))
        return _run_full(conn, _run_row(conn, user_id, run_id))


def _trim_user_runs(conn, user_id: str, keep: int) -> None:
    """Deletes the user's oldest runs so that at most `keep` remain."""
    old = [
        r.run_id
        for r in conn.execute(
            select(runs.c.run_id)
            .where(runs.c.user_id == user_id)
            .order_by(runs.c.created_at.desc(), runs.c.run_id.desc())
            .offset(max(keep, 0))
        )
    ]
    if old:
        conn.execute(delete(run_outputs).where(run_outputs.c.run_id.in_(old)))
        conn.execute(delete(runs).where(runs.c.run_id.in_(old)))
        logger.info("trimmed %d old runs for a user", len(old))


def list_runs(user_id: str) -> list[dict]:
    with engine().connect() as conn:
        rows = conn.execute(
            select(runs)
            .where(runs.c.user_id == user_id)
            .order_by(runs.c.created_at.desc(), runs.c.run_id.desc())
            .limit(MAX_LIST)
        ).all()
        items = []
        for row in rows:
            statuses = [
                r.status for r in conn.execute(select(run_outputs.c.status).where(run_outputs.c.run_id == row.run_id))
            ]
            items.append(_run_summary(row, statuses))
    return items


def get_run(user_id: str, run_id: str) -> dict:
    with engine().connect() as conn:
        return _run_full(conn, _run_row(conn, user_id, run_id))


def export_runs(user_id: str) -> list[dict]:
    with engine().connect() as conn:
        rows = conn.execute(select(runs).where(runs.c.user_id == user_id).order_by(runs.c.created_at.desc())).all()
        return [_run_full(conn, row) for row in rows]


def claim_output(user_id: str, run_id: str, output_key: str) -> dict:
    stamp = now_iso()
    with engine().begin() as conn:
        run = _run_row(conn, user_id, run_id)
        output = _output_row(conn, run_id, output_key)
        if output.status in PRODUCED:
            return {
                "idempotency_key": output.idempotency_key,
                "proceed": False,
                "status": output.status,
                "page_id": output.page_id,
            }
        if output.attempts >= MAX_ATTEMPTS:
            raise AppError(
                409,
                "too_many_attempts",
                "This page has been tried too many times. Start a new run from the plan instead.",
            )
        conn.execute(
            update(run_outputs)
            .where(run_outputs.c.run_id == run_id, run_outputs.c.output_key == output_key)
            .values(status="running", attempts=output.attempts + 1, updated_at=stamp)
        )
        if run.finished_at is not None or run.status != "running":
            # Retrying an output re-opens the run.
            conn.execute(
                update(runs).where(runs.c.run_id == run_id).values(status="running", finished_at=None, cancelled=False)
            )
    return {"idempotency_key": output.idempotency_key, "proceed": True, "status": "running", "page_id": output.page_id}


def report_result(user_id: str, run_id: str, output_key: str, report: dict) -> dict:
    stamp = now_iso()
    with engine().begin() as conn:
        run = _run_row(conn, user_id, run_id)
        output = _output_row(conn, run_id, output_key)
        if report["idempotency_key"] != output.idempotency_key:
            raise AppError(409, "idempotency_mismatch", "This result belongs to a different page. Please try again.")
        values = {
            "status": report["status"],
            "page_id": report.get("page_id"),
            "page_name": report.get("page_name"),
            "reasons_json": json.dumps(report.get("reasons") or [], ensure_ascii=False),
            "steps_json": json.dumps(report.get("steps") or [], ensure_ascii=False),
        }
        unchanged = all(getattr(output, key) == value for key, value in values.items())
        if not unchanged:
            conn.execute(
                update(run_outputs)
                .where(run_outputs.c.run_id == run_id, run_outputs.c.output_key == output_key)
                .values(**values, updated_at=stamp)
            )
        run_status = run.status
        if run.finished_at is not None:
            # A late report on a finished run updates its aggregate status.
            statuses = [
                r.status for r in conn.execute(select(run_outputs.c.status).where(run_outputs.c.run_id == run_id))
            ]
            run_status = aggregate_status(statuses)
            if run_status != run.status:
                conn.execute(update(runs).where(runs.c.run_id == run_id).values(status=run_status))
        fresh = _output_row(conn, run_id, output_key)
    return {"output": _output_out(fresh), "run_status": run_status}


def finish_run(user_id: str, run_id: str, cancelled: bool) -> dict:
    stamp = now_iso()
    with engine().begin() as conn:
        _run_row(conn, user_id, run_id)
        statuses = [r.status for r in conn.execute(select(run_outputs.c.status).where(run_outputs.c.run_id == run_id))]
        status = aggregate_status(statuses)
        conn.execute(
            update(runs).where(runs.c.run_id == run_id).values(status=status, finished_at=stamp, cancelled=cancelled)
        )
        logger.info("run %s finished: %s", run_id, status)
        return _run_full(conn, _run_row(conn, user_id, run_id))


def delete_user_runs(conn, user_id: str) -> None:
    ids = [r.run_id for r in conn.execute(select(runs.c.run_id).where(runs.c.user_id == user_id))]
    if ids:
        conn.execute(delete(run_outputs).where(run_outputs.c.run_id.in_(ids)))
    conn.execute(delete(runs).where(runs.c.user_id == user_id))
