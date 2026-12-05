import pytest

from app.errors import AppError
from app.safety import DEFAULT_BLOCKLIST, blocklisted, check_input, check_output, hash_term
from tests.conftest import USER


def test_blocklist_matches_whole_words_case_insensitive(client):
    assert blocklisted("this has SIEG HEIL inside")
    assert blocklisted("Sieg-heil!")  # punctuation between words is ignored
    assert not blocklisted("siege heils is a different phrase")


def test_shipped_blocklist_is_hashed_and_covers_the_starter_categories():
    lines = [line.strip() for line in DEFAULT_BLOCKLIST.read_text().splitlines()]
    entries = [line for line in lines if line and not line.startswith("#")]
    assert len(entries) >= 50
    assert all(line.startswith("sha256:") for line in entries), "keep the shipped list hashed"
    categories = {line.split()[1] for line in entries}
    assert categories == {"slur", "csam", "extremism"}


@pytest.mark.parametrize(
    "text",
    [
        "Summer Sale: 30% off everything",
        "Viernes negro: hasta 50% de descuento",  # "negro" is the colour black in es/pt/it
        "Le train est en retard",  # French "late"
        "Scunthorpe office opening",
        "A chink in the armour",
        "Spic and Span cleaning day",
        "Our killer feature: kill the noise",
        "Jetzt kaufen bei Lumina",
    ],
)
def test_shipped_blocklist_allows_ordinary_copy(client, text):
    assert not blocklisted(text)


def test_hashed_entries_match_phrases(make_client, tmp_path):
    custom = tmp_path / "block.txt"
    custom.write_text(f"sha256:{hash_term('zebra crossing')} custom\nplainword\n")
    make_client(BLOCKLIST_FILE=str(custom))
    assert blocklisted("Look at the ZEBRA, crossing!")
    assert blocklisted("a plainword here")
    assert not blocklisted("zebra crossings")


def test_check_input_raises_friendly_422(client):
    with pytest.raises(AppError) as info:
        check_input("sieg heil")
    assert info.value.status == 422
    assert info.value.code == "content_blocked"
    assert "add-on" in info.value.message


def test_check_output_allows_clean_text(client):
    check_output("A friendly caption")


def test_custom_blocklist_file(make_client, tmp_path):
    custom = tmp_path / "block.txt"
    custom.write_text("# comment\nzebra crossing\n")
    make_client(BLOCKLIST_FILE=str(custom))
    assert blocklisted("Look at the Zebra Crossing")
    assert not blocklisted("sieg heil")


def test_classifier_mock_allows_clean_text(make_client):
    make_client(SAFETY_CLASSIFIER="on")
    check_input("A summer sale poster")


def test_route_blocks_input(client):
    response = client.post("/v1/pipelines/plan", json={"prompt": "Spanish sieg heil"}, headers=USER)
    assert response.status_code == 422
    assert response.json()["error"]["code"] == "content_blocked"


# ---- Fail closed -------------------------------------------------------------


class _BrokenModeration:
    def __init__(self, *args, **kwargs):
        self.moderations = self

    def create(self, **kwargs):
        raise RuntimeError("moderation down")


def test_moderation_failure_fails_closed(make_client, monkeypatch):
    import openai

    make_client(OPENAI_API_KEY="sk-test")
    monkeypatch.setattr(openai, "OpenAI", _BrokenModeration)
    for check in (check_input, check_output):
        with pytest.raises(AppError) as info:
            check("A summer sale poster")
        assert info.value.status == 503
        assert info.value.code == "safety_unavailable"


def test_classifier_failure_fails_closed(make_client, monkeypatch):
    from app import safety

    make_client(SAFETY_CLASSIFIER="on")

    def boom(*args, **kwargs):
        raise RuntimeError("provider down")

    monkeypatch.setattr(safety, "complete_json", boom)
    with pytest.raises(AppError) as info:
        check_input("A summer sale poster")
    assert info.value.code == "safety_unavailable"


def test_production_without_model_check_refuses_ai_routes(make_client):
    client = make_client(ENVIRONMENT="production", LLM_PROVIDER="anthropic", ANTHROPIC_API_KEY="sk-ant-test")
    plan = client.post("/v1/pipelines/plan", json={"prompt": "Spanish version"}, headers=USER)
    assert plan.status_code == 503
    assert plan.json()["error"]["code"] == "safety_unavailable"
    translate = client.post(
        "/v1/translate", json={"locale": "es", "items": [{"id": "n1", "text": "Shop now", "role": "cta"}]}, headers=USER
    )
    assert translate.status_code == 503


def test_production_without_model_check_logs_error_at_startup(make_client, caplog):
    import logging

    with caplog.at_level(logging.ERROR, logger="app"):
        make_client(ENVIRONMENT="production", LLM_PROVIDER="anthropic", ANTHROPIC_API_KEY="sk-ant-test")
    assert "No model-based safety check is configured" in caplog.text


def test_production_with_classifier_may_check(make_client):
    from app.safety import model_check_configured, model_check_required

    make_client(ENVIRONMENT="production", LLM_PROVIDER="anthropic", SAFETY_CLASSIFIER="on")
    assert model_check_required() and model_check_configured()


def test_mock_provider_needs_no_model_check(make_client):
    from app.safety import model_check_required

    make_client(ENVIRONMENT="production", LLM_PROVIDER="mock")
    assert not model_check_required()
    check_input("A summer sale poster")
