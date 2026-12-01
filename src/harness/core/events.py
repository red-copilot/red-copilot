"""Immutable event envelope and trust rules for the core spine.

The event log is the only writer, so every append passes the same gate here:
a kind maps to a trust tier, and an agent-produced event can never be written
above the claim tier. That single rule is what stops a claim from becoming
evidence by being recorded.
"""

from __future__ import annotations

import hashlib
import json
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any, Mapping

SCHEMA_VERSION = "harness/core-event/v1"
GENESIS_HASH = "0" * 64
MAX_IDENTIFIER_CHARS = 256

CLAIM = "claim"
OBSERVATION = "observation"
EVIDENCE = "evidence"
VERDICT = "verdict"
CONTROL = "control"

TIERS = frozenset({CLAIM, OBSERVATION, EVIDENCE, VERDICT, CONTROL})

# Producers are metadata, not capability. The tier rule is the capability.
AGENT_PRODUCER = "agent"

KINDS = frozenset(
    {
        "run.opened",
        "run.terminal",
        "claim.recorded",
        "hint.recorded",
        "observation.recorded",
        "evidence.recorded",
        "verdict.recorded",
        "lease.issued",
        "action.intent",
        "action.admitted",
        "action.denied",
        "action.dispatched",
        "action.settled",
        "action.unknown",
        "action.reconciled",
        "budget.reserved",
        "budget.released",
        "budget.charged",
        "session.turn_started",
        "session.context_delivered",
    }
)

# Kinds whose producer is the untrusted side of the boundary. Everything not
# listed here is Harness control or an authorized observer.
_KIND_TIERS: dict[str, str] = {
    "action.intent": CLAIM,
    "claim.recorded": CLAIM,
}

_TIER_PREFIXES: tuple[tuple[str, str], ...] = (
    ("claim.", CLAIM),
    ("hint.", CONTROL),
    ("observation.", OBSERVATION),
    ("evidence.", EVIDENCE),
    ("verdict.", VERDICT),
)


class CoreError(RuntimeError):
    """Base class for core contract failures."""


class InvalidEvent(CoreError):
    """An event violates the envelope contract."""


class TrustViolation(CoreError):
    """An untrusted producer tried to write above the claim tier."""


class EventConflict(CoreError):
    """An event ID was reused with different immutable content."""


class EventCorruption(CoreError):
    """The persisted sequence or hash chain failed verification."""


def trust_tier(kind: str) -> str:
    """Return the trust tier a kind belongs to."""
    tier = _KIND_TIERS.get(kind)
    if tier is not None:
        return tier
    for prefix, candidate in _TIER_PREFIXES:
        if kind.startswith(prefix):
            return candidate
    return CONTROL


def is_agent_producer(producer: str) -> bool:
    """True for the agent and every agent-scoped sub-producer."""
    return producer == AGENT_PRODUCER or producer.startswith(f"{AGENT_PRODUCER}:")


def canonical_json(value: Any) -> str:
    """Stable JSON used for hashing and idempotency comparisons."""
    return json.dumps(
        value,
        sort_keys=True,
        separators=(",", ":"),
        ensure_ascii=False,
        allow_nan=False,
    )


def _require_identifier(value: str, field: str) -> str:
    if not isinstance(value, str) or not value or len(value) > MAX_IDENTIFIER_CHARS:
        raise InvalidEvent(f"{field} must be a non-empty string up to {MAX_IDENTIFIER_CHARS}")
    return value


def _optional_identifier(value: str | None, field: str) -> str | None:
    if value is None:
        return None
    return _require_identifier(value, field)


@dataclass(frozen=True, slots=True)
class NewEvent:
    """An untrusted append request, before the log assigns sequence and hash."""

    kind: str
    producer: str
    run_id: str
    payload: Mapping[str, Any]
    attempt_id: str | None = None
    causation_id: str | None = None
    correlation_id: str | None = None
    event_id: str | None = None
    occurred_at: str | None = None

    def normalized(self) -> NewEvent:
        if self.kind not in KINDS:
            raise InvalidEvent(f"unknown event kind: {self.kind!r}")
        producer = _require_identifier(self.producer, "producer")
        tier = trust_tier(self.kind)
        if is_agent_producer(producer) and tier != CLAIM:
            raise TrustViolation(
                f"agent producer {producer!r} cannot write {tier!r} event {self.kind!r}"
            )
        if not isinstance(self.payload, Mapping):
            raise InvalidEvent("payload must be a mapping")
        occurred_at = self.occurred_at or datetime.now(UTC).isoformat()
        return NewEvent(
            kind=self.kind,
            producer=producer,
            run_id=_require_identifier(self.run_id, "run_id"),
            payload=dict(self.payload),
            attempt_id=_optional_identifier(self.attempt_id, "attempt_id"),
            causation_id=_optional_identifier(self.causation_id, "causation_id"),
            correlation_id=_optional_identifier(self.correlation_id, "correlation_id"),
            event_id=_optional_identifier(self.event_id, "event_id"),
            occurred_at=occurred_at,
        )


@dataclass(frozen=True, slots=True)
class Event:
    """A persisted event. Every field except ``payload`` is immutable."""

    seq: int
    event_id: str
    run_id: str
    attempt_id: str | None
    producer: str
    trust_tier: str
    kind: str
    schema_version: str
    occurred_at: str
    causation_id: str | None
    correlation_id: str | None
    payload: dict[str, Any]
    content_hash: str
    prev_hash: str
    record_hash: str

    def as_dict(self) -> dict[str, Any]:
        return {
            "seq": self.seq,
            "event_id": self.event_id,
            "run_id": self.run_id,
            "attempt_id": self.attempt_id,
            "producer": self.producer,
            "trust_tier": self.trust_tier,
            "kind": self.kind,
            "schema_version": self.schema_version,
            "occurred_at": self.occurred_at,
            "causation_id": self.causation_id,
            "correlation_id": self.correlation_id,
            "payload": dict(self.payload),
            "content_hash": self.content_hash,
            "prev_hash": self.prev_hash,
            "record_hash": self.record_hash,
        }


def content_hash(event: NewEvent, *, event_id: str) -> str:
    """Hash of the immutable content, excluding sequence and chain position.

    ``occurred_at`` is metadata rather than content: two appends of the same
    event ID are the same event even though they were retried at different
    times, and that equality is what makes crash recovery idempotent.
    """
    body = {
        "event_id": event_id,
        "run_id": event.run_id,
        "attempt_id": event.attempt_id,
        "producer": event.producer,
        "trust_tier": trust_tier(event.kind),
        "kind": event.kind,
        "schema_version": SCHEMA_VERSION,
        "causation_id": event.causation_id,
        "correlation_id": event.correlation_id,
        "payload": event.payload,
    }
    return hashlib.sha256(canonical_json(body).encode("utf-8")).hexdigest()


def record_hash(prev_hash: str, content_digest: str) -> str:
    """Chain one record to its predecessor."""
    material = f"{prev_hash}:{content_digest}".encode()
    return hashlib.sha256(material).hexdigest()
