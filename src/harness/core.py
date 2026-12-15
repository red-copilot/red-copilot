"""TypeScript core engine compatibility adapter (decisions live in ``core/*.mts``)."""
from __future__ import annotations
import math
import time
from collections.abc import Iterable, Mapping
from dataclasses import dataclass, fields, is_dataclass
from enum import StrEnum
from pathlib import Path
from typing import Any
from .ts_runtime import RpcClient
SCHEMA_VERSION = "harness/core-event/v1"
GENESIS_HASH = "0" * 64
CLAIM, OBSERVATION, EVIDENCE, VERDICT, CONTROL = (
    "claim", "observation", "evidence", "verdict", "control",
)
DEFAULT_AUTHORIZED_PRODUCERS = frozenset({"harness.verifier", "harness.evaluator"})
VERIFIED, REFUTED, INCONCLUSIVE = "verified", "refuted", "inconclusive"
_ENGINE = Path(__file__).resolve().with_name("core") / "engine.mjs"
class CoreError(RuntimeError):
    pass
class InvalidEvent(CoreError):
    pass
class TrustViolation(CoreError):
    pass
class EventConflict(CoreError):
    pass
class EventCorruption(CoreError):
    pass
class InvalidTransition(CoreError):
    pass
class AdmissionDenied(CoreError):
    def __init__(self, reason: str) -> None:
        super().__init__(reason)
        self.reason = reason
_ERROR_TYPES: dict[str, type[Exception]] = {
    "InvalidEvent": InvalidEvent, "TrustViolation": TrustViolation,
    "EventConflict": EventConflict, "EventCorruption": EventCorruption,
    "InvalidTransition": InvalidTransition, "AdmissionDenied": AdmissionDenied,
    "CoreError": CoreError, "ValueError": ValueError, "TypeError": TypeError,
    "KeyError": KeyError,
}
def _jsonable(value: Any) -> Any:
    """Recursively encode Python values (including dataclasses) for the TS wire."""
    if isinstance(value, StrEnum):
        return str(value)
    if is_dataclass(value) and not isinstance(value, type):
        return {item.name: _jsonable(getattr(value, item.name)) for item in fields(value)}
    if isinstance(value, float):
        if math.isnan(value):
            return {"$float": "nan"}
        if math.isinf(value):
            return {"$float": "inf" if value > 0 else "-inf"}
        return value
    if isinstance(value, Mapping):
        return {str(key): _jsonable(item) for key, item in value.items()}
    if isinstance(value, (frozenset, set)):
        return sorted(_jsonable(item) for item in value)
    if isinstance(value, (list, tuple)):
        return [_jsonable(item) for item in value]
    return value if value is None or isinstance(value, (bool, int, str)) else str(value)
def _jsonable_request(args: dict[str, Any]) -> dict[str, Any]:
    result = _jsonable(dict(args))
    return result if isinstance(result, dict) else {}
_client = RpcClient(
    _ENGINE, label="harness.core", errors=_ERROR_TYPES, transform=_jsonable_request,
    engine_error=CoreError,
)
_call = _client.call
def _amounts_from(value: Mapping[str, Any] | None) -> Amounts:
    data = value or {}
    keys = ("tokens", "model_calls", "tool_calls", "cost_usd")
    return Amounts(*(float(data.get(key, 0.0)) for key in keys))
def _wire_amounts(value: Any) -> Any:
    return value.as_dict() if isinstance(value, Amounts) else _jsonable(value)
