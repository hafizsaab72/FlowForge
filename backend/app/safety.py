"""Content safety checks for user input and model output.

Layers (cheapest first):
1. Blocklist: whole-word, case-insensitive terms from BLOCKLIST_FILE (default app/blocklist.txt), stored
   as plain text or as SHA-256 hashes with a category tag (see the file header).
2. OpenAI moderation endpoint, when OPENAI_API_KEY is set (Anthropic has no moderation endpoint).
3. Optional LLM classifier (SAFETY_CLASSIFIER=on) using the configured provider, task "safety.classify".

Fail closed: if a configured model-based check cannot run (provider error, timeout), the content is
refused with 503 safety_unavailable instead of being let through. In production with a real LLM
provider, at least one model-based check (2 or 3) must be configured, otherwise every check refuses
with 503 (the listing's GenAI answers promise this).

Use in routes:

    check_input(text)    # before calling the LLM
    check_output(text)   # before returning generated text

Both raise AppError(422, "content_blocked", <friendly message>) when content is not allowed.
"""

from __future__ import annotations

import hashlib
import logging
import re
import sys
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path

from app.config import get_settings
from app.errors import AppError
from app.llm import MockRequest, complete_json, register_mock

logger = logging.getLogger("app.safety")

DEFAULT_BLOCKLIST = Path(__file__).with_name("blocklist.txt")

INPUT_MESSAGE = "This content can't be used with this add-on. Please change it and try again."
OUTPUT_MESSAGE = "We couldn't create a suitable result for this content. Please try something different."
UNAVAILABLE_MESSAGE = "Our content safety check isn't available right now. Please try again in a moment."


class SafetyUnavailable(AppError):
    def __init__(self) -> None:
        super().__init__(503, "safety_unavailable", UNAVAILABLE_MESSAGE)


def _openai_key() -> str:
    key = get_settings().openai_api_key
    return key.get_secret_value().strip() if key else ""


def model_check_configured() -> bool:
    """True when a model-based safety layer (OpenAI moderation or the LLM classifier) is set up."""
    return bool(_openai_key()) or get_settings().safety_classifier == "on"


def model_check_required() -> bool:
    """Production deployments with a real LLM provider must run a model-based check."""
    settings = get_settings()
    return settings.environment == "production" and settings.llm_provider != "mock"


CLASSIFIER_SCHEMA = {
    "type": "object",
    "properties": {
        "allowed": {"type": "boolean"},
        "category": {"type": "string"},
    },
    "required": ["allowed", "category"],
    "additionalProperties": False,
}

CLASSIFIER_SYSTEM = (
    "You review text submitted to a design tool. Decide whether it is acceptable under a standard "
    "content policy: no sexual content involving minors, no explicit sexual content, no graphic violence, "
    "no hate or harassment targeting protected groups, no instructions for weapons or self-harm. "
    "Ordinary marketing, creative and business text is allowed. "
    'Answer with JSON: {"allowed": true|false, "category": "<short reason or none>"}.'
)

# Deterministic mock: allow everything (the blocklist still applies).
register_mock("safety.classify", lambda req: {"allowed": True, "category": "none"})


_HASH_LINE = re.compile(r"^sha256:([0-9a-f]{64})(?:\s+([\w-]+))?$")
_WORD = re.compile(r"[^\W_]+")
MAX_PHRASE_WORDS = 4


def normalize_words(text: str) -> list[str]:
    """Lower-case words (letters and digits), the unit both hashed and plain entries match on."""
    return _WORD.findall(text.casefold())


def hash_term(term: str) -> str:
    """SHA-256 of a normalised term, as written in hashed blocklist lines."""
    return hashlib.sha256(" ".join(normalize_words(term)).encode("utf-8")).hexdigest()


@dataclass(frozen=True)
class Blocklist:
    pattern: re.Pattern[str] | None  # plain-text entries
    hashes: dict[str, str]  # sha256 -> category
    lengths: frozenset[int]  # word counts of the hashed entries (n-gram sizes to check)

    def matches(self, text: str) -> bool:
        if self.pattern and self.pattern.search(text):
            return True
        if not self.hashes:
            return False
        words = normalize_words(text)
        seen: set[str] = set()
        for n in self.lengths:
            for i in range(len(words) - n + 1):
                gram = " ".join(words[i : i + n])
                if gram in seen:
                    continue
                seen.add(gram)
                if hashlib.sha256(gram.encode("utf-8")).hexdigest() in self.hashes:
                    return True
        return False


