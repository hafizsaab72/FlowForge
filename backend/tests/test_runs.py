import json
from datetime import UTC, datetime, timedelta

import pytest
from sqlalchemy import insert, select

from app.flowforge.ledger import aggregate_status, purge_expired_runs, snapshot_sha256
from app.flowforge.tables import run_outputs, runs
from app.store import engine
from tests.conftest import USER

OTHER = {"X-User-Id": "test-user-2"}


def make_palette(client):
    body = {"name": "Dark", "tokens": [{"from": "#FFFFFF", "to": "#0F1A2E"}]}
    return client.post("/v1/palettes", json=body, headers=USER).json()


def pipeline(palette_id=None, locales=("es", "fr"), formats=("instagram_story", "linkedin_post")):
    steps = [{"type": "localize_copy", "params": {"locales": list(locales)}}]
    if palette_id:
        steps.append({"type": "apply_brand_theme", "params": {"palette_id": palette_id}})
    if formats:
        steps.append({"type": "adapt_canvas", "params": {"formats": [{"id": f} for f in formats]}})
    steps += [{"type": "fit_text", "params": {}}, {"type": "create_outputs", "params": {}}]
    return {"campaign": "summer-sale", "steps": steps}


def create_run(client, headers=USER, **overrides):
    body = {
        "pipeline": pipeline(),
        "pipeline_id": None,
        "pipeline_version": None,
        "master_page_id": "page-1",
        "document_id": "doc-1",
        "context": {"page_count": 3},
        **overrides,
    }
    return client.post("/v1/runs", json=body, headers=headers)


def claim(client, run_id, key, headers=USER):
    return client.post(f"/v1/runs/{run_id}/outputs/{key}/claim", headers=headers)


def report(client, run_id, key, status="complete", headers=USER, **extra):
    body = {
        "idempotency_key": f"{run_id}:{key}",
        "status": status,
        "page_id": f"pg-{key}",
        "page_name": key,
        "reasons": [],
        "steps": [],
        **extra,
    }
    return client.post(f"/v1/runs/{run_id}/outputs/{key}/result", json=body, headers=headers)


def finish(client, run_id, cancelled=False):
    return client.post(f"/v1/runs/{run_id}/finish", json={"cancelled": cancelled}, headers=USER)


def test_create_run(client):
    palette = make_palette(client)
    response = create_run(client, pipeline=pipeline(palette["id"]))
    assert response.status_code == 201, response.text
    run = response.json()
    assert run["run_id"].startswith("run_") and len(run["run_id"]) == 16
    assert run["status"] == "running" and run["finished_at"] is None and run["cancelled"] is False
    assert run["master_page_id"] == "page-1"
    assert run["pipeline_id"] is None and run["pipeline_version"] is None
    assert run["snapshot_sha256"] == snapshot_sha256(run["snapshot"])
    assert run["counts"] == {"pending": 4, "running": 0, "complete": 0, "partial": 0, "failed": 0, "needs_review": 0}
    keys = [o["output_key"] for o in run["outputs"]]
    assert keys == ["es__instagram_story", "es__linkedin_post", "fr__instagram_story", "fr__linkedin_post"]
    first = run["outputs"][0]
    assert first == {
        "output_key": "es__instagram_story",
        "idempotency_key": f"{run['run_id']}:es__instagram_story",
        "name": "summer-sale-es-instagram-story",
        "locale": "es",
        "format": {"id": "instagram_story", "name": "Instagram Story", "width": 1080, "height": 1920},
        "status": "pending",
        "page_id": None,
        "page_name": None,
        "attempts": 0,
        "reasons": [],
        "steps": [],
        "updated_at": first["updated_at"],
    }
    for key in (
        "run_id",
        "status",
        "created_at",
        "finished_at",
        "cancelled",
        "snapshot",
        "snapshot_sha256",
        "pipeline_id",
        "pipeline_version",
        "master_page_id",
        "outputs",
        "counts",
    ):
        assert key in run


