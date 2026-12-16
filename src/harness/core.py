from __future__ import annotations
import math
import sys
import time
import types
from collections.abc import Iterable, Mapping
from dataclasses import field, fields, is_dataclass, make_dataclass
from enum import StrEnum
from pathlib import Path
from typing import Any  # noqa: E702
from .ts_runtime import RpcClient

SCHEMA_VERSION = "harness/core-event/v1"
GENESIS_HASH = "0" * 64
CLAIM, OBSERVATION, EVIDENCE, VERDICT, CONTROL = (
    "claim",
    "observation",
    "evidence",
    "verdict",
    "control",
)
DEFAULT_AUTHORIZED_PRODUCERS = frozenset({"harness.verifier", "harness.evaluator"})
VERIFIED, REFUTED, INCONCLUSIVE = "verified", "refuted", "inconclusive"
_ENGINE = Path(__file__).resolve().with_name("core") / "engine.mjs"  # noqa: E702
CoreError = type("CoreError", (RuntimeError,), {"__module__": __name__})
InvalidEvent = type("InvalidEvent", (CoreError,), {"__module__": __name__})
TrustViolation = type("TrustViolation", (CoreError,), {"__module__": __name__})
EventConflict = type("EventConflict", (CoreError,), {"__module__": __name__})
EventCorruption = type("EventCorruption", (CoreError,), {"__module__": __name__})
InvalidTransition = type("InvalidTransition", (CoreError,), {"__module__": __name__})  # noqa: E702


class AdmissionDenied(CoreError):
    def __init__(self, reason: str) -> None:
        super().__init__(reason)
        self.reason = reason  # noqa: E702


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
    if isinstance(value, StrEnum):
        return str(value)  # noqa: E701
    if is_dataclass(value) and not isinstance(value, type):
        return {item.name: _jsonable(getattr(value, item.name)) for item in fields(value)}  # noqa: E701
    if isinstance(value, float):
        return (
            {"$float": "nan"}
            if math.isnan(value)
            else ({"$float": "inf" if value > 0 else "-inf"} if math.isinf(value) else value)
        )  # noqa: E701
    if isinstance(value, Mapping):
        return {str(key): _jsonable(item) for key, item in value.items()}  # noqa: E701
    if isinstance(value, (frozenset, set)):
        return sorted(_jsonable(item) for item in value)  # noqa: E701
    if isinstance(value, (list, tuple)):
        return [_jsonable(item) for item in value]  # noqa: E701
    return value if value is None or isinstance(value, (bool, int, str)) else str(value)


def _jsonable_request(args: dict[str, Any]) -> dict[str, Any]:
    result = _jsonable(dict(args))
    return result if isinstance(result, dict) else {}  # noqa: E702, E704


_client = RpcClient(
    _ENGINE,
    label="harness.core",
    errors=_ERROR_TYPES,
    transform=_jsonable_request,
    engine_error=CoreError,
)
_call = _client.call  # noqa: E702


class SolverAction(StrEnum):
    CONTINUE = "continue"
    STOP = "stop"  # noqa: E701, E702


class VerdictStatus(StrEnum):
    VERIFIED = VERIFIED
    REFUTED = REFUTED
    INCONCLUSIVE = INCONCLUSIVE  # noqa: E701, E702


_ANN = {
    "str": "str",
    "int": "int",
    "float": "float",
    "bool": "bool",
    "optstr": "str | None",
    "mapping": "Mapping[str, Any]",
    "dict_any": "dict[str, Any]",
    "obs_payload": "Mapping[str, Any]",
    "str_tuple": "tuple[str, ...]",
    "str_set": "frozenset[str]",
    "amounts": "Amounts",
    "verdict_status": "VerdictStatus",
    "solver_action": "SolverAction",
    "verdict_opt": "Verdict | None",
    "claims": "tuple[Claim, ...]",
    "observations": "tuple[Observation, ...]",
    "evidence": "tuple[Evidence, ...]",
    "actions": "tuple[ActionState, ...]",
    "raw": "RunView",
}


