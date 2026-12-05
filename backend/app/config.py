"""Settings loaded from environment variables (and an optional .env file)."""

from functools import lru_cache
from typing import Literal

from pydantic import SecretStr
from pydantic_settings import BaseSettings, SettingsConfigDict

DEFAULT_MODELS = {
    "anthropic": "claude-sonnet-5-5",
    "openai": "gpt-5.5",
    # Comma-separated list: tried in order when a model is busy, missing or slow.
    "gemini": "gemini-3.5-flash-lite,gemini-3.1-flash-lite",
    "mock": "mock-1",
}


def _split(value: str) -> list[str]:
    return [item.strip() for item in value.split(",") if item.strip()]


class Settings(BaseSettings):
    model_config = SettingsConfigDict(env_file=(".env", "../.env"), extra="ignore")

    app_name: str = "flowforge-backend"
    environment: Literal["development", "production", "test"] = "development"

    # LLM
    llm_provider: Literal["anthropic", "openai", "gemini", "mock"] = "mock"
    llm_model: str = ""  # empty -> DEFAULT_MODELS[llm_provider]
    llm_effort: Literal["", "low", "medium", "high"] = ""  # empty -> provider default
    llm_timeout_seconds: float = 90.0
    anthropic_api_key: SecretStr | None = None
    openai_api_key: SecretStr | None = None
    gemini_api_key: SecretStr | None = None

    # HTTP
    allowed_origins: str = "https://localhost:5241,http://localhost:5250"
    max_upload_mb: float = 10.0

    # Storage and limits
    database_url: str = "sqlite:///./data/app.db"
    daily_quota: int = 50
    # Comma-separated X-User-Id values with unlimited quota (e.g. marketplace reviewers),
    # or "*" to disable quota for everyone (only while an add-on is in review).
    reviewer_unlimited: str = ""
    # Runs (and their output records) older than this many days are deleted. 0 keeps them forever.
    run_retention_days: int = 90
    # Per-user requests per minute on write endpoints that do not use the daily quota
    # (glossaries, palettes, saved pipelines, delete-my-data). 0 turns the guard off.
    rate_limit_per_minute: int = 60
    # Per-user run-ledger calls per minute (claim, result, finish: two per output page). 0 turns it off.
    run_rate_limit_per_minute: int = 600

    # Safety
    safety_classifier: Literal["on", "off"] = "off"
    blocklist_file: str = ""  # empty -> app/blocklist.txt

    @property
    def model(self) -> str:
        return self.llm_model or DEFAULT_MODELS[self.llm_provider]

    @property
    def origins(self) -> list[str]:
        return _split(self.allowed_origins)

    @property
    def reviewer_ids(self) -> set[str]:
        return set(_split(self.reviewer_unlimited))

    @property
    def max_upload_bytes(self) -> int:
        return int(self.max_upload_mb * 1024 * 1024)


@lru_cache
def get_settings() -> Settings:
    return Settings()