def test_snapshot_immutable_after_palette_change(client):
    palette = make_palette(client)
    run = create_run(client, pipeline=pipeline(palette["id"])).json()
    theme = next(s for s in run["snapshot"]["steps"] if s["type"] == "apply_brand_theme")
    assert theme["params"]["tokens"] == [{"from": "#FFFFFF", "to": "#0F1A2E"}]
    client.put(f"/v1/palettes/{palette['id']}", json={"tokens": [{"from": "#FFFFFF", "to": "#FF0000"}]}, headers=USER)
    again = client.get(f"/v1/runs/{run['run_id']}", headers=USER).json()
    assert again["snapshot"] == run["snapshot"]
    assert again["snapshot_sha256"] == run["snapshot_sha256"]


def test_invalid_pipeline_is_422(client):
    response = create_run(client, pipeline=pipeline(locales=("ja",)))
    assert response.status_code == 422
    assert response.json()["error"]["code"] == "invalid_pipeline"
    assert "non-Latin" in response.json()["error"]["message"]


def test_page_cap_blocks_run(client):
    response = create_run(client, context={"page_count": 97})
    assert response.status_code == 422
    assert "room for 2 more" in response.json()["error"]["message"]


def test_master_page_required(client):
    assert create_run(client, master_page_id="").status_code == 422


def test_claim_and_result_idempotency(client):
    run = create_run(client).json()
    rid, key = run["run_id"], "es__instagram_story"
    first = claim(client, rid, key).json()
    assert first == {"idempotency_key": f"{rid}:{key}", "proceed": True, "status": "running", "page_id": None}
    result = report(client, rid, key, steps=[{"type": "fit_text", "status": "warning", "detail": "Shrunk to 82%"}])
    assert result.status_code == 200
    body = result.json()
    assert body["run_status"] == "running"
    assert body["output"]["status"] == "complete"
    assert body["output"]["page_id"] == f"pg-{key}"
    assert body["output"]["attempts"] == 1
    assert body["output"]["steps"] == [{"type": "fit_text", "status": "warning", "detail": "Shrunk to 82%"}]

    # Claim after complete: do not produce a duplicate page.
    again = claim(client, rid, key).json()
    assert again["proceed"] is False and again["status"] == "complete" and again["page_id"] == f"pg-{key}"

    # Repeating the same report is a no-op.
    repeat = report(client, rid, key, steps=[{"type": "fit_text", "status": "warning", "detail": "Shrunk to 82%"}])
    assert repeat.status_code == 200
    assert repeat.json()["output"] == body["output"]


def test_claim_needs_review_does_not_proceed(client):
    run = create_run(client).json()
    rid = run["run_id"]
    claim(client, rid, "es__linkedin_post")
    report(
        client, rid, "es__linkedin_post", "needs_review", reasons=[{"code": "overflow", "message": "Text overflows"}]
    )
    assert claim(client, rid, "es__linkedin_post").json()["proceed"] is False


def test_failed_output_can_be_claimed_again(client):
    rid = create_run(client).json()["run_id"]
    claim(client, rid, "fr__linkedin_post")
    report(client, rid, "fr__linkedin_post", "failed")
    second = claim(client, rid, "fr__linkedin_post").json()
    assert second["proceed"] is True
    output = next(
        o
        for o in client.get(f"/v1/runs/{rid}", headers=USER).json()["outputs"]
        if o["output_key"] == "fr__linkedin_post"
    )
    assert output["attempts"] == 2 and output["status"] == "running"


def test_idempotency_mismatch(client):
    rid = create_run(client).json()["run_id"]
    body = {"idempotency_key": "run_000000000000:es__instagram_story", "status": "complete"}
    response = client.post(f"/v1/runs/{rid}/outputs/es__instagram_story/result", json=body, headers=USER)
    assert response.status_code == 409
    assert response.json()["error"]["code"] == "idempotency_mismatch"


def test_unknown_output_is_404(client):
    rid = create_run(client).json()["run_id"]
    assert claim(client, rid, "ja__master").status_code == 404


def test_result_validation(client):
    rid = create_run(client).json()["run_id"]
    assert report(client, rid, "es__instagram_story", status="running").status_code == 422
    too_many = [{"code": "x", "message": "y"}] * 51
    assert report(client, rid, "es__instagram_story", reasons=too_many).status_code == 422
    long_msg = [{"code": "x", "message": "y" * 301}]
    assert report(client, rid, "es__instagram_story", reasons=long_msg).status_code == 422