def _verdict_status(value):
    return {
        "verified": VerdictStatus.VERIFIED,
        "refuted": VerdictStatus.REFUTED,
        "inconclusive": VerdictStatus.INCONCLUSIVE,
    }.get(str(value), VerdictStatus.INCONCLUSIVE)  # noqa: E731, E702


_CONV: dict[str, Any] = {
    "str": str,
    "int": int,
    "float": float,
    "bool": bool,
    "optstr": lambda v: v,
    "raw": lambda v: v,
    "mapping": dict,
    "dict_any": dict,
    "amounts": lambda v: _amounts_from(v),
    "str_tuple": lambda v: tuple(str(i) for i in v),
    "str_set": lambda v: frozenset(str(i) for i in v),
    "obs_payload": lambda v: dict(v) if isinstance(v, Mapping) else {"value": v},
    "verdict_status": _verdict_status,
    "solver_action": lambda v: SolverAction(v),
    "verdict_opt": lambda v: None if v is None else _decode("Verdict", v),
    "claims": lambda v: tuple(_decode("Claim", i) for i in v),
    "observations": lambda v: tuple(_decode("Observation", i) for i in v),
    "evidence": lambda v: tuple(_decode("Evidence", i) for i in v),
    "actions": lambda v: tuple(_decode("ActionState", i) for i in v),
}


def _decode(name: str, value: Mapping[str, Any]) -> Any:
    _ensure()
    return globals()[name](
        **{
            item: _CONV[tag](value[item] if default == "!" else value.get(item, default))
            for item, tag, _ctor, default in _SCHEMA[name]
        }
    )  # noqa: E702, E704


def _amounts_from(value: Mapping[str, Any] | None) -> Any:
    _ensure()
    data = value or {}
    return globals()["Amounts"](
        *(float(data.get(key, 0.0)) for key in ("tokens", "model_calls", "tool_calls", "cost_usd"))
    )  # noqa: E702, E704


def _wire_amounts(value: Any) -> Any:
    _ensure()
    return value.as_dict() if isinstance(value, globals()["Amounts"]) else _jsonable(value)  # noqa: E702, E704


class _WireMixin:
    __slots__ = ()
    parse = classmethod(
        lambda cls, value, field: _amounts_from(
            _call("amounts.parse", {"value": _wire_amounts(value), "field": field})
        )
    )
    parse_limits = classmethod(
        lambda cls, value: _amounts_from(
            _call("amounts.parse_limits", {"value": _wire_amounts(value)})
        )
    )
    from_payload = classmethod(lambda cls, payload: _decode(cls.__name__, payload))  # noqa: E701, E702

    def as_dict(self) -> dict[str, Any]:
        data = {item.name: getattr(self, item.name) for item in fields(self)}
        data.update(payload=dict(data["payload"])) if isinstance(
            data.get("payload"), Mapping
        ) else None
        return data  # noqa: E702

    def _op(self, method, other):
        return _call(
            "amounts.op", {"method": method, "left": self.as_dict(), "right": other.as_dict()}
        )  # noqa: E731

    def plus(self, other):
        return _amounts_from(self._op("plus", other))

    def minus(self, other):
        return _amounts_from(self._op("minus", other))

    def exceeds(self, limit):
        return self._op("exceeds", limit)

    def permits(self, effect, now):
        return _call("lease.permits", {"lease": _jsonable(self), "effect": effect, "now": now})

    def normalized(self):
        return _decode("NewEvent", _call("newevent.normalize", {"event": _jsonable(self)}))

    def as_payload(self):
        return _jsonable(self)

    def _method(self, method, **extra):
        return _call("view.method", {"method": method, "view": _jsonable(self), **extra})

    def objective_closed(self):
        return bool(self._method("objective_closed"))

    def open_unknown(self):
        return tuple(_decode("ActionState", item) for item in self._method("open_unknown"))  # noqa: E731, E702

    def remaining_fraction(self):
        return float(self._method("remaining_fraction"))

    def context(self, *, max_chars=8000):
        return str(self._method("context", max_chars=max_chars))


