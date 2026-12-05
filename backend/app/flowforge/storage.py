"""Per-user storage for palettes, glossaries and saved pipelines.

Every query is scoped by user_id: a user can never read another user's rows (they get a 404).
"""

from __future__ import annotations

import json
import secrets
from datetime import UTC, datetime
from typing import Any

from sqlalchemy import delete, func, insert, select, update

from app.errors import AppError
from app.flowforge.catalog import SUPPORTED_LOCALES, resolve_locale
from app.flowforge.policy import MAX_TOKENS, _Issues, normalize_tokens
from app.flowforge.tables import glossaries, palettes, pipeline_versions, saved_pipelines
from app.safety import check_input
from app.store import engine

MAX_NAME = 60
MAX_TERMS = 200
MAX_TERM_LEN = 200
MAX_DNT = 200


def now_iso() -> str:
    return datetime.now(UTC).isoformat(timespec="microseconds").replace("+00:00", "Z")


def new_id(prefix: str) -> str:
    return f"{prefix}_{secrets.token_hex(6)}"


def not_found(what: str = "item") -> AppError:
    return AppError(404, "not_found", f"That {what} was not found. It may have been deleted.")


def clean_name(value: Any, what: str) -> str:
    name = " ".join(value.split()) if isinstance(value, str) else ""
    if not name or len(name) > MAX_NAME:
        raise AppError(422, "invalid_name", f"Give the {what} a name of up to {MAX_NAME} characters.")
    return name


def _name_taken(conn, table, user_id: str, name: str, exclude_id: str | None = None) -> str | None:
    stmt = select(table.c.id).where(table.c.user_id == user_id, func.lower(table.c.name) == name.lower())
    if exclude_id:
        stmt = stmt.where(table.c.id != exclude_id)
    return conn.execute(stmt).scalar()


# ---------------------------------------------------------------------------
# Palettes
# ---------------------------------------------------------------------------


def clean_tokens(raw_tokens: Any) -> list[dict]:
    issues = _Issues()
    raw_list = raw_tokens if isinstance(raw_tokens, list) else []
    tokens = normalize_tokens(raw_list, issues)
    errors = [i for i in issues.items if i["severity"] == "error"]
    if errors:
        code = errors[0]["code"]
        raise AppError(422, code, errors[0]["message"])
    if not tokens:
        raise AppError(422, "missing_tokens", "Add at least one colour pair.")
    if len(tokens) > MAX_TOKENS:
        raise AppError(422, "too_many_tokens", f"A palette can swap up to {MAX_TOKENS} colours.")
    return tokens


def _palette_out(row) -> dict:
    return {"id": row.id, "name": row.name, "tokens": json.loads(row.tokens_json), "updated_at": row.updated_at}


def list_palettes(user_id: str) -> list[dict]:
    with engine().connect() as conn:
        rows = conn.execute(
            select(palettes)
            .where(palettes.c.user_id == user_id)
            .order_by(palettes.c.updated_at.desc(), palettes.c.id.desc())
        ).all()
    return [_palette_out(row) for row in rows]


def palettes_map(user_id: str) -> dict[str, dict]:
    return {p["id"]: p for p in list_palettes(user_id)}


def get_palette(user_id: str, palette_id: str) -> dict:
    with engine().connect() as conn:
        row = conn.execute(select(palettes).where(palettes.c.user_id == user_id, palettes.c.id == palette_id)).first()
    if row is None:
        raise not_found("palette")
    return _palette_out(row)


def save_palette(user_id: str, name: Any, tokens: Any, palette_id: str | None = None) -> dict:
    existing = get_palette(user_id, palette_id) if palette_id else None
    name = clean_name(name, "palette") if name is not None or existing is None else existing["name"]
    tokens = clean_tokens(tokens) if tokens is not None or existing is None else existing["tokens"]
    check_input(name)
    stamp = now_iso()
    with engine().begin() as conn:
        if _name_taken(conn, palettes, user_id, name, palette_id):
            raise AppError(409, "name_taken", "You already have a palette with that name.")
        if existing is None:
            palette_id = new_id("pal")
            conn.execute(
                insert(palettes).values(
                    id=palette_id,
                    user_id=user_id,
                    name=name,
                    tokens_json=json.dumps(tokens),
                    created_at=stamp,
                    updated_at=stamp,
                )
            )
        else:
            conn.execute(
                update(palettes)
                .where(palettes.c.user_id == user_id, palettes.c.id == palette_id)
                .values(name=name, tokens_json=json.dumps(tokens), updated_at=stamp)
            )
    return {"id": palette_id, "name": name, "tokens": tokens, "updated_at": stamp}


