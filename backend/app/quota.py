"""Per-user daily request quota, keyed by the X-User-Id header.

In a route:

    from app.quota import current_user, consume_quota

    @router.post("/generate")
    def generate(body: Body, user_id: str = Depends(current_user)):
        consume_quota(user_id)          # cost=1; pass cost=N for heavier jobs
        ...

Or as a dependency that does both: `user_id: str = Depends(quota_guard)`.
Counts reset at 00:00 UTC. REVIEWER_UNLIMITED lists IDs (or "*") that are never limited.
"""

from __future__ import annotations

import re
from datetime import UTC, date, datetime

from fastapi import Header
from sqlalchemy import select
from sqlalchemy.dialects.postgresql import insert as pg_insert
from sqlalchemy.dialects.sqlite import insert as sqlite_insert

from app.config import get_settings
from app.errors import AppError
from app.store import engine, usage

_USER_ID = re.compile(r"^[\x21-\x7e]{1,256}$")  # printable ASCII, no spaces


def current_user(x_user_id: str | None = Header(default=None)) -> str:
    """FastAPI dependency: the caller's user ID from X-User-Id (set by the panel)."""
    if not x_user_id or not _USER_ID.match(x_user_id):
        raise AppError(401, "missing_user", "Please reopen the add-on and try again.")
    return x_user_id


def _today() -> date:
    return datetime.now(UTC).date()


def is_unlimited(user_id: str) -> bool:
    reviewers = get_settings().reviewer_ids
    return "*" in reviewers or user_id in reviewers


def usage_today(user_id: str) -> int:
    with engine().connect() as conn:
        value = conn.execute(select(usage.c.count).where(usage.c.user_id == user_id, usage.c.day == _today())).scalar()
    return int(value or 0)


def consume_quota(user_id: str, cost: int = 1) -> int:
    """Adds `cost` to today's count and returns the new total. Raises 429 when over the limit
    (the attempted request is not counted)."""
    settings = get_settings()
    if is_unlimited(user_id):
        return 0
    eng = engine()
    insert = pg_insert if eng.dialect.name == "postgresql" else sqlite_insert
    stmt = insert(usage).values(user_id=user_id, day=_today(), count=cost)
    stmt = stmt.on_conflict_do_update(
        index_elements=[usage.c.user_id, usage.c.day], set_={"count": usage.c.count + cost}
    ).returning(usage.c.count)
    with eng.connect() as conn:
        trans = conn.begin()
        total = int(conn.execute(stmt).scalar_one())
        if total > settings.daily_quota:
            trans.rollback()
            raise AppError(
                429, "quota_exceeded", "You've reached today's limit for this add-on. Please try again tomorrow."
            )
        trans.commit()
    return total


def quota_guard(x_user_id: str | None = Header(default=None)) -> str:
    """Dependency: validates X-User-Id and consumes one unit of quota."""
    user_id = current_user(x_user_id)
    consume_quota(user_id)
    return user_id
