"""Per-user request rate guards for endpoints that write data without using the daily generation quota.

Two independent buckets:
- "write" (RATE_LIMIT_PER_MINUTE): glossary, palette and saved-pipeline create/update/delete, starting a
  run, and deleting all data.
- "ledger" (RUN_RATE_LIMIT_PER_MINUTE): the per-page run ledger calls (claim, result, finish). A run makes
  two calls per output page (at most 6 languages x 8 formats = 48 pages, so about 100 calls), and the panel
  builds pages one at a time, so the default leaves plenty of room for normal runs and retries.

In-memory sliding window per process: good enough for one instance; with several instances each
one applies the limit on its own. Use as a dependency:

    @router.post("")
    def create(..., user_id: str = Depends(rate_guard)): ...
"""

from __future__ import annotations

import threading
import time
from collections import deque

from fastapi import Header

from app.config import get_settings
from app.errors import AppError
from app.quota import current_user

WINDOW_SECONDS = 60.0
_MAX_TRACKED_USERS = 10_000

_hits: dict[str, deque[float]] = {}
_lock = threading.Lock()


def reset() -> None:
    with _lock:
        _hits.clear()


def check_rate(user_id: str, now: float | None = None, *, bucket: str = "write", limit: int | None = None) -> None:
    """Records one request for `user_id` in `bucket`; raises 429 rate_limited when over the limit
    (RATE_LIMIT_PER_MINUTE unless `limit` is given)."""
    if limit is None:
        limit = get_settings().rate_limit_per_minute
    if limit <= 0:
        return
    now = time.monotonic() if now is None else now
    key = f"{bucket}:{user_id}"
    with _lock:
        window = _hits.get(key)
        if window is None:
            if len(_hits) >= _MAX_TRACKED_USERS:
                # Drop users whose last request is outside the window, then the oldest entry.
                for key in [k for k, v in _hits.items() if not v or v[-1] <= now - WINDOW_SECONDS]:
                    del _hits[key]
                if len(_hits) >= _MAX_TRACKED_USERS:
                    _hits.pop(next(iter(_hits)))
            window = _hits[key] = deque()
        while window and window[0] <= now - WINDOW_SECONDS:
            window.popleft()
        if len(window) >= limit:
            raise AppError(429, "rate_limited", "That's a lot of requests in a short time. Please wait a minute.")
        window.append(now)


def rate_guard(x_user_id: str | None = Header(default=None)) -> str:
    """Dependency: validates X-User-Id and applies the per-minute write guard."""
    user_id = current_user(x_user_id)
    check_rate(user_id)
    return user_id


def ledger_guard(x_user_id: str | None = Header(default=None)) -> str:
    """Dependency: validates X-User-Id and applies the per-minute run-ledger guard."""
    user_id = current_user(x_user_id)
    check_rate(user_id, bucket="ledger", limit=get_settings().run_rate_limit_per_minute)
    return user_id