_SCHEMA: dict[str, Any] = {}
_CLASS_NAMES = frozenset(
    {
        "Amounts",
        "Lease",
        "Admission",
        "ActionState",
        "Bounds",
        "Decision",
        "Claim",
        "Observation",
        "Evidence",
        "Verdict",
        "NewEvent",
        "Event",
        "ObservationMessage",
        "RunResult",
        "RunView",
    }
)
_built = False  # noqa: E702


def _ensure() -> None:
    global _built, ZERO
    if _built:
        return  # noqa: E701
    _built = True
    _SCHEMA.update(_call("wire.schema", {}))  # noqa: E702
    for name, spec in _SCHEMA.items():
        items = [
            (item, _ANN[tag])
            if ctor == "!"
            else (item, _ANN[tag], field(default=float(ctor) if tag == "float" else ctor))
            for item, tag, ctor, _default in spec
        ]
        globals()[name] = make_dataclass(
            name,
            items,
            bases=(_WireMixin,),
            namespace={"__module__": __name__},
            frozen=True,
            slots=True,
        )  # noqa: E702
    ZERO = globals()["Amounts"]()


def __getattr__(name: str) -> Any:
    ensure = name == "ZERO" or name in _CLASS_NAMES
    ensure and _ensure()
    return (
        globals()[name]
        if ensure
        else (_ for _ in ()).throw(AttributeError(f"module {__name__!r} has no attribute {name!r}"))
    )  # noqa: E702, E704


def _lease_from(value):
    return _decode("Lease", value)


def _admission_from(value):
    return _decode("Admission", value)


def _action_from(value):
    return _decode("ActionState", value)


def _event_from(value):
    return _decode("Event", value)


def _verdict_from(value):
    return _decode("Verdict", value)


def _view_from(value):
    return _decode("RunView", value)


def intent_digest(effect: str, payload: Mapping[str, Any]) -> str:
    return str(_call("intent_digest", {"effect": effect, "payload": payload}))


def stop_decision(bounds: Any) -> Any:
    return _decode("Decision", _call("law.stop", {"bounds": _jsonable(bounds)}))


class VerdictAuthority:
    def __init__(
        self, authority_id: str, *, producers: Iterable[str] = DEFAULT_AUTHORIZED_PRODUCERS
    ) -> None:
        checked = _call(
            "authority.check", {"authority_id": authority_id, "producers": list(producers)}
        )
        self.authority_id = str(checked["authority_id"])
        self.producers = frozenset(str(item) for item in checked["producers"])  # noqa: E702

    def decide(self, proposition, evidence, observations):
        return _decode(
            "Verdict",
            _call(
                "authority.decide",
                {
                    "authority_id": self.authority_id,
                    "producers": sorted(self.producers),
                    "proposition": proposition,
                    "evidence": [_jsonable(item) for item in evidence],
                    "observations": {
                        str(key): _jsonable(value) for key, value in observations.items()
                    },
                },
            ),
        )  # noqa: E731