def delete_palette(user_id: str, palette_id: str) -> None:
    with engine().begin() as conn:
        result = conn.execute(delete(palettes).where(palettes.c.user_id == user_id, palettes.c.id == palette_id))
    if result.rowcount == 0:
        raise not_found("palette")


# ---------------------------------------------------------------------------
# Glossaries
# ---------------------------------------------------------------------------


def _clean_term_text(value: Any, label: str) -> str:
    text = " ".join(value.split()) if isinstance(value, str) else ""
    if len(text) > MAX_TERM_LEN:
        raise AppError(422, "invalid_term", f"{label} can be up to {MAX_TERM_LEN} characters.")
    return text


def clean_glossary_data(terms: Any, do_not_translate: Any) -> dict:
    cleaned_terms: list[dict] = []
    seen: set[str] = set()
    raw_terms = terms if isinstance(terms, list) else []
    if len(raw_terms) > MAX_TERMS:
        raise AppError(422, "too_many_terms", f"A glossary can hold up to {MAX_TERMS} terms.")
    for item in raw_terms:
        if not isinstance(item, dict):
            raise AppError(422, "invalid_term", "A glossary term could not be read.")
        source = _clean_term_text(item.get("source"), "Terms")
        if not source:
            raise AppError(422, "invalid_term", "Each glossary term needs the original word or phrase.")
        if source.lower() in seen:
            raise AppError(422, "duplicate_term", f'"{source[:60]}" is listed twice. Keep one entry per term.')
        seen.add(source.lower())
        translations: dict[str, str] = {}
        raw_translations = item.get("translations") or {}
        if not isinstance(raw_translations, dict):
            raise AppError(422, "invalid_term", "Glossary translations could not be read.")
        for key, value in raw_translations.items():
            res = resolve_locale(str(key))
            if res is None or not res.supported:
                reason = res.reason if res else "A translation is missing its language."
                raise AppError(422, "unsupported_locale", reason)
            text = _clean_term_text(value, "Translations")
            if text:
                translations[res.code] = text
        cleaned_terms.append(
            {
                "source": source,
                "translations": {code: translations[code] for code in SUPPORTED_LOCALES if code in translations},
            }
        )
    dnt: list[str] = []
    raw_dnt = do_not_translate if isinstance(do_not_translate, list) else []
    if len(raw_dnt) > MAX_DNT:
        raise AppError(422, "too_many_terms", f"Add up to {MAX_DNT} words that should never be translated.")
    for value in raw_dnt:
        text = _clean_term_text(value, "Protected words")
        if text and text not in dnt:
            dnt.append(text)
    return {"terms": cleaned_terms, "do_not_translate": dnt}


def _glossary_out(row) -> dict:
    data = json.loads(row.data_json)
    return {
        "id": row.id,
        "name": row.name,
        "terms": data.get("terms", []),
        "do_not_translate": data.get("do_not_translate", []),
        "updated_at": row.updated_at,
    }


def list_glossaries(user_id: str) -> list[dict]:
    with engine().connect() as conn:
        rows = conn.execute(
            select(glossaries)
            .where(glossaries.c.user_id == user_id)
            .order_by(glossaries.c.updated_at.desc(), glossaries.c.id.desc())
        ).all()
    return [_glossary_out(row) for row in rows]


def glossaries_map(user_id: str) -> dict[str, dict]:
    return {g["id"]: g for g in list_glossaries(user_id)}


def get_glossary(user_id: str, glossary_id: str) -> dict:
    with engine().connect() as conn:
        row = conn.execute(
            select(glossaries).where(glossaries.c.user_id == user_id, glossaries.c.id == glossary_id)
        ).first()
    if row is None:
        raise not_found("glossary")
    return _glossary_out(row)