@pytest.mark.parametrize(
    ("statuses", "expected"),
    [
        (["complete"] * 4, "complete"),
        (["failed"] * 4, "failed"),
        (["complete", "failed", "complete", "complete"], "partial"),
        (["complete", "partial", "complete", "complete"], "partial"),
        (["complete", "needs_review", "complete", "needs_review"], "needs_review"),
    ],
)
def test_aggregate_statuses(client, statuses, expected):
    run = create_run(client).json()
    rid = run["run_id"]
    for output, status in zip(run["outputs"], statuses, strict=True):
        claim(client, rid, output["output_key"])
        report(client, rid, output["output_key"], status)
    finished = finish(client, rid).json()
    assert finished["status"] == expected
    assert finished["finished_at"] is not None
    assert finished["cancelled"] is False
    assert sum(finished["counts"].values()) == 4


def test_finish_cancelled_is_partial(client):
    run = create_run(client).json()
    rid = run["run_id"]
    claim(client, rid, "es__instagram_story")
    report(client, rid, "es__instagram_story")
    finished = finish(client, rid, cancelled=True).json()
    assert finished["status"] == "partial"
    assert finished["cancelled"] is True
    assert finished["counts"]["pending"] == 3 and finished["counts"]["complete"] == 1


def test_aggregate_status_unit():
    assert aggregate_status(["complete", "running"]) == "partial"
    assert aggregate_status(["needs_review"]) == "needs_review"


def test_retry_reopens_finished_run(client):
    run = create_run(client, pipeline=pipeline(formats=())).json()
    rid = run["run_id"]
    claim(client, rid, "es__master")
    report(client, rid, "es__master", "failed")
    claim(client, rid, "fr__master")
    report(client, rid, "fr__master")
    assert finish(client, rid).json()["status"] == "partial"

    reopened = claim(client, rid, "es__master").json()
    assert reopened["proceed"] is True
    current = client.get(f"/v1/runs/{rid}", headers=USER).json()
    assert current["status"] == "running" and current["finished_at"] is None
    assert report(client, rid, "es__master").json()["run_status"] == "running"
    assert finish(client, rid).json()["status"] == "complete"


def test_list_runs(client):
    first = create_run(client).json()["run_id"]
    second = create_run(client).json()["run_id"]
    items = client.get("/v1/runs", headers=USER).json()["items"]
    assert [i["run_id"] for i in items] == [second, first]
    assert "snapshot" not in items[0] and "outputs" not in items[0]
    assert items[0]["output_count"] == 4
    assert items[0]["counts"]["pending"] == 4


def test_list_runs_max_20(client):
    for _ in range(22):
        create_run(client, pipeline=pipeline(locales=("es",), formats=()))
    assert len(client.get("/v1/runs", headers=USER).json()["items"]) == 20


def test_runs_isolated(client):
    rid = create_run(client).json()["run_id"]
    assert client.get(f"/v1/runs/{rid}", headers=OTHER).status_code == 404
    assert claim(client, rid, "es__instagram_story", headers=OTHER).status_code == 404
    assert report(client, rid, "es__instagram_story", headers=OTHER).status_code == 404
    assert client.post(f"/v1/runs/{rid}/finish", json={}, headers=OTHER).status_code == 404
    assert client.get("/v1/runs", headers=OTHER).json() == {"items": []}


def _insert_old_run(run_id: str, days_ago: int) -> None:
    created = (datetime.now(UTC) - timedelta(days=days_ago)).isoformat(timespec="microseconds").replace("+00:00", "Z")
    with engine().begin() as conn:
        conn.execute(
            insert(runs).values(
                run_id=run_id,
                user_id=USER["X-User-Id"],
                created_at=created,
                finished_at=created,
                status="complete",
                cancelled=False,
                pipeline_id=None,
                pipeline_version=None,
                master_page_id="p",
                document_id=None,
                snapshot_json=json.dumps({}),
                snapshot_sha256="0" * 64,
                output_count=1,
            )
        )
        conn.execute(
            insert(run_outputs).values(
                run_id=run_id,
                output_key="es__master",
                position=0,
                idempotency_key=f"{run_id}:es__master",
                name="x",
                locale="es",
                format_json=None,
                status="complete",
                page_id=None,
                page_name=None,
                reasons_json="[]",
                steps_json="[]",
                attempts=1,
                updated_at=created,
            )
        )


