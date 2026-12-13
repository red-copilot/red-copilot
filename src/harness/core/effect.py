"""Effect admission: identity and budget reservation before the side effect.

An admitted action is not a completed action. The state machine is
``admitted -> dispatched -> settled`` with ``unknown`` reachable from the first
two states and only ``reconcile`` allowed to leave it. Unknown never re-enters
admission, so a crash cannot turn into a silent replay.
"""

from __future__ import annotations

import hashlib
import math
import time
from dataclasses import dataclass
from typing import Any, Callable, Iterable, Mapping

from .events import CoreError, Event, NewEvent, canonical_json
from .log import EventLog

KNOWN_DIMENSIONS = ("tokens", "model_calls", "tool_calls", "cost_usd")
UNKNOWN_SEVERITIES = frozenset({"benign", "unsafe"})
RECONCILE_OUTCOMES = frozenset({"applied", "not_applied"})

STATE_ADMITTED = "admitted"
STATE_DISPATCHED = "dispatched"
STATE_SETTLED = "settled"
STATE_UNKNOWN = "unknown"
STATE_RECONCILED = "reconciled"

_IN_FLIGHT = frozenset({STATE_ADMITTED, STATE_DISPATCHED})


class InvalidTransition(CoreError):
    """An action or lease operation is not valid in its current state."""


class AdmissionDenied(CoreError):
    """An admission request was denied; carries the recorded reason."""

    def __init__(self, reason: str) -> None:
        super().__init__(reason)
        self.reason = reason


def _finite_non_negative(value: Any, field: str) -> float:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        raise ValueError(f"{field} must be a number")
    amount = float(value)
    if not math.isfinite(amount) or amount < 0:
        raise ValueError(f"{field} must be finite and non-negative")
    return amount


@dataclass(frozen=True, slots=True)
class Amounts:
    """The four budget dimensions the Harness accounts for."""

    tokens: float = 0.0
    model_calls: float = 0.0
    tool_calls: float = 0.0
    cost_usd: float = 0.0

    @classmethod
    def parse(cls, value: Mapping[str, Any] | None, field: str) -> Amounts:
        if value is None:
            return cls()
        if not isinstance(value, Mapping):
            raise ValueError(f"{field} must be a mapping")
        unknown = set(value) - set(KNOWN_DIMENSIONS)
        if unknown:
            raise ValueError(f"{field} has unknown dimensions: {sorted(unknown)}")
        return cls(
            **{name: _finite_non_negative(value.get(name, 0.0), name) for name in KNOWN_DIMENSIONS}
        )

    @classmethod
    def parse_limits(cls, value: Mapping[str, Any] | None) -> Amounts:
        """Limits are optional per dimension; an absent dimension stays 0 (unenforced)."""
        if value is None:
            return cls()
        parsed = cls.parse({k: v for k, v in value.items() if v is not None}, "limits")
        return parsed

    def as_dict(self) -> dict[str, float]:
        return {name: getattr(self, name) for name in KNOWN_DIMENSIONS}

    def plus(self, other: Amounts) -> Amounts:
        return Amounts(
            **{name: getattr(self, name) + getattr(other, name) for name in KNOWN_DIMENSIONS}
        )

    def minus(self, other: Amounts) -> Amounts:
        return Amounts(
            **{name: getattr(self, name) - getattr(other, name) for name in KNOWN_DIMENSIONS}
        )

    def exceeds(self, limit: Amounts) -> str | None:
        """First dimension over a declared (non-zero) limit, or ``None``."""
        for name in KNOWN_DIMENSIONS:
            ceiling = getattr(limit, name)
            if ceiling > 0 and getattr(self, name) > ceiling:
                return name
        return None


ZERO = Amounts()


@dataclass(frozen=True, slots=True)
class Lease:
    lease_id: str
    attempt_id: str
    effects: frozenset[str]
    network: str
    expires_at: float

    def permits(self, effect: str, now: float) -> str | None:
        if now >= self.expires_at:
            return "lease_expired"
        if "*" not in self.effects and effect not in self.effects:
            return "effect_not_allowed"
        return None


@dataclass(frozen=True, slots=True)
class Admission:
    allowed: bool
    action_id: str | None
    reason: str
    reserved: Amounts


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


def intent_digest(effect: str, payload: Mapping[str, Any]) -> str:
    """Content identity of one intent; the same request can never be admitted twice."""
    material = canonical_json({"effect": effect, "payload": payload})
    return hashlib.sha256(material.encode("utf-8")).hexdigest()


