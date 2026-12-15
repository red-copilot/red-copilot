"""TypeScript core engine compatibility adapter.

The core spine implementation lives in ``harness/core/*.mts`` and is bundled to
``harness/core/engine.mjs``. This module preserves the historical
``harness.core`` Python API for the remaining Python callers; every decision is
made by the TypeScript engine over a local JSON-lines pipe. The wrapper holds no
ledger, effect, evidence or stop-law logic of its own.
"""

from __future__ import annotations

from .ts_runtime import node_executable

import atexit
import json
import math
import subprocess
import threading
import time
from collections.abc import Iterable, Mapping
from dataclasses import dataclass
from enum import StrEnum
from pathlib import Path
from typing import Any

SCHEMA_VERSION = "harness/core-event/v1"
GENESIS_HASH = "0" * 64
CLAIM = "claim"
OBSERVATION = "observation"
EVIDENCE = "evidence"
VERDICT = "verdict"
CONTROL = "control"

DEFAULT_AUTHORIZED_PRODUCERS = frozenset({"harness.verifier", "harness.evaluator"})
VERIFIED = "verified"
REFUTED = "refuted"
INCONCLUSIVE = "inconclusive"
_ENGINE = Path(__file__).resolve().with_name("core") / "engine.mjs"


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


class InvalidTransition(CoreError):
    """An action or lease operation is not valid in its current state."""


class AdmissionDenied(CoreError):
    """An admission request was denied; carries the recorded reason."""

    def __init__(self, reason: str) -> None:
        super().__init__(reason)
        self.reason = reason


_ERROR_TYPES: dict[str, type[Exception]] = {
    "InvalidEvent": InvalidEvent,
    "TrustViolation": TrustViolation,
    "EventConflict": EventConflict,
    "EventCorruption": EventCorruption,
    "InvalidTransition": InvalidTransition,
    "AdmissionDenied": AdmissionDenied,
    "CoreError": CoreError,
    "ValueError": ValueError,
    "TypeError": TypeError,
    "KeyError": KeyError,
}


def _jsonable(value: Any) -> Any:
    if value is None or isinstance(value, (bool, int, str)):
        return value
    if isinstance(value, float):
        if math.isnan(value):
            return {"$float": "nan"}
        if math.isinf(value):
            return {"$float": "inf" if value > 0 else "-inf"}
        return value
    if isinstance(value, (list, tuple)):
        return [_jsonable(item) for item in value]
    if isinstance(value, Mapping):
        return {str(key): _jsonable(item) for key, item in value.items()}
    return str(value)