@dataclass(frozen=True, slots=True)
class Amounts:
    tokens: float = 0.0
    model_calls: float = 0.0
    tool_calls: float = 0.0
    cost_usd: float = 0.0
    @classmethod
    def parse(cls, value: Mapping[str, Any] | None, field: str) -> Amounts:
        return _amounts_from(_call("amounts.parse", {"value": _wire_amounts(value), "field": field}))
    @classmethod
    def parse_limits(cls, value: Mapping[str, Any] | None) -> Amounts:
        return _amounts_from(_call("amounts.parse_limits", {"value": _wire_amounts(value)}))
    def as_dict(self) -> dict[str, float]:
        return {f.name: getattr(self, f.name) for f in fields(self)}
    def _op(self, method: str, other: Amounts) -> Any:
        return _call("amounts.op", {"method": method, "left": self.as_dict(), "right": other.as_dict()})
    def plus(self, other: Amounts) -> Amounts: return _amounts_from(self._op("plus", other))
    def minus(self, other: Amounts) -> Amounts: return _amounts_from(self._op("minus", other))
    def exceeds(self, limit: Amounts) -> str | None: return self._op("exceeds", limit)
ZERO = Amounts()
@dataclass(frozen=True, slots=True)
class Lease:
    lease_id: str
    attempt_id: str
    effects: frozenset[str]
    network: str
    expires_at: float
    def permits(self, effect: str, now: float) -> str | None:
        return _call("lease.permits", {"lease": _jsonable(self), "effect": effect, "now": now})
def _lease_from(value: Mapping[str, Any]) -> Lease:
    return Lease(str(value["lease_id"]), str(value["attempt_id"]),
                 frozenset(str(i) for i in value.get("effects", ())),
                 str(value.get("network", "none")), float(value.get("expires_at", 0.0)))
@dataclass(frozen=True, slots=True)
class Admission:
    allowed: bool
    action_id: str | None
    reason: str
    reserved: Amounts
def _admission_from(value: Mapping[str, Any]) -> Admission:
    return Admission(bool(value["allowed"]), value.get("action_id"),
                     str(value.get("reason", "")), _amounts_from(value.get("reserved")))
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
        str(value["action_id"]), str(value["effect"]), str(value["digest"]),
        str(value["lease_id"]), str(value.get("attempt_id", "")), str(value["state"]),
        _amounts_from(value.get("reserved")), _amounts_from(value.get("charged")),
        value.get("severity"), value.get("reason"),
    )
def intent_digest(effect: str, payload: Mapping[str, Any]) -> str:
    """Content identity of one intent computed by the TypeScript core."""
    return str(_call("intent_digest", {"effect": effect, "payload": payload}))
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
    result = _call("law.stop", {"bounds": _jsonable(bounds)})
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
        return cls(str(payload.get("claim_id", "")), str(payload.get("producer", "")),
                   str(payload.get("text", "")))
@dataclass(frozen=True, slots=True)
class Observation:
    observation_id: str
    producer: str
    kind: str
    payload: Mapping[str, Any]
    @classmethod
    def from_payload(cls, payload: Mapping[str, Any]) -> Observation:
        raw = payload.get("payload", {})
        return cls(str(payload.get("observation_id", "")), str(payload.get("producer", "")),
                   str(payload.get("kind", "")),
                   dict(raw) if isinstance(raw, Mapping) else {"value": raw})
@dataclass(frozen=True, slots=True)
class Evidence:
    evidence_id: str
    proposition: str
    observations: tuple[str, ...]
    producer: str
    supports: bool
    @classmethod
    def from_payload(cls, payload: Mapping[str, Any]) -> Evidence:
        return cls(str(payload.get("evidence_id", "")), str(payload.get("proposition", "")),
                   tuple(str(i) for i in payload.get("observations", ())),
                   str(payload.get("producer", "")), bool(payload.get("supports", False)))
def _verdict_from(value: Mapping[str, Any]) -> Verdict:
    try:
        status = VerdictStatus(str(value.get("status", INCONCLUSIVE)))
    except ValueError:
        status = VerdictStatus.INCONCLUSIVE
    return Verdict(str(value.get("verdict_id", "")), str(value.get("proposition", "")), status,
                   tuple(str(i) for i in value.get("evidence", ())),
                   str(value.get("authority", "")), str(value.get("reason", "")))
@dataclass(frozen=True, slots=True)
class Verdict:
    verdict_id: str
    proposition: str
    status: VerdictStatus
    evidence: tuple[str, ...]
    authority: str
    reason: str
    def as_payload(self) -> dict[str, Any]: return _jsonable(self)
    @classmethod
    def from_payload(cls, payload: Mapping[str, Any]) -> Verdict: return _verdict_from(payload)