def save_glossary(user_id: str, name: Any, terms: Any, do_not_translate: Any, glossary_id: str | None = None) -> dict:
    existing = get_glossary(user_id, glossary_id) if glossary_id else None
    name = clean_name(name, "glossary") if name is not None or existing is None else existing["name"]
    data = clean_glossary_data(
        terms if terms is not None or existing is None else existing["terms"],
        do_not_translate if do_not_translate is not None or existing is None else existing["do_not_translate"],
    )
    texts = [name, *data["do_not_translate"]]
    for term in data["terms"]:
        texts += [term["source"], *term["translations"].values()]
    check_input(*texts)
    stamp = now_iso()
    with engine().begin() as conn:
        if _name_taken(conn, glossaries, user_id, name, glossary_id):
            raise AppError(409, "name_taken", "You already have a glossary with that name.")
        if existing is None:
            glossary_id = new_id("glo")
            conn.execute(
                insert(glossaries).values(
                    id=glossary_id,
                    user_id=user_id,
                    name=name,
                    data_json=json.dumps(data, ensure_ascii=False),
                    created_at=stamp,
                    updated_at=stamp,
                )
            )
        else:
            conn.execute(
                update(glossaries)
                .where(glossaries.c.user_id == user_id, glossaries.c.id == glossary_id)
                .values(name=name, data_json=json.dumps(data, ensure_ascii=False), updated_at=stamp)
            )
    return {"id": glossary_id, "name": name, **data, "updated_at": stamp}


def delete_glossary(user_id: str, glossary_id: str) -> None:
    with engine().begin() as conn:
        result = conn.execute(delete(glossaries).where(glossaries.c.user_id == user_id, glossaries.c.id == glossary_id))
    if result.rowcount == 0:
        raise not_found("glossary")


# ---------------------------------------------------------------------------
# Saved pipelines (versioned)
# ---------------------------------------------------------------------------


def _pipeline_row(conn, user_id: str, pipeline_id: str):
    row = conn.execute(
        select(saved_pipelines).where(saved_pipelines.c.user_id == user_id, saved_pipelines.c.id == pipeline_id)
    ).first()
    if row is None:
        raise not_found("pipeline")
    return row


def _pipeline_out(conn, row, version: int | None = None) -> dict:
    version = version or row.latest_version
    versions = conn.execute(
        select(pipeline_versions.c.version, pipeline_versions.c.created_at, pipeline_versions.c.pipeline_json)
        .where(pipeline_versions.c.pipeline_id == row.id)
        .order_by(pipeline_versions.c.version.desc())
    ).all()
    chosen = next((v for v in versions if v.version == version), None)
    if chosen is None:
        raise AppError(404, "not_found", "That version of the pipeline was not found.")
    return {
        "id": row.id,
        "name": row.name,
        "version": version,
        "pipeline": json.loads(chosen.pipeline_json),
        "versions": [{"version": v.version, "created_at": v.created_at} for v in versions],
        "updated_at": row.updated_at,
    }


def get_pipeline(user_id: str, pipeline_id: str, version: int | None = None) -> dict:
    with engine().connect() as conn:
        return _pipeline_out(conn, _pipeline_row(conn, user_id, pipeline_id), version)


def list_pipelines(user_id: str) -> list[tuple[dict, dict]]:
    """(row summary, latest pipeline) pairs, newest first."""
    with engine().connect() as conn:
        rows = conn.execute(
            select(saved_pipelines, pipeline_versions.c.pipeline_json)
            .join(
                pipeline_versions,
                (pipeline_versions.c.pipeline_id == saved_pipelines.c.id)
                & (pipeline_versions.c.version == saved_pipelines.c.latest_version),
            )
            .where(saved_pipelines.c.user_id == user_id)
            .order_by(saved_pipelines.c.updated_at.desc(), saved_pipelines.c.id.desc())
        ).all()
    return [
        (
            {"id": row.id, "name": row.name, "version": row.latest_version, "updated_at": row.updated_at},
            json.loads(row.pipeline_json),
        )
        for row in rows
    ]