class EventLog:
    def __init__(self, path: Path | str, *, run_id: str, read_only: bool = False) -> None:
        self.path, self.run_id, self._handle = Path(path), run_id, None
        self._handle = int(
            _call("log.open", {"path": str(self.path), "run_id": run_id, "read_only": read_only})[
                "log_id"
            ]
        )  # noqa: E702

    def _id(self) -> int:
        return (
            self._handle
            if self._handle is not None
            else (_ for _ in ()).throw(CoreError("event log is closed"))
        )

    def _rpc(self, op, **args):
        return _call(f"log.{op}", {"log_id": self._id(), **args})

    def append(self, event):
        return _decode("Event", self._rpc("append", event=_jsonable(event)))

    def append_batch(self, events):
        return tuple(
            _decode("Event", i)
            for i in self._rpc("append_batch", events=[_jsonable(e) for e in events])
        )

    def records(self, *, since_seq=0, limit=-1):
        return tuple(
            _decode("Event", i) for i in self._rpc("records", since_seq=since_seq, limit=limit)
        )  # noqa: E731, E702

    def latest_verdict(self):
        return None if (r := self._rpc("latest_verdict")) is None else _decode("Event", r)

    def head(self):
        return (int((r := self._rpc("head"))[0]), str(r[1]))

    def verify(self, records=None):
        return (
            self._rpc(
                "verify",
                **(
                    {"records": [_jsonable(record) for record in records]}
                    if records is not None
                    else {}
                ),
            ),
            None,
        )[1]  # noqa: E731, E702

    def close(self) -> None:
        handle, self._handle = self._handle, None
        (_call("log.close", {"log_id": handle}), None)[1] if handle is not None else None  # noqa: E702


class Effects:
    def __init__(
        self, log: EventLog, *, limits: Mapping[str, Any] | None = None, now: Any = None
    ) -> None:
        self.log, self.run_id = log, log.run_id
        self._now = now if now is not None else time.time
        result = _call("effects.create", {"log_id": log._id(), "limits": _wire_amounts(limits)})
        self._handle, self.limits = int(result["effects_id"]), _decode("Amounts", result["limits"])  # noqa: E702

    def _rpc(self, op, **args):
        return _call(f"effects.{op}", {"effects_id": self._handle, **args})

    reserved = property(lambda self: _decode("Amounts", self._rpc("reserved")))
    charged = property(lambda self: _decode("Amounts", self._rpc("charged")))

    def action(self, action_id):
        return _decode("ActionState", self._rpc("action", action_id=action_id))

    def actions(self):
        return tuple(_decode("ActionState", i) for i in self._rpc("actions"))

    def in_flight(self):
        return tuple(_decode("ActionState", i) for i in self._rpc("in_flight"))

    def unsafe_unknown(self):
        return tuple(_decode("ActionState", i) for i in self._rpc("unsafe_unknown"))

    def remaining(self):
        return _decode("Amounts", self._rpc("remaining"))

    def remaining_fraction(self):
        return float(self._rpc("remaining_fraction"))

    def issue_lease(
        self, attempt_id, *, effects=("*",), network="none", ttl_seconds=3600.0, lease_id=None
    ):
        return _decode(
            "Lease",
            self._rpc(
                "issue_lease",
                attempt_id=attempt_id,
                effects=list(effects),
                network=network,
                ttl_seconds=ttl_seconds,
                lease_id=lease_id,
                now=self._now(),
            ),
        )

    def admit(self, lease_id, *, effect, payload=None, requested=None, event_id=None):
        return _decode(
            "Admission",
            self._rpc(
                "admit",
                lease_id=lease_id,
                effect=effect,
                payload=None if payload is None else _jsonable(payload),
                requested=_wire_amounts(requested),
                event_id=event_id,
                now=self._now(),
            ),
        )

    def mark_dispatched(self, action_id):
        return (
            self._rpc("mark_dispatched", action_id=action_id),
            None,
        )[1]

    def settle(self, action_id, actual=None):
        return (
            self._rpc("settle", action_id=action_id, actual=_wire_amounts(actual)),
            None,
        )[1]

    def mark_unknown(self, action_id, reason, *, severity="benign"):
        return _decode(
            "ActionState",
            self._rpc("mark_unknown", action_id=action_id, reason=reason, severity=severity),
        )

    def reconcile(self, action_id, *, outcome, actual=None):
        return (
            self._rpc(
                "reconcile", action_id=action_id, outcome=outcome, actual=_wire_amounts(actual)
            ),
            None,
        )[1]

    def charge(self, usage, *, claim=None):
        return (
            self._rpc(
                "charge",
                usage=_wire_amounts(usage),
                claim=None if claim is None else _jsonable(claim),
            ),
            None,
        )[1]

    def recover_pending(self, *, reason="crash_recovery"):
        return tuple(str(item) for item in self._rpc("recover_pending", reason=reason))  # noqa: E731, E702