class VerdictAuthority:
    """The only object allowed to construct a verdict; logic runs in TS."""
    def __init__(
        self, authority_id: str, *, producers: Iterable[str] = DEFAULT_AUTHORIZED_PRODUCERS
    ) -> None:
        checked = _call("authority.check", {"authority_id": authority_id, "producers": list(producers)})
        self.authority_id, self.producers = str(checked["authority_id"]), frozenset(
            str(item) for item in checked["producers"]
        )
    def decide(
        self, proposition: str, evidence: Iterable[Evidence], observations: Mapping[str, Observation]
    ) -> Verdict:
        result = _call("authority.decide", {
            "authority_id": self.authority_id, "producers": sorted(self.producers),
            "proposition": proposition, "evidence": [_jsonable(item) for item in evidence],
            "observations": {str(key): _jsonable(value) for key, value in observations.items()},
        })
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
        r = _call("newevent.normalize", {"event": _jsonable(self)})
        return NewEvent(str(r["kind"]), str(r["producer"]), str(r["run_id"]), dict(r["payload"]),
                        r.get("attempt_id"), r.get("causation_id"), r.get("correlation_id"),
                        r.get("event_id"), r.get("occurred_at"))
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
        data = {f.name: getattr(self, f.name) for f in fields(self)}
        data["payload"] = dict(self.payload)
        return data
def _event_from(value: Mapping[str, Any]) -> Event:
    return Event(
        int(value["seq"]), str(value["event_id"]), str(value["run_id"]),
        value.get("attempt_id"), str(value["producer"]), str(value["trust_tier"]),
        str(value["kind"]), str(value["schema_version"]), str(value["occurred_at"]),
        value.get("causation_id"), value.get("correlation_id"),
        dict(value.get("payload", {})), str(value["content_hash"]),
        str(value["prev_hash"]), str(value["record_hash"]),
    )
class EventLog:
    """Run-scoped append-only store backed by the TypeScript core engine."""
    def __init__(self, path: Path | str, *, run_id: str, read_only: bool = False) -> None:
        self.path, self.run_id, self._handle = Path(path), run_id, None
        handle = _call("log.open", {"path": str(self.path), "run_id": run_id, "read_only": read_only})
        self._handle = int(handle["log_id"])
    def _id(self) -> int:
        if self._handle is None:
            raise CoreError("event log is closed")
        return self._handle
    def append(self, event: NewEvent) -> Event:
        return _event_from(_call("log.append", {"log_id": self._id(), "event": _jsonable(event)}))
    def append_batch(self, events: Iterable[NewEvent]) -> tuple[Event, ...]:
        wire = [_jsonable(event) for event in events]
        result = _call("log.append_batch", {"log_id": self._id(), "events": wire})
        return tuple(_event_from(item) for item in result)
    def records(self, *, since_seq: int = 0, limit: int = -1) -> tuple[Event, ...]:
        result = _call("log.records", {"log_id": self._id(), "since_seq": since_seq, "limit": limit})
        return tuple(_event_from(item) for item in result)
    def latest_verdict(self) -> Event | None:
        result = _call("log.latest_verdict", {"log_id": self._id()})
        return None if result is None else _event_from(result)
    def head(self) -> tuple[int, str]:
        result = _call("log.head", {"log_id": self._id()})
        return int(result[0]), str(result[1])
    def verify(self, records: Iterable[Event] | None = None) -> None:
        args: dict[str, Any] = {"log_id": self._id()}
        if records is not None:
            args["records"] = [_jsonable(event) for event in records]
        _call("log.verify", args)
    def close(self) -> None:
        handle, self._handle = self._handle, None
        if handle is not None:
            _call("log.close", {"log_id": handle})
