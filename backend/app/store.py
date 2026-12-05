"""Thin SQLAlchemy 2 Core layer. Works with SQLite (default) and Postgres URLs.

Add feature tables to `metadata` (in your own module, imported before init_db runs):

    from sqlalchemy import Column, String, Table
    from app.store import metadata

    brand_kits = Table("brand_kits", metadata, Column("user_id", String(256), primary_key=True), ...)

Then use `with engine().begin() as conn: conn.execute(...)`.
Tables are created on startup with create_all; there are no migrations in the template.
"""

from __future__ import annotations

from functools import lru_cache
from pathlib import Path

from sqlalchemy import Column, Date, Engine, Integer, MetaData, String, Table, create_engine
from sqlalchemy.engine import make_url

from app.config import get_settings

metadata = MetaData()

usage = Table(
    "usage",
    metadata,
    Column("user_id", String(256), primary_key=True),
    Column("day", Date, primary_key=True),
    Column("count", Integer, nullable=False, default=0),
)


def normalize_url(url: str) -> str:
    """Accept Heroku/Render style postgres:// URLs and use the psycopg 3 driver."""
    if url.startswith("postgres://"):
        url = "postgresql://" + url[len("postgres://") :]
    if url.startswith("postgresql://"):
        url = "postgresql+psycopg://" + url[len("postgresql://") :]
    return url


@lru_cache
def _engine_for(url: str) -> Engine:
    parsed = make_url(url)
    kwargs: dict = {"pool_pre_ping": True}
    if parsed.get_backend_name() == "sqlite":
        if parsed.database and parsed.database != ":memory:":
            Path(parsed.database).parent.mkdir(parents=True, exist_ok=True)
        kwargs["connect_args"] = {"check_same_thread": False}
    return create_engine(url, **kwargs)


def engine() -> Engine:
    return _engine_for(normalize_url(get_settings().database_url))


def init_db() -> None:
    import app.flowforge.tables  # noqa: F401  (registers the feature tables on `metadata`)

    metadata.create_all(engine())