class _Rpc:
    def __init__(self) -> None:
        self._lock = threading.RLock()
        self._process: subprocess.Popen[str] | None = None
        self._next = 0

    def _start(self) -> subprocess.Popen[str]:
        if self._process is not None and self._process.poll() is None:
            return self._process
        node = node_executable()
        if node is None:
            raise CoreError("Node.js is required for harness.core")
        if not _ENGINE.is_file():
            raise CoreError("core engine bundle is missing; run npm run build")
        self._process = subprocess.Popen(
            [node, "--disable-warning=ExperimentalWarning", str(_ENGINE)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
            bufsize=1,
        )
        return self._process

    def call(self, op: str, args: Mapping[str, Any] | None = None) -> Any:
        with self._lock:
            process = self._start()
            assert process.stdin is not None and process.stdout is not None
            self._next += 1
            request = {
                "id": self._next,
                "op": op,
                "args": _jsonable(dict(args or {})),
            }
            payload = json.dumps(
                request, ensure_ascii=False, separators=(",", ":"), allow_nan=False
            )
            try:
                process.stdin.write(payload + "\n")
                process.stdin.flush()
            except (BrokenPipeError, OSError) as exc:
                raise CoreError("core engine unavailable") from exc
            line = process.stdout.readline()
            if not line:
                raise CoreError("core engine exited")
            response = json.loads(line)
            if not response.get("ok"):
                error = response.get("error") or {}
                error_type = _ERROR_TYPES.get(str(error.get("name")), CoreError)
                raise error_type(str(error.get("message", "core error")))
            return response.get("result")

    def close(self) -> None:
        with self._lock:
            process, self._process = self._process, None
        if process is None:
            return
        try:
            if process.stdin is not None:
                process.stdin.close()
            process.wait(timeout=2)
        except (OSError, subprocess.TimeoutExpired):
            process.kill()


_client = _Rpc()
atexit.register(_client.close)


def _amounts_from(value: Mapping[str, Any] | None) -> Amounts:
    data = value or {}
    return Amounts(
        tokens=float(data.get("tokens", 0.0)),
        model_calls=float(data.get("model_calls", 0.0)),
        tool_calls=float(data.get("tool_calls", 0.0)),
        cost_usd=float(data.get("cost_usd", 0.0)),
    )


def _wire_amounts(value: Any) -> Any:
    if isinstance(value, Amounts):
        return value.as_dict()
    return _jsonable(value)


@dataclass(frozen=True, slots=True)
class Amounts:
    tokens: float = 0.0
    model_calls: float = 0.0
    tool_calls: float = 0.0
    cost_usd: float = 0.0

    @classmethod
    def parse(cls, value: Mapping[str, Any] | None, field: str) -> Amounts:
        parsed = _client.call(
            "amounts.parse", {"value": _wire_amounts(value), "field": field}
        )
        return _amounts_from(parsed)

    @classmethod
    def parse_limits(cls, value: Mapping[str, Any] | None) -> Amounts:
        parsed = _client.call(
            "amounts.parse_limits", {"value": _wire_amounts(value)}
        )
        return _amounts_from(parsed)

    def as_dict(self) -> dict[str, float]:
        return {
            "tokens": self.tokens,
            "model_calls": self.model_calls,
            "tool_calls": self.tool_calls,
            "cost_usd": self.cost_usd,
        }

    def plus(self, other: Amounts) -> Amounts:
        result = _client.call(
            "amounts.op",
            {"method": "plus", "left": self.as_dict(), "right": other.as_dict()},
        )
        return _amounts_from(result)

    def minus(self, other: Amounts) -> Amounts:
        result = _client.call(
            "amounts.op",
            {"method": "minus", "left": self.as_dict(), "right": other.as_dict()},
        )
        return _amounts_from(result)

    def exceeds(self, limit: Amounts) -> str | None:
        return _client.call(
            "amounts.op",
            {"method": "exceeds", "left": self.as_dict(), "right": limit.as_dict()},
        )


ZERO = Amounts()


@dataclass(frozen=True, slots=True)
class Lease:
    lease_id: str
    attempt_id: str
    effects: frozenset[str]
    network: str
    expires_at: float

    def permits(self, effect: str, now: float) -> str | None:
        return _client.call(
            "lease.permits",
            {
                "lease": {
                    "lease_id": self.lease_id,
                    "attempt_id": self.attempt_id,
                    "effects": sorted(self.effects),
                    "network": self.network,
                    "expires_at": self.expires_at,
                },
                "effect": effect,
                "now": now,
            },
        )


def _lease_from(value: Mapping[str, Any]) -> Lease:
    return Lease(
        lease_id=str(value["lease_id"]),
        attempt_id=str(value["attempt_id"]),
        effects=frozenset(str(item) for item in value.get("effects", ())),
        network=str(value.get("network", "none")),
        expires_at=float(value.get("expires_at", 0.0)),
    )


@dataclass(frozen=True, slots=True)
class Admission:
    allowed: bool
    action_id: str | None
    reason: str
    reserved: Amounts


def _admission_from(value: Mapping[str, Any]) -> Admission:
    return Admission(
        allowed=bool(value["allowed"]),
        action_id=value.get("action_id"),
        reason=str(value.get("reason", "")),
        reserved=_amounts_from(value.get("reserved")),
    )


@dataclass(frozen=True, slots=True)
class ActionState:
    action_id: str
    effect: str
    digest: str
    lease_id: str
    attempt_id: str
    state: str
    reserved: Amounts
    charged: Amounts
    severity: str | None
    reason: str | None


def _action_from(value: Mapping[str, Any]) -> ActionState:
    return ActionState(
        action_id=str(value["action_id"]),
        effect=str(value["effect"]),
        digest=str(value["digest"]),
        lease_id=str(value["lease_id"]),
        attempt_id=str(value.get("attempt_id", "")),
        state=str(value["state"]),
        reserved=_amounts_from(value.get("reserved")),
        charged=_amounts_from(value.get("charged")),
        severity=value.get("severity"),
        reason=value.get("reason"),
    )


def intent_digest(effect: str, payload: Mapping[str, Any]) -> str:
    """Content identity of one intent computed by the TypeScript core."""
    return str(_client.call("intent_digest", {"effect": effect, "payload": payload}))


class SolverAction(StrEnum):
    CONTINUE = "continue"
    STOP = "stop"


@dataclass(frozen=True, slots=True)
class Bounds:
    remaining_budget_fraction: float = 1.0
    deadline_exceeded: bool = False
    cancelled: bool = False
    objective_closed: bool = False
    unsafe_unknown: bool = False
    consecutive_refusals: int = 0
    max_consecutive_refusals: int = 0


@dataclass(frozen=True, slots=True)
class Decision:
    action: SolverAction
    reason: str


def stop_decision(bounds: Bounds) -> Decision:
    """Total and deterministic; invalid input fails closed in the TS law."""
    result = _client.call(
        "law.stop",
        {
            "bounds": {
                "remaining_budget_fraction": bounds.remaining_budget_fraction,
                "deadline_exceeded": bounds.deadline_exceeded,
                "cancelled": bounds.cancelled,
                "objective_closed": bounds.objective_closed,
                "unsafe_unknown": bounds.unsafe_unknown,
                "consecutive_refusals": bounds.consecutive_refusals,
                "max_consecutive_refusals": bounds.max_consecutive_refusals,
            }
        },
    )
    return Decision(SolverAction(result["action"]), str(result["reason"]))


class VerdictStatus(StrEnum):
    VERIFIED = VERIFIED
    REFUTED = REFUTED
    INCONCLUSIVE = INCONCLUSIVE


@dataclass(frozen=True, slots=True)
class Claim:
    claim_id: str
    producer: str
    text: str

    @classmethod
    def from_payload(cls, payload: Mapping[str, Any]) -> Claim:
        return cls(
            claim_id=str(payload.get("claim_id", "")),
            producer=str(payload.get("producer", "")),
            text=str(payload.get("text", "")),
        )


@dataclass(frozen=True, slots=True)
class Observation:
    observation_id: str
    producer: str
    kind: str
    payload: Mapping[str, Any]

    @classmethod
    def from_payload(cls, payload: Mapping[str, Any]) -> Observation:
        raw = payload.get("payload", {})
        return cls(
            observation_id=str(payload.get("observation_id", "")),
            producer=str(payload.get("producer", "")),
            kind=str(payload.get("kind", "")),
            payload=dict(raw) if isinstance(raw, Mapping) else {"value": raw},
        )


@dataclass(frozen=True, slots=True)
class Evidence:
    evidence_id: str
    proposition: str
    observations: tuple[str, ...]
    producer: str
    supports: bool

    @classmethod
    def from_payload(cls, payload: Mapping[str, Any]) -> Evidence:
        raw = payload.get("observations", ())
        return cls(
            evidence_id=str(payload.get("evidence_id", "")),
            proposition=str(payload.get("proposition", "")),
            observations=tuple(str(item) for item in raw),
            producer=str(payload.get("producer", "")),
            supports=bool(payload.get("supports", False)),
        )


def _wire_evidence(item: Evidence) -> dict[str, Any]:
    return {
        "evidence_id": item.evidence_id,
        "proposition": item.proposition,
        "observations": list(item.observations),
        "producer": item.producer,
        "supports": item.supports,
    }


def _wire_observation(item: Observation) -> dict[str, Any]:
    return {
        "observation_id": item.observation_id,
        "producer": item.producer,
        "kind": item.kind,
        "payload": _jsonable(item.payload),
    }


def _wire_verdict(item: Verdict) -> dict[str, Any]:
    return {
        "verdict_id": item.verdict_id,
        "proposition": item.proposition,
        "status": str(item.status),
        "evidence": list(item.evidence),
        "authority": item.authority,
        "reason": item.reason,
    }


def _verdict_from(value: Mapping[str, Any]) -> Verdict:
    try:
        status = VerdictStatus(str(value.get("status", INCONCLUSIVE)))
    except ValueError:
        status = VerdictStatus.INCONCLUSIVE
    return Verdict(
        verdict_id=str(value.get("verdict_id", "")),
        proposition=str(value.get("proposition", "")),
        status=status,
        evidence=tuple(str(item) for item in value.get("evidence", ())),
        authority=str(value.get("authority", "")),
        reason=str(value.get("reason", "")),
    )


@dataclass(frozen=True, slots=True)
class Verdict:
    verdict_id: str
    proposition: str
    status: VerdictStatus
    evidence: tuple[str, ...]
    authority: str
    reason: str

    def as_payload(self) -> dict[str, Any]:
        return {
            "verdict_id": self.verdict_id,
            "proposition": self.proposition,
            "status": str(self.status),
            "evidence": list(self.evidence),
            "authority": self.authority,
            "reason": self.reason,
        }

    @classmethod
    def from_payload(cls, payload: Mapping[str, Any]) -> Verdict:
        try:
            status = VerdictStatus(str(payload.get("status", INCONCLUSIVE)))
        except ValueError:
            status = VerdictStatus.INCONCLUSIVE
        return cls(
            verdict_id=str(payload.get("verdict_id", "")),
            proposition=str(payload.get("proposition", "")),
            status=status,
            evidence=tuple(str(item) for item in payload.get("evidence", ())),
            authority=str(payload.get("authority", "")),
            reason=str(payload.get("reason", "")),
        )


class VerdictAuthority:
    """The only object allowed to construct a verdict; logic runs in TS."""

    def __init__(
        self,
        authority_id: str,
        *,
        producers: Iterable[str] = DEFAULT_AUTHORIZED_PRODUCERS,
    ) -> None:
        checked = _client.call(
            "authority.check",
            {"authority_id": authority_id, "producers": list(producers)},
        )
        self.authority_id = str(checked["authority_id"])
        self.producers = frozenset(str(item) for item in checked["producers"])

    def decide(
        self,
        proposition: str,
        evidence: Iterable[Evidence],
        observations: Mapping[str, Observation],
    ) -> Verdict:
        result = _client.call(
            "authority.decide",
            {
                "authority_id": self.authority_id,
                "producers": sorted(self.producers),
                "proposition": proposition,
                "evidence": [_wire_evidence(item) for item in evidence],
                "observations": {
                    str(key): _wire_observation(value)
                    for key, value in observations.items()
                },
            },
        )
        return _verdict_from(result)


@dataclass(frozen=True, slots=True)
class NewEvent:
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
        result = _client.call("newevent.normalize", {"event": _wire_new_event(self)})
        return NewEvent(
            kind=str(result["kind"]),
            producer=str(result["producer"]),
            run_id=str(result["run_id"]),
            payload=dict(result["payload"]),
            attempt_id=result.get("attempt_id"),
            causation_id=result.get("causation_id"),
            correlation_id=result.get("correlation_id"),
            event_id=result.get("event_id"),
            occurred_at=result.get("occurred_at"),
        )


def _wire_new_event(event: NewEvent) -> dict[str, Any]:
    return {
        "kind": event.kind,
        "producer": event.producer,
        "run_id": event.run_id,
        "payload": _jsonable(event.payload),
        "attempt_id": event.attempt_id,
        "causation_id": event.causation_id,
        "correlation_id": event.correlation_id,
        "event_id": event.event_id,
        "occurred_at": event.occurred_at,
    }


@dataclass(frozen=True, slots=True)
class Event:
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


def _wire_event(event: Event) -> dict[str, Any]:
    return {
        "seq": event.seq,
        "event_id": event.event_id,
        "run_id": event.run_id,
        "attempt_id": event.attempt_id,
        "producer": event.producer,
        "trust_tier": event.trust_tier,
        "kind": event.kind,
        "schema_version": event.schema_version,
        "occurred_at": event.occurred_at,
        "causation_id": event.causation_id,
        "correlation_id": event.correlation_id,
        "payload": _jsonable(event.payload),
        "content_hash": event.content_hash,
        "prev_hash": event.prev_hash,
        "record_hash": event.record_hash,
    }


def _event_from(value: Mapping[str, Any]) -> Event:
    return Event(
        seq=int(value["seq"]),
        event_id=str(value["event_id"]),
        run_id=str(value["run_id"]),
        attempt_id=value.get("attempt_id"),
        producer=str(value["producer"]),
        trust_tier=str(value["trust_tier"]),
        kind=str(value["kind"]),
        schema_version=str(value["schema_version"]),
        occurred_at=str(value["occurred_at"]),
        causation_id=value.get("causation_id"),
        correlation_id=value.get("correlation_id"),
        payload=dict(value.get("payload", {})),
        content_hash=str(value["content_hash"]),
        prev_hash=str(value["prev_hash"]),
        record_hash=str(value["record_hash"]),
    )


class EventLog:
    """Run-scoped append-only store backed by the TypeScript core engine."""

    def __init__(self, path: Path | str, *, run_id: str, read_only: bool = False) -> None:
        self.path = Path(path)
        self.run_id = run_id
        self._handle: int | None = None
        handle = _client.call(
            "log.open",
            {"path": str(self.path), "run_id": run_id, "read_only": read_only},
        )
        self._handle = int(handle["log_id"])

    def _id(self) -> int:
        if self._handle is None:
            raise CoreError("event log is closed")
        return self._handle

    def append(self, event: NewEvent) -> Event:
        result = _client.call(
            "log.append",
            {"log_id": self._id(), "event": _wire_new_event(event)},
        )
        return _event_from(result)

    def append_batch(self, events: Iterable[NewEvent]) -> tuple[Event, ...]:
        wire = [_wire_new_event(event) for event in events]
        result = _client.call(
            "log.append_batch", {"log_id": self._id(), "events": wire}
        )
        return tuple(_event_from(item) for item in result)

    def records(self, *, since_seq: int = 0, limit: int = -1) -> tuple[Event, ...]:
        result = _client.call(
            "log.records",
            {"log_id": self._id(), "since_seq": since_seq, "limit": limit},
        )
        return tuple(_event_from(item) for item in result)

    def latest_verdict(self) -> Event | None:
        result = _client.call("log.latest_verdict", {"log_id": self._id()})
        return None if result is None else _event_from(result)

    def head(self) -> tuple[int, str]:
        result = _client.call("log.head", {"log_id": self._id()})
        return int(result[0]), str(result[1])

    def verify(self, records: Iterable[Event] | None = None) -> None:
        args: dict[str, Any] = {"log_id": self._id()}
        if records is not None:
            args["records"] = [_wire_event(event) for event in records]
        _client.call("log.verify", args)

    def close(self) -> None:
        handle, self._handle = self._handle, None
        if handle is not None:
            _client.call("log.close", {"log_id": handle})


class Effects:
    """Action authority adapter; state and transitions live in TypeScript."""

    def __init__(
        self,
        log: EventLog,
        *,
        limits: Mapping[str, Any] | None = None,
        now: Any = None,
    ) -> None:
        self.log = log
        self.run_id = log.run_id
        self._now = now if now is not None else time.time
        result = _client.call(
            "effects.create",
            {"log_id": log._id(), "limits": _wire_amounts(limits)},
        )
        self._handle = int(result["effects_id"])
        self.limits = _amounts_from(result["limits"])

    @property
    def reserved(self) -> Amounts:
        return _amounts_from(
            _client.call("effects.reserved", {"effects_id": self._handle})
        )

    @property
    def charged(self) -> Amounts:
        return _amounts_from(
            _client.call("effects.charged", {"effects_id": self._handle})
        )

    def action(self, action_id: str) -> ActionState:
        return _action_from(
            _client.call(
                "effects.action",
                {"effects_id": self._handle, "action_id": action_id},
            )
        )

    def actions(self) -> tuple[ActionState, ...]:
        result = _client.call("effects.actions", {"effects_id": self._handle})
        return tuple(_action_from(item) for item in result)

    def in_flight(self) -> tuple[ActionState, ...]:
        result = _client.call("effects.in_flight", {"effects_id": self._handle})
        return tuple(_action_from(item) for item in result)

    def unsafe_unknown(self) -> tuple[ActionState, ...]:
        result = _client.call(
            "effects.unsafe_unknown", {"effects_id": self._handle}
        )
        return tuple(_action_from(item) for item in result)

    def remaining(self) -> Amounts:
        return _amounts_from(
            _client.call("effects.remaining", {"effects_id": self._handle})
        )

    def remaining_fraction(self) -> float:
        return float(
            _client.call(
                "effects.remaining_fraction", {"effects_id": self._handle}
            )
        )

    def issue_lease(
        self,
        attempt_id: str,
        *,
        effects: tuple[str, ...] | list[str] = ("*",),
        network: str = "none",
        ttl_seconds: float = 3600.0,
        lease_id: str | None = None,
    ) -> Lease:
        result = _client.call(
            "effects.issue_lease",
            {
                "effects_id": self._handle,
                "attempt_id": attempt_id,
                "effects": list(effects),
                "network": network,
                "ttl_seconds": ttl_seconds,
                "lease_id": lease_id,
                "now": self._now(),
            },
        )
        return _lease_from(result)

    def admit(
        self,
        lease_id: str,
        *,
        effect: str,
        payload: Mapping[str, Any] | None = None,
        requested: Mapping[str, Any] | Amounts | None = None,
        event_id: str | None = None,
    ) -> Admission:
        result = _client.call(
            "effects.admit",
            {
                "effects_id": self._handle,
                "lease_id": lease_id,
                "effect": effect,
                "payload": _jsonable(payload) if payload is not None else None,
                "requested": _wire_amounts(requested),
                "event_id": event_id,
                "now": self._now(),
            },
        )
        return _admission_from(result)

    def mark_dispatched(self, action_id: str) -> None:
        _client.call(
            "effects.mark_dispatched",
            {"effects_id": self._handle, "action_id": action_id},
        )

    def settle(self, action_id: str, actual: Mapping[str, Any] | Amounts | None = None) -> None:
        _client.call(
            "effects.settle",
            {
                "effects_id": self._handle,
                "action_id": action_id,
                "actual": _wire_amounts(actual),
            },
        )

    def mark_unknown(
        self, action_id: str, reason: str, *, severity: str = "benign"
    ) -> ActionState:
        result = _client.call(
            "effects.mark_unknown",
            {
                "effects_id": self._handle,
                "action_id": action_id,
                "reason": reason,
                "severity": severity,
            },
        )
        return _action_from(result)

    def reconcile(
        self,
        action_id: str,
        *,
        outcome: str,
        actual: Mapping[str, Any] | Amounts | None = None,
    ) -> None:
        _client.call(
            "effects.reconcile",
            {
                "effects_id": self._handle,
                "action_id": action_id,
                "outcome": outcome,
                "actual": _wire_amounts(actual),
            },
        )

    def charge(self, usage: Mapping[str, Any] | Amounts, *, claim: NewEvent | None = None) -> None:
        _client.call(
            "effects.charge",
            {
                "effects_id": self._handle,
                "usage": _wire_amounts(usage),
                "claim": None if claim is None else _wire_new_event(claim),
            },
        )

    def recover_pending(self, *, reason: str = "crash_recovery") -> tuple[str, ...]:
        result = _client.call(
            "effects.recover_pending",
            {"effects_id": self._handle, "reason": reason},
        )
        return tuple(str(item) for item in result)


@dataclass(frozen=True, slots=True)
class ObservationMessage:
    type: str
    data: dict[str, Any]


@dataclass(frozen=True, slots=True)
class RunResult:
    run_id: str
    reason: str
    view: RunView
    processed_events: int
    recovered_unknown: tuple[str, ...]


@dataclass(frozen=True, slots=True)
class RunView:
    run_id: str
    claims: tuple[Claim, ...]
    observations: tuple[Observation, ...]
    evidence: tuple[Evidence, ...]
    verdict: Verdict | None
    actions: tuple[ActionState, ...]
    limits: Amounts
    reserved: Amounts
    charged: Amounts
    terminal_reason: str | None
    event_count: int

    def objective_closed(self) -> bool:
        return bool(
            _client.call(
                "view.method",
                {"method": "objective_closed", "view": _wire_view(self)},
            )
        )

    def open_unknown(self) -> tuple[ActionState, ...]:
        result = _client.call(
            "view.method", {"method": "open_unknown", "view": _wire_view(self)}
        )
        return tuple(_action_from(item) for item in result)

    def remaining_fraction(self) -> float:
        return float(
            _client.call(
                "view.method",
                {"method": "remaining_fraction", "view": _wire_view(self)},
            )
        )

    def context(self, *, max_chars: int = 8000) -> str:
        return str(
            _client.call(
                "view.method",
                {
                    "method": "context",
                    "view": _wire_view(self),
                    "max_chars": max_chars,
                },
            )
        )


def _wire_view(view: RunView) -> dict[str, Any]:
    return {
        "run_id": view.run_id,
        "claims": [
            {"claim_id": c.claim_id, "producer": c.producer, "text": c.text}
            for c in view.claims
        ],
        "observations": [_wire_observation(item) for item in view.observations],
        "evidence": [_wire_evidence(item) for item in view.evidence],
        "verdict": None if view.verdict is None else _wire_verdict(view.verdict),
        "actions": [
            {
                "action_id": item.action_id,
                "effect": item.effect,
                "digest": item.digest,
                "lease_id": item.lease_id,
                "attempt_id": item.attempt_id,
                "state": item.state,
                "reserved": item.reserved.as_dict(),
                "charged": item.charged.as_dict(),
                "severity": item.severity,
                "reason": item.reason,
            }
            for item in view.actions
        ],
        "limits": view.limits.as_dict(),
        "reserved": view.reserved.as_dict(),
        "charged": view.charged.as_dict(),
        "terminal_reason": view.terminal_reason,
        "event_count": view.event_count,
    }


def _view_from(value: Mapping[str, Any]) -> RunView:
    verdict = value.get("verdict")
    return RunView(
        run_id=str(value["run_id"]),
        claims=tuple(
            Claim.from_payload(item) for item in value.get("claims", ())
        ),
        observations=tuple(
            Observation.from_payload(item) for item in value.get("observations", ())
        ),
        evidence=tuple(
            Evidence.from_payload(item) for item in value.get("evidence", ())
        ),
        verdict=None if verdict is None else _verdict_from(verdict),
        actions=tuple(ActionState(
            action_id=str(item["action_id"]),
            effect=str(item["effect"]),
            digest=str(item["digest"]),
            lease_id=str(item["lease_id"]),
            attempt_id=str(item.get("attempt_id", "")),
            state=str(item["state"]),
            reserved=_amounts_from(item.get("reserved")),
            charged=_amounts_from(item.get("charged")),
            severity=item.get("severity"),
            reason=item.get("reason"),
        ) for item in value.get("actions", ())),
        limits=_amounts_from(value.get("limits")),
        reserved=_amounts_from(value.get("reserved")),
        charged=_amounts_from(value.get("charged")),
        terminal_reason=value.get("terminal_reason"),
        event_count=int(value.get("event_count", 0)),
    )


class CoreLoop:
    """One run, one log, one authority, one stop law driven by TypeScript."""

    def __init__(
        self,
        *,
        log: EventLog,
        effects: Effects,
        run_id: str | None = None,
        authority: VerdictAuthority | None = None,
        objective: str | None = None,
        lease_id: str | None = None,
        wall_time: float | None = None,
        context_chars: int = 8000,
        max_consecutive_refusals: int = 0,
        clock: Any = None,
        cancel: Any = None,
    ) -> None:
        self.log = log
        self.effects = effects
        self.run_id = run_id or log.run_id
        self.authority = authority
        self.objective = objective
        self.wall_time = wall_time
        self.context_chars = context_chars
        self.max_consecutive_refusals = max_consecutive_refusals
        self.clock = clock if clock is not None else time.monotonic
        self.cancel = cancel
        self._started = self.clock()
        self.lease_id = lease_id
        self._processed = 0
        self._recovered: tuple[str, ...] = ()
        self._delivered = 0
        self._turn_boundary = False
        authority_wire = (
            None
            if authority is None
            else {
                "authority_id": authority.authority_id,
                "producers": sorted(authority.producers),
            }
        )
        result = _client.call(
            "loop.create",
            {
                "log_id": log._id(),
                "effects_id": effects._handle,
                "run_id": self.run_id,
                "authority": authority_wire,
                "objective": objective,
                "lease_id": lease_id,
                "wall_time": wall_time,
                "context_chars": context_chars,
                "max_consecutive_refusals": max_consecutive_refusals,
                "started": self._started,
            },
        )
        self._handle = int(result["loop_id"])

    def open(self) -> tuple[str, ...]:
        now = self.clock()
        result = _client.call(
            "loop.open",
            {
                "loop_id": self._handle,
                "now": now,
                "effects_now": self.effects._now(),
            },
        )
        self._started = now
        self.lease_id = result["lease_id"]
        self._recovered = tuple(str(item) for item in result["recovered"])
        return self._recovered

    def ingest(self, raw: Any) -> str | None:
        event_type = str(getattr(raw, "type", ""))
        data = getattr(raw, "data", None)
        if not event_type or not isinstance(data, Mapping):
            return None
        event_id = getattr(raw, "event_id", None)
        result = _client.call(
            "loop.ingest",
            {
                "loop_id": self._handle,
                "event": {
                    "type": event_type,
                    "data": _jsonable(data),
                    "event_id": event_id,
                },
                "now": self.effects._now(),
            },
        )
        self._turn_boundary = bool(result["turn_boundary"])
        denial = result.get("denial")
        return None if denial is None else str(denial)

    def decision(self) -> Decision:
        cancelled = bool(self.cancel()) if self.cancel is not None else False
        result = _client.call(
            "loop.decision",
            {
                "loop_id": self._handle,
                "now": self.clock(),
                "cancelled": cancelled,
            },
        )
        return Decision(SolverAction(result["action"]), str(result["reason"]))

    def view(self) -> RunView:
        return _view_from(_client.call("loop.view", {"loop_id": self._handle}))

    def terminate(self, reason: str) -> RunResult:
        view = _view_from(
            _client.call(
                "loop.terminate",
                {"loop_id": self._handle, "reason": reason},
            )
        )
        return RunResult(
            self.run_id, reason, view, self._processed, self._recovered
        )

    def _terminate(self, reason: str) -> None:
        _client.call(
            "loop.terminate", {"loop_id": self._handle, "reason": reason}
        )

    def deliver(self, session: Any) -> Any:
        return self._deliver(session)

    async def _deliver(self, session: Any, view: RunView | None = None) -> None:
        del view
        prepared = _client.call(
            "loop.deliver_prepare", {"loop_id": self._handle}
        )
        message = prepared["message"]
        await session.observe(
            ObservationMessage(
                type=str(message["type"]), data=dict(message["data"])
            )
        )
        self._delivered += 1
        _client.call(
            "loop.deliver_commit",
            {"loop_id": self._handle, "revision": int(prepared["revision"])},
        )

    async def run(self, session: Any) -> RunResult:
        view = self.view()
        if view.terminal_reason is not None:
            return RunResult(self.run_id, view.terminal_reason, view, 0, ())
        recovered = self.open()
        self._recovered = recovered
        self._processed = 0
        reason = "session_ended"
        try:
            async for raw in session.events():
                self._processed += 1
                denial = self.ingest(raw)
                if denial is not None or self._turn_boundary:
                    await self._deliver(session, self.view())
                self._turn_boundary = False
                decision = self.decision()
                if decision.action is SolverAction.STOP:
                    reason = decision.reason
                    break
        except BaseException:
            self._terminate("harness_error")
            await session.close("harness_error")
            raise
        result = self.terminate(reason)
        await session.close(reason)
        return result

    def operator_hint(self, text: str, *, hint_id: str) -> None:
        _client.call(
            "loop.operator_hint",
            {"loop_id": self._handle, "text": text, "hint_id": hint_id},
        )

    def record_observation(
        self,
        *,
        observation_id: str,
        producer: str,
        kind: str,
        payload: Mapping[str, Any],
    ) -> None:
        _client.call(
            "loop.record_observation",
            {
                "loop_id": self._handle,
                "observation_id": observation_id,
                "producer": producer,
                "kind": kind,
                "payload": _jsonable(payload),
            },
        )

    def record_evidence(
        self,
        *,
        evidence_id: str,
        proposition: str,
        observations: tuple[str, ...],
        producer: str,
        supports: bool,
    ) -> None:
        _client.call(
            "loop.record_evidence",
            {
                "loop_id": self._handle,
                "evidence_id": evidence_id,
                "proposition": proposition,
                "observations": list(observations),
                "producer": producer,
                "supports": supports,
            },
        )

    def record_verdict(self, verdict: Verdict) -> None:
        _client.call(
            "loop.record_verdict",
            {"loop_id": self._handle, "verdict": _wire_verdict(verdict)},
        )


def trust_tier(kind: str) -> str:
    return str(_client.call("trust_tier", {"kind": kind}))


__all__ = [
    "CLAIM",
    "CONTROL",
    "CoreError",
    "CoreLoop",
    "EVIDENCE",
    "GENESIS_HASH",
    "OBSERVATION",
    "SCHEMA_VERSION",
    "VERDICT",
    "ZERO",
    "ActionState",
    "Admission",
    "AdmissionDenied",
    "Amounts",
    "Bounds",
    "Claim",
    "Decision",
    "Event",
    "EventConflict",
    "EventCorruption",
    "EventLog",
    "Evidence",
    "Effects",
    "InvalidEvent",
    "InvalidTransition",
    "Lease",
    "NewEvent",
    "Observation",
    "ObservationMessage",
    "RunResult",
    "RunView",
    "SolverAction",
    "TrustViolation",
    "Verdict",
    "VerdictAuthority",
    "VerdictStatus",
    "build_view",
    "intent_digest",
    "stop_decision",
]

# Preserve historical submodule import paths for remaining Python callers.
def _install_compat_submodules() -> None:
    import sys
    import types

    def module(name: str, **attrs: Any) -> None:
        created = types.ModuleType(f"harness.core.{name}")
        for key, value in attrs.items():
            setattr(created, key, value)
        sys.modules[f"harness.core.{name}"] = created

    module("events", NewEvent=NewEvent, Event=Event, InvalidEvent=InvalidEvent,
           TrustViolation=TrustViolation, EventConflict=EventConflict,
           EventCorruption=EventCorruption, CoreError=CoreError,
           SCHEMA_VERSION=SCHEMA_VERSION, GENESIS_HASH=GENESIS_HASH)
    module("law", Bounds=Bounds, Decision=Decision, SolverAction=SolverAction,
           stop_decision=stop_decision)
    module("evidence", Claim=Claim, Observation=Observation, Evidence=Evidence,
           Verdict=Verdict, VerdictAuthority=VerdictAuthority,
           VerdictStatus=VerdictStatus)
    module("effect", ZERO=ZERO, ActionState=ActionState, Admission=Admission,
           Amounts=Amounts, Effects=Effects, InvalidTransition=InvalidTransition,
           Lease=Lease, intent_digest=intent_digest)
    module("log", EventLog=EventLog)
    module("loop", CoreLoop=CoreLoop, ObservationMessage=ObservationMessage,
           RunResult=RunResult)
    module("view", RunView=RunView, build_view=build_view)


def build_view(records: Iterable[Event], *, effects: Effects, run_id: str | None = None) -> RunView:
    return _view_from(
        _client.call(
            "view.build",
            {
                "records": [_wire_event(event) for event in records],
                "effects_id": effects._handle,
                "run_id": run_id,
            },
        )
    )


_install_compat_submodules()