class Effects:
    """Action authority adapter; state and transitions live in TypeScript."""
    def __init__(
        self, log: EventLog, *, limits: Mapping[str, Any] | None = None, now: Any = None
    ) -> None:
        self.log, self.run_id = log, log.run_id
        self._now = now if now is not None else time.time
        result = _call("effects.create", {"log_id": log._id(), "limits": _wire_amounts(limits)})
        self._handle, self.limits = int(result["effects_id"]), _amounts_from(result["limits"])
    @property
    def reserved(self) -> Amounts: return _amounts_from(_call("effects.reserved", {"effects_id": self._handle}))
    @property
    def charged(self) -> Amounts: return _amounts_from(_call("effects.charged", {"effects_id": self._handle}))
    def action(self, action_id: str) -> ActionState:
        return _action_from(_call("effects.action", {"effects_id": self._handle, "action_id": action_id}))
    def actions(self) -> tuple[ActionState, ...]:
        return tuple(_action_from(i) for i in _call("effects.actions", {"effects_id": self._handle}))
    def in_flight(self) -> tuple[ActionState, ...]:
        return tuple(_action_from(i) for i in _call("effects.in_flight", {"effects_id": self._handle}))
    def unsafe_unknown(self) -> tuple[ActionState, ...]:
        return tuple(_action_from(i) for i in _call("effects.unsafe_unknown", {"effects_id": self._handle}))
    def remaining(self) -> Amounts: return _amounts_from(_call("effects.remaining", {"effects_id": self._handle}))
    def remaining_fraction(self) -> float:
        return float(_call("effects.remaining_fraction", {"effects_id": self._handle}))
    def issue_lease(
        self, attempt_id: str, *, effects: tuple[str, ...] | list[str] = ("*",),
        network: str = "none", ttl_seconds: float = 3600.0, lease_id: str | None = None,
    ) -> Lease:
        result = _call("effects.issue_lease", {
            "effects_id": self._handle, "attempt_id": attempt_id, "effects": list(effects),
            "network": network, "ttl_seconds": ttl_seconds, "lease_id": lease_id,
            "now": self._now(),
        })
        return _lease_from(result)
    def admit(
        self, lease_id: str, *, effect: str, payload: Mapping[str, Any] | None = None,
        requested: Mapping[str, Any] | Amounts | None = None, event_id: str | None = None,
    ) -> Admission:
        result = _call("effects.admit", {
            "effects_id": self._handle, "lease_id": lease_id, "effect": effect,
            "payload": _jsonable(payload) if payload is not None else None,
            "requested": _wire_amounts(requested), "event_id": event_id, "now": self._now(),
        })
        return _admission_from(result)
    def mark_dispatched(self, action_id: str) -> None:
        _call("effects.mark_dispatched", {"effects_id": self._handle, "action_id": action_id})
    def settle(self, action_id: str, actual: Mapping[str, Any] | Amounts | None = None) -> None:
        _call("effects.settle", {
            "effects_id": self._handle, "action_id": action_id, "actual": _wire_amounts(actual),
        })
    def mark_unknown(self, action_id: str, reason: str, *, severity: str = "benign") -> ActionState:
        return _action_from(_call("effects.mark_unknown", {
            "effects_id": self._handle, "action_id": action_id,
            "reason": reason, "severity": severity,
        }))
    def reconcile(
        self, action_id: str, *, outcome: str, actual: Mapping[str, Any] | Amounts | None = None
    ) -> None:
        _call("effects.reconcile", {
            "effects_id": self._handle, "action_id": action_id,
            "outcome": outcome, "actual": _wire_amounts(actual),
        })
    def charge(self, usage: Mapping[str, Any] | Amounts, *, claim: NewEvent | None = None) -> None:
        _call("effects.charge", {
            "effects_id": self._handle, "usage": _wire_amounts(usage),
            "claim": None if claim is None else _jsonable(claim),
        })
    def recover_pending(self, *, reason: str = "crash_recovery") -> tuple[str, ...]:
        result = _call("effects.recover_pending", {"effects_id": self._handle, "reason": reason})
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
    def _method(self, method: str, **extra: Any) -> Any:
        return _call("view.method", {"method": method, "view": _jsonable(self), **extra})
    def objective_closed(self) -> bool: return bool(self._method("objective_closed"))
    def open_unknown(self) -> tuple[ActionState, ...]:
        return tuple(_action_from(item) for item in self._method("open_unknown"))
    def remaining_fraction(self) -> float: return float(self._method("remaining_fraction"))
    def context(self, *, max_chars: int = 8000) -> str:
        return str(self._method("context", max_chars=max_chars))