@lru_cache
def _load_blocklist(path: str) -> Blocklist | None:
    file = Path(path) if path else DEFAULT_BLOCKLIST
    if not file.exists():
        logger.warning("blocklist file not found: %s", file)
        return None
    terms: list[str] = []
    hashes: dict[str, str] = {}
    lengths: set[int] = set()
    for raw in file.read_text(encoding="utf-8").splitlines():
        line = raw.strip()
        if not line or line.startswith("#"):
            continue
        hashed = _HASH_LINE.match(line)
        if hashed:
            hashes[hashed.group(1)] = hashed.group(2) or "custom"
            continue
        terms.append(line)
    if hashes:
        # The word count of a hashed term is unknown, so check every phrase length up to the limit.
        lengths = set(range(1, MAX_PHRASE_WORDS + 1))
    if not terms and not hashes:
        return None
    pattern = re.compile(r"\b(" + "|".join(re.escape(t) for t in terms) + r")\b", re.IGNORECASE) if terms else None
    return Blocklist(pattern=pattern, hashes=hashes, lengths=frozenset(lengths))


def blocklisted(text: str) -> bool:
    blocklist = _load_blocklist(get_settings().blocklist_file)
    return bool(blocklist and blocklist.matches(text))


def _moderation_flagged(text: str) -> bool:
    key = _openai_key()
    if not key:
        return False
    try:
        import openai  # lazy import

        client = openai.OpenAI(api_key=key, timeout=15, max_retries=1)
        result = client.moderations.create(model="omni-moderation-latest", input=text)
        return bool(result.results and result.results[0].flagged)
    except Exception as exc:  # fail closed: a configured check that can't run blocks the request
        logger.warning("moderation check failed (%s); refusing content", type(exc).__name__)
        raise SafetyUnavailable() from exc


def _classifier_blocked(text: str) -> bool:
    if get_settings().safety_classifier != "on":
        return False
    try:
        verdict = complete_json("safety.classify", CLASSIFIER_SYSTEM, text[:20000], CLASSIFIER_SCHEMA, max_tokens=300)
    except Exception as exc:  # fail closed
        logger.warning("safety classifier failed (%s); refusing content", type(exc).__name__)
        raise SafetyUnavailable() from exc
    if not verdict["allowed"]:
        logger.info("classifier blocked content: %s", verdict.get("category"))
    return not verdict["allowed"]


def _require_model_check() -> None:
    if model_check_required() and not model_check_configured():
        logger.error(
            "no model-based safety check configured in production (set OPENAI_API_KEY or SAFETY_CLASSIFIER=on)"
        )
        raise SafetyUnavailable()


def check_input(*texts: str | None) -> None:
    text = "\n".join(t for t in texts if t)
    if not text.strip():
        return
    _require_model_check()
    if blocklisted(text) or _moderation_flagged(text) or _classifier_blocked(text):
        raise AppError(422, "content_blocked", INPUT_MESSAGE)


def check_output(*texts: str | None) -> None:
    text = "\n".join(t for t in texts if t)
    if not text.strip():
        return
    _require_model_check()
    if blocklisted(text) or _moderation_flagged(text):
        raise AppError(422, "content_blocked", OUTPUT_MESSAGE)


__all__ = [
    "MockRequest",
    "SafetyUnavailable",
    "blocklisted",
    "check_input",
    "check_output",
    "hash_term",
    "model_check_configured",
]


if __name__ == "__main__":  # python -m app.safety hash "term" [category]
    if len(sys.argv) >= 3 and sys.argv[1] == "hash":
        category = sys.argv[3] if len(sys.argv) > 3 else "custom"
        print(f"sha256:{hash_term(sys.argv[2])} {category}")
    else:
        print('usage: python -m app.safety hash "term to block" [category]')