class CoreLoop:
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
        self.log, self.effects, self.run_id = log, effects, run_id or log.run_id
        self.authority, self.objective, self.wall_time = authority, objective, wall_time
        self.context_chars, self.max_consecutive_refusals = context_chars, max_consecutive_refusals
        self.clock = clock if clock is not None else time.monotonic
        self.cancel, self.lease_id = cancel, lease_id
        self._started = self.clock()
        self._processed, self._recovered, self._delivered, self._turn_boundary = 0, (), 0, False
        authority_wire = (
            None
            if authority is None
            else {"authority_id": authority.authority_id, "producers": sorted(authority.producers)}
        )
        result = _call(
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
        self._handle = int(result["loop_id"])  # noqa: E702

    def _rpc(self, op, **args):
        return _call(f"loop.{op}", {"loop_id": self._handle, **args})

    def open(self) -> tuple[str, ...]:
        now = self.clock()
        result = self._rpc("open", now=now, effects_now=self.effects._now())
        self._started, self.lease_id = now, result["lease_id"]
        self._recovered = tuple(str(item) for item in result["recovered"])
        return self._recovered  # noqa: E702

    def ingest(self, raw: Any) -> str | None:
        event_type, data = str(getattr(raw, "type", "")), getattr(raw, "data", None)
        if not event_type or not isinstance(data, Mapping):
            return None  # noqa: E701
        result = self._rpc(
            "ingest",
            event={
                "type": event_type,
                "data": _jsonable(data),
                "event_id": getattr(raw, "event_id", None),
            },
            now=self.effects._now(),
        )
        self._turn_boundary = bool(result["turn_boundary"])
        denial = result.get("denial")
        return None if denial is None else str(denial)  # noqa: E702

    def decision(self):
        return _decode(
            "Decision",
            self._rpc(
                "decision",
                now=self.clock(),
                cancelled=bool(self.cancel()) if self.cancel is not None else False,
            ),
        )

    def view(self):
        return _decode("RunView", self._rpc("view"))

    def _terminate(self, reason):
        return (self._rpc("terminate", reason=reason), None)[1]

    def deliver(self, session):
        return self._deliver(session)

    def terminate(self, reason):
        return globals()["RunResult"](
            self.run_id,
            reason,
            _decode("RunView", self._rpc("terminate", reason=reason)),
            self._processed,
            self._recovered,
        )  # noqa: E731, E702

    async def _deliver(self, session: Any, view: Any = None) -> None:
        del view
        prepared = self._rpc("deliver_prepare")
        await session.observe(_decode("ObservationMessage", prepared["message"]))
        self._delivered += 1
        self._rpc("deliver_commit", revision=int(prepared["revision"]))  # noqa: E702

    async def run(self, session: Any) -> Any:
        view = self.view()
        if view.terminal_reason is not None:
            return _decode(
                "RunResult",
                {
                    "run_id": self.run_id,
                    "reason": view.terminal_reason,
                    "view": view,
                    "processed_events": 0,
                    "recovered_unknown": (),
                },
            )  # noqa: E701
        self._recovered, self._processed, reason = self.open(), 0, "session_ended"
        try:
            async for raw in session.events():
                self._processed += 1
                denial = self.ingest(raw)  # noqa: E702
                if denial is not None or self._turn_boundary:
                    await self._deliver(session, self.view())  # noqa: E701
                self._turn_boundary = False
                decision = self.decision()  # noqa: E702
                if decision.action is SolverAction.STOP:
                    reason = decision.reason
                    break  # noqa: E701, E702
        except BaseException:
            self._terminate("harness_error")
            await session.close("harness_error")
            raise  # noqa: E701, E702
        result = self.terminate(reason)
        await session.close(reason)
        return result  # noqa: E702

    def operator_hint(self, text, *, hint_id):
        return (
            self._rpc("operator_hint", text=text, hint_id=hint_id),
            None,
        )[1]

    def record_observation(self, *, observation_id, producer, kind, payload):
        return (
            self._rpc(
                "record_observation",
                observation_id=observation_id,
                producer=producer,
                kind=kind,
                payload=_jsonable(payload),
            ),
            None,
        )[1]

    def record_evidence(self, *, evidence_id, proposition, observations, producer, supports):
        return (
            self._rpc(
                "record_evidence",
                evidence_id=evidence_id,
                proposition=proposition,
                observations=list(observations),
                producer=producer,
                supports=supports,
            ),
            None,
        )[1]

    def record_verdict(self, verdict):
        return (
            self._rpc("record_verdict", verdict=_jsonable(verdict)),
            None,
        )[1]  # noqa: E731, E702


def trust_tier(kind: str) -> str:
    return str(_call("trust_tier", {"kind": kind}))


def build_view(records: Iterable[Any], *, effects: Effects, run_id: str | None = None) -> Any:
    return _decode(
        "RunView",
        _call(
            "view.build",
            {
                "records": [_jsonable(event) for event in records],
                "effects_id": effects._handle,
                "run_id": run_id,
            },
        ),
    )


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
    "ActionState",  # noqa: F822
    "Admission",  # noqa: F822
    "AdmissionDenied",
    "Amounts",  # noqa: F822
    "Bounds",  # noqa: F822
    "Claim",  # noqa: F822
    "Decision",  # noqa: F822
    "Event",  # noqa: F822
    "EventConflict",
    "EventCorruption",
    "EventLog",
    "Evidence",  # noqa: F822
    "Effects",
    "InvalidEvent",
    "InvalidTransition",
    "Lease",  # noqa: F822
    "NewEvent",  # noqa: F822
    "Observation",  # noqa: F822
    "ObservationMessage",  # noqa: F822
    "RunResult",  # noqa: F822
    "RunView",  # noqa: F822
    "SolverAction",
    "TrustViolation",
    "Verdict",  # noqa: F822
    "VerdictAuthority",
    "VerdictStatus",
    "build_view",
    "intent_digest",
    "stop_decision",
]


def _install_compat_submodules() -> None:
    class _Compat(types.ModuleType):
        def __getattr__(self, name):
            return getattr(sys.modules[__name__], name)

    exports = {
        "events": (
            "NewEvent",
            "Event",
            "InvalidEvent",
            "TrustViolation",
            "EventConflict",
            "EventCorruption",
            "CoreError",
            "SCHEMA_VERSION",
            "GENESIS_HASH",
        ),
        "law": ("Bounds", "Decision", "SolverAction", "stop_decision"),
        "evidence": (
            "Claim",
            "Observation",
            "Evidence",
            "Verdict",
            "VerdictAuthority",
            "VerdictStatus",
        ),
        "effect": (
            "ZERO",
            "ActionState",
            "Admission",
            "Amounts",
            "Effects",
            "InvalidTransition",
            "Lease",
            "intent_digest",
        ),
        "log": ("EventLog",),
        "loop": ("CoreLoop", "ObservationMessage", "RunResult"),
        "view": ("RunView", "build_view"),
    }
    for name, keys in exports.items():
        created = _Compat(f"harness.core.{name}")
        created.__all__ = list(keys)
        sys.modules[f"harness.core.{name}"] = globals()[name] = created  # noqa: E701, E702


_install_compat_submodules()