def _view_from(value: Mapping[str, Any]) -> RunView:
    verdict = value.get("verdict")
    return RunView(
        str(value["run_id"]),
        tuple(Claim.from_payload(i) for i in value.get("claims", ())),
        tuple(Observation.from_payload(i) for i in value.get("observations", ())),
        tuple(Evidence.from_payload(i) for i in value.get("evidence", ())),
        None if verdict is None else _verdict_from(verdict),
        tuple(_action_from(i) for i in value.get("actions", ())),
        _amounts_from(value.get("limits")), _amounts_from(value.get("reserved")),
        _amounts_from(value.get("charged")), value.get("terminal_reason"),
        int(value.get("event_count", 0)),
    )
class CoreLoop:
    """One run, one log, one authority, one stop law driven by TypeScript."""
    def __init__(
        self, *, log: EventLog, effects: Effects, run_id: str | None = None,
        authority: VerdictAuthority | None = None, objective: str | None = None,
        lease_id: str | None = None, wall_time: float | None = None,
        context_chars: int = 8000, max_consecutive_refusals: int = 0,
        clock: Any = None, cancel: Any = None,
    ) -> None:
        self.log, self.effects, self.run_id = log, effects, run_id or log.run_id
        self.authority, self.objective, self.wall_time = authority, objective, wall_time
        self.context_chars, self.max_consecutive_refusals = context_chars, max_consecutive_refusals
        self.clock = clock if clock is not None else time.monotonic
        self.cancel = cancel
        self._started = self.clock()
        self.lease_id = lease_id
        self._processed, self._recovered, self._delivered = 0, (), 0
        self._turn_boundary = False
        authority_wire = None if authority is None else {
            "authority_id": authority.authority_id, "producers": sorted(authority.producers),
        }
        result = _call("loop.create", {
            "log_id": log._id(), "effects_id": effects._handle, "run_id": self.run_id,
            "authority": authority_wire, "objective": objective, "lease_id": lease_id,
            "wall_time": wall_time, "context_chars": context_chars,
            "max_consecutive_refusals": max_consecutive_refusals, "started": self._started,
        })
        self._handle = int(result["loop_id"])
    def open(self) -> tuple[str, ...]:
        now = self.clock()
        result = _call("loop.open", {
            "loop_id": self._handle, "now": now, "effects_now": self.effects._now(),
        })
        self._started, self.lease_id = now, result["lease_id"]
        self._recovered = tuple(str(item) for item in result["recovered"])
        return self._recovered
    def ingest(self, raw: Any) -> str | None:
        event_type, data = str(getattr(raw, "type", "")), getattr(raw, "data", None)
        if not event_type or not isinstance(data, Mapping):
            return None
        result = _call("loop.ingest", {
            "loop_id": self._handle,
            "event": {"type": event_type, "data": _jsonable(data),
                      "event_id": getattr(raw, "event_id", None)},
            "now": self.effects._now(),
        })
        self._turn_boundary = bool(result["turn_boundary"])
        denial = result.get("denial")
        return None if denial is None else str(denial)
    def decision(self) -> Decision:
        cancelled = bool(self.cancel()) if self.cancel is not None else False
        result = _call("loop.decision", {
            "loop_id": self._handle, "now": self.clock(), "cancelled": cancelled,
        })
        return Decision(SolverAction(result["action"]), str(result["reason"]))
    def view(self) -> RunView: return _view_from(_call("loop.view", {"loop_id": self._handle}))
    def terminate(self, reason: str) -> RunResult:
        view = _view_from(_call("loop.terminate", {"loop_id": self._handle, "reason": reason}))
        return RunResult(self.run_id, reason, view, self._processed, self._recovered)
    def _terminate(self, reason: str) -> None:
        _call("loop.terminate", {"loop_id": self._handle, "reason": reason})
    def deliver(self, session: Any) -> Any: return self._deliver(session)
    async def _deliver(self, session: Any, view: RunView | None = None) -> None:
        del view
        prepared = _call("loop.deliver_prepare", {"loop_id": self._handle})
        message = prepared["message"]
        await session.observe(ObservationMessage(str(message["type"]), dict(message["data"])))
        self._delivered += 1
        _call("loop.deliver_commit", {"loop_id": self._handle, "revision": int(prepared["revision"])})
    async def run(self, session: Any) -> RunResult:
        view = self.view()
        if view.terminal_reason is not None:
            return RunResult(self.run_id, view.terminal_reason, view, 0, ())
        self._recovered, self._processed, reason = self.open(), 0, "session_ended"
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
        _call("loop.operator_hint", {"loop_id": self._handle, "text": text, "hint_id": hint_id})
    def record_observation(
        self, *, observation_id: str, producer: str, kind: str, payload: Mapping[str, Any]
    ) -> None:
        _call("loop.record_observation", {
            "loop_id": self._handle, "observation_id": observation_id, "producer": producer,
            "kind": kind, "payload": _jsonable(payload),
        })
    def record_evidence(
        self, *, evidence_id: str, proposition: str, observations: tuple[str, ...],
        producer: str, supports: bool,
    ) -> None:
        _call("loop.record_evidence", {
            "loop_id": self._handle, "evidence_id": evidence_id, "proposition": proposition,
            "observations": list(observations), "producer": producer, "supports": supports,
        })
    def record_verdict(self, verdict: Verdict) -> None:
        _call("loop.record_verdict", {"loop_id": self._handle, "verdict": _jsonable(verdict)})