class Effects:
    """Action authority over the event log.

    Call before dispatch, never after: ``admit`` writes ``action.admitted`` and
    ``budget.reserved`` in one transaction. ``settle``, ``mark_unknown`` and
    ``reconcile`` are the only ways the action state moves afterwards.
    """

    def __init__(
        self,
        log: EventLog,
        *,
        limits: Mapping[str, Any] | None = None,
        now: Callable[[], float] = time.time,
    ) -> None:
        self.log = log
        self.run_id = log.run_id
        self.limits = Amounts.parse_limits(limits)
        self._now = now
        self._leases: dict[str, Lease] = {}
        self._actions: dict[str, ActionState] = {}
        self._seen_intents: dict[str, str] = {}
        self._reserved = ZERO
        self._charged = ZERO
        self._last_debit = 0
        self._rebuild()

    # -- read model -----------------------------------------------------
    @property
    def reserved(self) -> Amounts:
        return self._reserved

    @property
    def charged(self) -> Amounts:
        return self._charged

    def action(self, action_id: str) -> ActionState:
        try:
            return self._actions[action_id]
        except KeyError as exc:
            raise InvalidTransition(f"unknown action {action_id!r}") from exc

    def actions(self) -> tuple[ActionState, ...]:
        return tuple(self._actions.values())

    def in_flight(self) -> tuple[ActionState, ...]:
        return tuple(a for a in self._actions.values() if a.state in _IN_FLIGHT)

    def unsafe_unknown(self) -> tuple[ActionState, ...]:
        return tuple(
            a
            for a in self._actions.values()
            if a.state == STATE_UNKNOWN and a.severity == "unsafe"
        )

    def remaining(self) -> Amounts:
        return Amounts(
            **{
                name: max(getattr(self.limits, name) - getattr(self._charged, name)
                          - getattr(self._reserved, name), 0.0)
                for name in KNOWN_DIMENSIONS
            }
        )

    def remaining_fraction(self) -> float:
        """Smallest declared-dimension headroom, as a fraction in ``[0, 1]``."""
        fractions = [
            getattr(self.remaining(), name) / getattr(self.limits, name)
            for name in KNOWN_DIMENSIONS
            if getattr(self.limits, name) > 0
        ]
        return min(fractions) if fractions else 1.0

    # -- writes ---------------------------------------------------------
    def issue_lease(
        self,
        attempt_id: str,
        *,
        effects: tuple[str, ...] | list[str] = ("*",),
        network: str = "none",
        ttl_seconds: float = 3600.0,
        lease_id: str | None = None,
    ) -> Lease:
        if not effects:
            raise ValueError("a lease must permit at least one effect")
        now = self._now()
        lease = Lease(
            lease_id=lease_id or f"lease_{attempt_id}_{int(now * 1000)}",
            attempt_id=attempt_id,
            effects=frozenset(effects),
            network=network,
            expires_at=now + float(ttl_seconds),
        )
        if lease.lease_id in self._leases:
            raise InvalidTransition(f"lease {lease.lease_id!r} already issued")
        self._apply(
            self.log.append(
                NewEvent(
                    kind="lease.issued",
                    producer="harness",
                    run_id=self.run_id,
                    attempt_id=attempt_id,
                    payload={
                        "lease_id": lease.lease_id,
                        "effects": sorted(lease.effects),
                        "network": lease.network,
                        "expires_at": lease.expires_at,
                    },
                )
            )
        )
        return lease

    def admit(
        self,
        lease_id: str,
        *,
        effect: str,
        payload: Mapping[str, Any] | None = None,
        requested: Mapping[str, Any] | Amounts | None = None,
        event_id: str | None = None,
    ) -> Admission:
        """Admit one intent or record a denial. Never dispatches anything."""
        if not isinstance(effect, str) or not effect:
            raise ValueError("effect must be a non-empty string")
        body = dict(payload or {})
        amount = requested if isinstance(requested, Amounts) else Amounts.parse(requested, "requested")
        lease = self._leases.get(lease_id)
        digest = intent_digest(effect, body)
        denial: str | None
        if lease is None:
            denial = "unknown_lease"
        else:
            denial = lease.permits(effect, self._now())
        if denial is None and digest in self._seen_intents:
            denial = "duplicate_intent"
        if denial is None:
            projected = self._charged.plus(self._reserved).plus(amount)
            denial = projected.exceeds(self.limits)
        if denial is not None:
            self.log.append(
                NewEvent(
                    kind="action.denied",
                    producer="harness",
                    run_id=self.run_id,
                    attempt_id=lease.attempt_id if lease else None,
                    event_id=event_id,
                    payload={
                        "effect": effect,
                        "lease_id": lease_id,
                        "digest": digest,
                        "reason": denial,
                        "requested": amount.as_dict(),
                    },
                )
            )
            return Admission(False, None, denial, amount)

        assert lease is not None  # denial above already returned for a missing lease
        action_id = f"act_{digest[:20]}"
        self._apply_all(
            self.log.append_batch(
            [
                NewEvent(
                    kind="action.admitted",
                    producer="harness",
                    run_id=self.run_id,
                    attempt_id=lease.attempt_id,
                    event_id=event_id,
                    payload={
                        "action_id": action_id,
                        "effect": effect,
                        "lease_id": lease.lease_id,
                        "digest": digest,
                        "reserved": amount.as_dict(),
                    },
                ),
                NewEvent(
                    kind="budget.reserved",
                    producer="harness",
                    run_id=self.run_id,
                    attempt_id=lease.attempt_id,
                    payload={"action_id": action_id, "amounts": amount.as_dict()},
                ),
            ]
            )
        )
        return Admission(True, action_id, "admitted", amount)

    def mark_dispatched(self, action_id: str) -> None:
        action = self.action(action_id)
        if action.state == STATE_DISPATCHED:
            return
        if action.state != STATE_ADMITTED:
            raise InvalidTransition(f"cannot dispatch action in state {action.state!r}")
        self._apply(
            self.log.append(
                NewEvent(
                    kind="action.dispatched",
                    producer="harness",
                    run_id=self.run_id,
                    attempt_id=action.attempt_id,
                    payload={"action_id": action_id},
                )
            )
        )

    def settle(self, action_id: str, actual: Mapping[str, Any] | Amounts | None = None) -> None:
        action = self.action(action_id)
        charged = actual if isinstance(actual, Amounts) else Amounts.parse(actual, "actual")
        if action.state == STATE_SETTLED:
            if action.charged != charged:
                raise InvalidTransition("action already settled with different amounts")
            return
        if action.state not in _IN_FLIGHT:
            raise InvalidTransition(f"cannot settle action in state {action.state!r}")
        self._apply_all(
            self.log.append_batch(
            [
                NewEvent(
                    kind="action.settled",
                    producer="harness",
                    run_id=self.run_id,
                    attempt_id=action.attempt_id,
                    payload={"action_id": action_id, "actual": charged.as_dict()},
                ),
                NewEvent(
                    kind="budget.released",
                    producer="harness",
                    run_id=self.run_id,
                    attempt_id=action.attempt_id,
                    payload={"action_id": action_id, "amounts": action.reserved.as_dict()},
                ),
                NewEvent(
                    kind="budget.charged",
                    producer="harness",
                    run_id=self.run_id,
                    attempt_id=action.attempt_id,
                    payload={"action_id": action_id, "amounts": charged.as_dict()},
                ),
            ]
            )
        )

    def mark_unknown(
        self, action_id: str, reason: str, *, severity: str = "benign"
    ) -> ActionState:
        if severity not in UNKNOWN_SEVERITIES:
            raise ValueError(f"unknown severity {severity!r}")
        action = self.action(action_id)
        if action.state == STATE_UNKNOWN:
            return action
        if action.state not in _IN_FLIGHT:
            raise InvalidTransition(f"cannot mark action in state {action.state!r} unknown")
        self._apply(
            self.log.append(
                NewEvent(
                    kind="action.unknown",
                    producer="harness",
                    run_id=self.run_id,
                    attempt_id=action.attempt_id,
                    payload={"action_id": action_id, "reason": reason, "severity": severity},
                )
            )
        )
        return self.action(action_id)

    def reconcile(
        self,
        action_id: str,
        *,
        outcome: str,
        actual: Mapping[str, Any] | Amounts | None = None,
    ) -> None:
        if outcome not in RECONCILE_OUTCOMES:
            raise ValueError(f"reconcile outcome {outcome!r}")
        action = self.action(action_id)
        if action.state == STATE_RECONCILED:
            return
        if action.state != STATE_UNKNOWN:
            raise InvalidTransition(f"cannot reconcile action in state {action.state!r}")
        charged = (
            (actual if isinstance(actual, Amounts) else Amounts.parse(actual, "actual"))
            if outcome == "applied"
            else ZERO
        )
        events = [
            NewEvent(
                kind="action.reconciled",
                producer="harness",
                run_id=self.run_id,
                attempt_id=action.attempt_id,
                payload={
                    "action_id": action_id,
                    "outcome": outcome,
                    "actual": charged.as_dict(),
                },
            ),
            NewEvent(
                kind="budget.released",
                producer="harness",
                run_id=self.run_id,
                attempt_id=action.attempt_id,
                payload={"action_id": action_id, "amounts": action.reserved.as_dict()},
            ),
        ]
        if outcome == "applied":
            events.append(
                NewEvent(
                    kind="budget.charged",
                    producer="harness",
                    run_id=self.run_id,
                    attempt_id=action.attempt_id,
                    payload={"action_id": action_id, "amounts": charged.as_dict()},
                )
            )
        self._apply_all(self.log.append_batch(events))

    def charge(self, usage: Mapping[str, Any] | Amounts, *, claim: NewEvent | None = None) -> None:
        """Commit the measurement and its debit together, including on replay."""
        amount = usage if isinstance(usage, Amounts) else Amounts.parse(usage, "usage")
        if amount == ZERO:
            if claim is not None:
                self.log.append(claim)
            return
        source = claim.event_id if claim else None
        debit = NewEvent(
            kind="budget.charged", producer="harness", run_id=self.run_id,
            event_id=f"usage:{source}" if source else None, causation_id=source,
            payload={"action_id": None, "amounts": amount.as_dict()},
        )
        batch = [claim, debit] if claim is not None else [debit]
        self._apply(self.log.append_batch(batch)[-1])

    def recover_pending(self, *, reason: str = "crash_recovery") -> tuple[str, ...]:
        """Turn every in-flight action into an explicit unknown; never replay it."""
        recovered = []
        for action in self.in_flight():
            self.mark_unknown(action.action_id, reason)
            recovered.append(action.action_id)
        return tuple(recovered)

    # -- reducer --------------------------------------------------------
    def _rebuild(self) -> None:
        self._apply_all(self.log.records())

    def _apply_all(self, events: Iterable[Event]) -> None:
        for event in events:
            self._apply(event)

    def _apply(self, event: Event) -> None:
        if event.kind == "lease.issued":
            data = event.payload
            self._leases[data["lease_id"]] = Lease(
                lease_id=data["lease_id"],
                attempt_id=event.attempt_id or data.get("attempt_id", ""),
                effects=frozenset(data.get("effects", ())),
                network=str(data.get("network", "none")),
                expires_at=float(data.get("expires_at", 0.0)),
            )
        elif event.kind == "action.admitted":
            data = event.payload
            reserved = Amounts.parse(data.get("reserved"), "reserved")
            self._actions[data["action_id"]] = ActionState(
                action_id=data["action_id"],
                effect=str(data["effect"]),
                digest=str(data["digest"]),
                lease_id=str(data["lease_id"]),
                attempt_id=event.attempt_id or "",
                state=STATE_ADMITTED,
                reserved=reserved,
                charged=ZERO,
                severity=None,
                reason=None,
            )
            self._seen_intents[str(data["digest"])] = str(data["action_id"])
        elif event.kind == "action.dispatched":
            self._transition(event.payload["action_id"], STATE_DISPATCHED)
        elif event.kind == "action.settled":
            action = self.action(str(event.payload["action_id"]))
            self._actions[action.action_id] = _replace(
                action,
                state=STATE_SETTLED,
                charged=Amounts.parse(event.payload.get("actual"), "actual"),
            )
        elif event.kind == "action.unknown":
            action = self.action(str(event.payload["action_id"]))
            self._actions[action.action_id] = _replace(
                action,
                state=STATE_UNKNOWN,
                severity=str(event.payload.get("severity", "benign")),
                reason=str(event.payload.get("reason", "")),
            )
        elif event.kind == "action.reconciled":
            action = self.action(str(event.payload["action_id"]))
            applied = event.payload.get("outcome") == "applied"
            self._actions[action.action_id] = _replace(
                action,
                state=STATE_RECONCILED,
                charged=(
                    Amounts.parse(event.payload.get("actual"), "actual") if applied else ZERO
                ),
            )
        elif event.kind == "budget.reserved":
            self._reserved = self._reserved.plus(
                Amounts.parse(event.payload.get("amounts"), "reserved")
            )
        elif event.kind == "budget.released":
            self._reserved = self._reserved.minus(
                Amounts.parse(event.payload.get("amounts"), "released")
            )
        elif event.kind == "budget.charged":
            if event.seq <= self._last_debit:
                return
            self._last_debit = event.seq
            self._charged = self._charged.plus(
                Amounts.parse(event.payload.get("amounts"), "charged")
            )

    def _transition(self, action_id: str, state: str) -> None:
        action = self.action(str(action_id))
        self._actions[action.action_id] = _replace(action, state=state)


def _replace(action: ActionState, **changes: Any) -> ActionState:
    return ActionState(
        action_id=changes.get("action_id", action.action_id),
        effect=changes.get("effect", action.effect),
        digest=changes.get("digest", action.digest),
        lease_id=changes.get("lease_id", action.lease_id),
        attempt_id=changes.get("attempt_id", action.attempt_id),
        state=changes.get("state", action.state),
        reserved=changes.get("reserved", action.reserved),
        charged=changes.get("charged", action.charged),
        severity=changes.get("severity", action.severity),
        reason=changes.get("reason", action.reason),
    )
