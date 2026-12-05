"""FlowForge tables on the shared metadata (created by app.store.init_db)."""

from __future__ import annotations

from sqlalchemy import Boolean, Column, Integer, String, Table, Text

from app.store import metadata

palettes = Table(
    "palettes",
    metadata,
    Column("id", String(40), primary_key=True),
    Column("user_id", String(256), nullable=False, index=True),
    Column("name", String(120), nullable=False),
    Column("tokens_json", Text, nullable=False),
    Column("created_at", String(40), nullable=False),
    Column("updated_at", String(40), nullable=False),
)

glossaries = Table(
    "glossaries",
    metadata,
    Column("id", String(40), primary_key=True),
    Column("user_id", String(256), nullable=False, index=True),
    Column("name", String(120), nullable=False),
    Column("data_json", Text, nullable=False),
    Column("created_at", String(40), nullable=False),
    Column("updated_at", String(40), nullable=False),
)

saved_pipelines = Table(
    "saved_pipelines",
    metadata,
    Column("id", String(40), primary_key=True),
    Column("user_id", String(256), nullable=False, index=True),
    Column("name", String(120), nullable=False),
    Column("latest_version", Integer, nullable=False),
    Column("created_at", String(40), nullable=False),
    Column("updated_at", String(40), nullable=False),
)

pipeline_versions = Table(
    "pipeline_versions",
    metadata,
    Column("pipeline_id", String(40), primary_key=True),
    Column("version", Integer, primary_key=True),
    Column("pipeline_json", Text, nullable=False),
    Column("created_at", String(40), nullable=False),
)

runs = Table(
    "runs",
    metadata,
    Column("run_id", String(40), primary_key=True),
    Column("user_id", String(256), nullable=False, index=True),
    Column("created_at", String(40), nullable=False, index=True),
    Column("finished_at", String(40), nullable=True),
    Column("status", String(20), nullable=False),
    Column("cancelled", Boolean, nullable=False, default=False),
    Column("pipeline_id", String(100), nullable=True),
    Column("pipeline_version", Integer, nullable=True),
    Column("master_page_id", String(100), nullable=False),
    Column("document_id", String(200), nullable=True),
    Column("snapshot_json", Text, nullable=False),
    Column("snapshot_sha256", String(64), nullable=False),
    Column("output_count", Integer, nullable=False),
)

run_outputs = Table(
    "run_outputs",
    metadata,
    Column("run_id", String(40), primary_key=True),
    Column("output_key", String(120), primary_key=True),
    Column("position", Integer, nullable=False, default=0),  # creation order for display
    Column("idempotency_key", String(200), nullable=False, unique=True),
    Column("name", String(120), nullable=False),
    Column("locale", String(10), nullable=True),
    Column("format_json", Text, nullable=True),
    Column("status", String(20), nullable=False),
    Column("page_id", String(200), nullable=True),
    Column("page_name", String(200), nullable=True),
    Column("reasons_json", Text, nullable=False),
    Column("steps_json", Text, nullable=False),
    Column("attempts", Integer, nullable=False, default=0),
    Column("updated_at", String(40), nullable=False),
)