def trust_tier(kind: str) -> str: return str(_call("trust_tier", {"kind": kind}))
def build_view(records: Iterable[Event], *, effects: Effects, run_id: str | None = None) -> RunView:
    return _view_from(_call("view.build", {
        "records": [_jsonable(event) for event in records],
        "effects_id": effects._handle, "run_id": run_id,
    }))
__all__ = [
    "CLAIM", "CONTROL", "CoreError", "CoreLoop", "EVIDENCE", "GENESIS_HASH", "OBSERVATION",
    "SCHEMA_VERSION", "VERDICT", "ZERO", "ActionState", "Admission", "AdmissionDenied",
    "Amounts", "Bounds", "Claim", "Decision", "Event", "EventConflict", "EventCorruption",
    "EventLog", "Evidence", "Effects", "InvalidEvent", "InvalidTransition", "Lease",
    "NewEvent", "Observation", "ObservationMessage", "RunResult", "RunView", "SolverAction",
    "TrustViolation", "Verdict", "VerdictAuthority", "VerdictStatus", "build_view",
    "intent_digest", "stop_decision",
]
# Preserve historical submodule import paths for remaining Python callers.
def _install_compat_submodules() -> None:
    import sys
    import types
    exports = {
        "events": ("NewEvent", "Event", "InvalidEvent", "TrustViolation", "EventConflict",
                   "EventCorruption", "CoreError", "SCHEMA_VERSION", "GENESIS_HASH"),
        "law": ("Bounds", "Decision", "SolverAction", "stop_decision"),
        "evidence": ("Claim", "Observation", "Evidence", "Verdict", "VerdictAuthority",
                     "VerdictStatus"),
        "effect": ("ZERO", "ActionState", "Admission", "Amounts", "Effects",
                   "InvalidTransition", "Lease", "intent_digest"),
        "log": ("EventLog",),
        "loop": ("CoreLoop", "ObservationMessage", "RunResult"),
        "view": ("RunView", "build_view"),
    }
    for name, keys in exports.items():
        created = types.ModuleType(f"harness.core.{name}")
        for key in keys:
            setattr(created, key, globals()[key])
        sys.modules[f"harness.core.{name}"] = created
_install_compat_submodules()