def _run_ids() -> set[str]:
    with engine().connect() as conn:
        return {r.run_id for r in conn.execute(select(runs.c.run_id))}


def test_retention_purge_on_create(client):
    _insert_old_run("run_old000000000", 91)
    _insert_old_run("run_recent000000", 89)
    create_run(client)
    ids = _run_ids()
    assert "run_old000000000" not in ids and "run_recent000000" in ids
    with engine().connect() as conn:
        assert conn.execute(select(run_outputs).where(run_outputs.c.run_id == "run_old000000000")).first() is None


def test_retention_setting(make_client):
    make_client(RUN_RETENTION_DAYS="10")
    _insert_old_run("run_eleven000000", 11)
    _insert_old_run("run_nine00000000", 9)
    assert purge_expired_runs() == 1
    assert _run_ids() == {"run_nine00000000"}


def test_retention_disabled(make_client):
    make_client(RUN_RETENTION_DAYS="0")
    _insert_old_run("run_ancient00000", 900)
    assert purge_expired_runs() == 0


def test_retention_purge_at_startup(make_client, tmp_path):
    make_client()
    _insert_old_run("run_old000000000", 120)
    make_client()  # new app on the same database runs the startup purge
    assert "run_old000000000" not in _run_ids()


# --------------------------------------------------------------------------- abuse bounds


def test_ledger_calls_have_their_own_rate_bucket(make_client):
    client = make_client(RATE_LIMIT_PER_MINUTE="1", RUN_RATE_LIMIT_PER_MINUTE="3")
    run = create_run(client).json()  # uses the one write
    key = run["outputs"][0]["output_key"]
    assert claim(client, run["run_id"], key).status_code == 200
    assert report(client, run["run_id"], key).status_code == 200
    assert finish(client, run["run_id"]).status_code == 200
    blocked = claim(client, run["run_id"], run["outputs"][1]["output_key"])
    assert blocked.status_code == 429 and blocked.json()["error"]["code"] == "rate_limited"
    # Reads are not limited; starting another run is limited by the write bucket.
    assert client.get(f"/v1/runs/{run['run_id']}", headers=USER).status_code == 200
    assert create_run(client).status_code == 429


def test_default_ledger_limit_fits_the_largest_run(make_client):
    # 6 languages x 8 formats = 48 pages: claim + result each, plus finish, with every output retried once.
    client = make_client()
    formats = ("instagram_square", "instagram_portrait", "instagram_story", "linkedin_post")
    formats += ("facebook_post", "x_post", "youtube_thumbnail", "pinterest_pin")
    body = pipeline(locales=("es", "fr", "de", "it", "pt", "nl"), formats=formats)
    run = create_run(client, pipeline=body, context={"page_count": 1}).json()
    assert len(run["outputs"]) == 48
    for _ in range(2):
        for output in run["outputs"]:
            assert claim(client, run["run_id"], output["output_key"]).status_code == 200
            assert report(client, run["run_id"], output["output_key"], status="failed").status_code == 200
        assert finish(client, run["run_id"]).status_code == 200


def test_claim_attempts_are_capped(client):
    from app.flowforge.ledger import MAX_ATTEMPTS

    run = create_run(client).json()
    key = run["outputs"][0]["output_key"]
    for _ in range(MAX_ATTEMPTS):
        assert claim(client, run["run_id"], key).status_code == 200
        report(client, run["run_id"], key, status="failed")
    response = claim(client, run["run_id"], key)
    assert response.status_code == 409 and response.json()["error"]["code"] == "too_many_attempts"


def test_runs_kept_per_user_are_capped(client, monkeypatch):
    from app.flowforge import ledger

    monkeypatch.setattr(ledger, "MAX_RUNS_PER_USER", 3)
    ids = [create_run(client).json()["run_id"] for _ in range(5)]
    other = create_run(client, headers=OTHER).json()["run_id"]
    with engine().connect() as conn:
        kept = {r.run_id for r in conn.execute(select(runs.c.run_id).where(runs.c.user_id == USER["X-User-Id"]))}
        orphans = conn.execute(select(run_outputs.c.run_id).where(run_outputs.c.run_id.in_(ids[:2]))).all()
    assert kept == set(ids[2:])
    assert orphans == []
    assert client.get(f"/v1/runs/{other}", headers=OTHER).status_code == 200
