import pytest
from fastapi.testclient import TestClient

from app import llm, ratelimit, safety, store
from app.config import get_settings

ORIGIN = "https://localhost:5241"


def _clear_caches() -> None:
    ratelimit.reset()
    get_settings.cache_clear()
    store._engine_for.cache_clear()
    safety._load_blocklist.cache_clear()
    llm._provider_for.cache_clear()


@pytest.fixture
def make_client(tmp_path, monkeypatch):
    """Build a TestClient with env overrides, e.g. make_client(DAILY_QUOTA="2")."""
    clients = []

    def _make(**env: str) -> TestClient:
        base = {
            "LLM_PROVIDER": "mock",
            "DATABASE_URL": f"sqlite:///{tmp_path}/test.db",
            "ALLOWED_ORIGINS": ORIGIN,
            "DAILY_QUOTA": "50",
            "REVIEWER_UNLIMITED": "",
            "SAFETY_CLASSIFIER": "off",
            "OPENAI_API_KEY": "",
            "ANTHROPIC_API_KEY": "",
            "GEMINI_API_KEY": "",
            "ENVIRONMENT": "test",
        }
        for key, value in {**base, **env}.items():
            monkeypatch.setenv(key, value)
        _clear_caches()
        from app.main import create_app

        client = TestClient(create_app())
        client.__enter__()
        clients.append(client)
        return client

    yield _make
    for client in clients:
        client.__exit__(None, None, None)
    _clear_caches()


@pytest.fixture
def client(make_client):
    return make_client()


USER = {"X-User-Id": "test-user-1"}