def _add_version(conn, pipeline_id: str, version: int, pipeline: dict, stamp: str) -> None:
    conn.execute(
        insert(pipeline_versions).values(
            pipeline_id=pipeline_id,
            version=version,
            pipeline_json=json.dumps(pipeline, ensure_ascii=False),
            created_at=stamp,
        )
    )


def save_pipeline_by_name(user_id: str, name: str, pipeline: dict) -> tuple[dict, bool]:
    """Create version 1, or a new version of the pipeline with the same name. Returns (pipeline, created)."""
    stamp = now_iso()
    with engine().begin() as conn:
        existing_id = _name_taken(conn, saved_pipelines, user_id, name)
        if existing_id:
            row = _pipeline_row(conn, user_id, existing_id)
            version = row.latest_version + 1
            _add_version(conn, existing_id, version, pipeline, stamp)
            conn.execute(
                update(saved_pipelines)
                .where(saved_pipelines.c.id == existing_id)
                .values(latest_version=version, updated_at=stamp, name=name)
            )
            pipeline_id, created = existing_id, False
        else:
            pipeline_id, created = new_id("pip"), True
            conn.execute(
                insert(saved_pipelines).values(
                    id=pipeline_id, user_id=user_id, name=name, latest_version=1, created_at=stamp, updated_at=stamp
                )
            )
            _add_version(conn, pipeline_id, 1, pipeline, stamp)
        return _pipeline_out(conn, _pipeline_row(conn, user_id, pipeline_id)), created


def update_pipeline(user_id: str, pipeline_id: str, name: str | None, pipeline: dict) -> dict:
    stamp = now_iso()
    with engine().begin() as conn:
        row = _pipeline_row(conn, user_id, pipeline_id)
        new_name = name or row.name
        if _name_taken(conn, saved_pipelines, user_id, new_name, pipeline_id):
            raise AppError(409, "name_taken", "You already have a pipeline with that name.")
        version = row.latest_version + 1
        _add_version(conn, pipeline_id, version, pipeline, stamp)
        conn.execute(
            update(saved_pipelines)
            .where(saved_pipelines.c.id == pipeline_id)
            .values(latest_version=version, updated_at=stamp, name=new_name)
        )
        return _pipeline_out(conn, _pipeline_row(conn, user_id, pipeline_id))


def delete_pipeline(user_id: str, pipeline_id: str) -> None:
    with engine().begin() as conn:
        _pipeline_row(conn, user_id, pipeline_id)
        conn.execute(delete(pipeline_versions).where(pipeline_versions.c.pipeline_id == pipeline_id))
        conn.execute(
            delete(saved_pipelines).where(saved_pipelines.c.user_id == user_id, saved_pipelines.c.id == pipeline_id)
        )


def export_pipelines(user_id: str) -> list[dict]:
    with engine().connect() as conn:
        rows = conn.execute(
            select(saved_pipelines)
            .where(saved_pipelines.c.user_id == user_id)
            .order_by(saved_pipelines.c.updated_at.desc())
        ).all()
        out = []
        for row in rows:
            versions = conn.execute(
                select(pipeline_versions)
                .where(pipeline_versions.c.pipeline_id == row.id)
                .order_by(pipeline_versions.c.version.desc())
            ).all()
            out.append(
                {
                    "id": row.id,
                    "name": row.name,
                    "version": row.latest_version,
                    "created_at": row.created_at,
                    "updated_at": row.updated_at,
                    "versions": [
                        {"version": v.version, "created_at": v.created_at, "pipeline": json.loads(v.pipeline_json)}
                        for v in versions
                    ],
                }
            )
    return out


def delete_user_library(conn, user_id: str) -> None:
    """Delete palettes, glossaries and saved pipelines (with versions) for a user, inside `conn`."""
    ids = [r.id for r in conn.execute(select(saved_pipelines.c.id).where(saved_pipelines.c.user_id == user_id))]
    if ids:
        conn.execute(delete(pipeline_versions).where(pipeline_versions.c.pipeline_id.in_(ids)))
    conn.execute(delete(saved_pipelines).where(saved_pipelines.c.user_id == user_id))
    conn.execute(delete(palettes).where(palettes.c.user_id == user_id))
    conn.execute(delete(glossaries).where(glossaries.c.user_id == user_id))
