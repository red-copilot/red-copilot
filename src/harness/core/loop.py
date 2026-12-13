"""The core loop: consume untrusted events, write facts, enforce the stop law.

It does not plan, rank, steer or grade. It records what happened, admits
effects before they cross the boundary, closes the objective only on an
authorized verdict, and stops only on external bounds.
"""

from __future__ import annotations

import hashlib
import json
import time
from dataclasses import dataclass
from typing import Any, AsyncIterator, Callable, Mapping, Protocol

from .effect import Amounts, Effects, InvalidTransition
from .events import NewEvent, TrustViolation
from .evidence import Verdict, VerdictAuthority, VerdictStatus
from .law import Bounds, Decision, SolverAction, stop_decision
from .log import EventLog
from .view import RunView, build_view

TURN_BOUNDARY_EVENTS = frozenset({"agent.settled", "pi.agent_settled"})
USAGE_EVENTS = frozenset({"model.usage"})
REFUSAL_EVENTS = frozenset({"provider.refusal"})
INTENT_EVENTS = frozenset({"action.intent", "agent.action.intent"})
RESULT_EVENTS = frozenset({"tool.result"})


@dataclass(frozen=True, slots=True)
class ObservationMessage:
    """Harness-to-Agent message; only ``type`` and ``data`` are read."""

    type: str
    data: dict[str, Any]


class Session(Protocol):
    def events(self) -> AsyncIterator[Any]: ...

    async def observe(self, observation: Any) -> None: ...

    async def close(self, reason: str) -> None: ...


@dataclass(frozen=True, slots=True)
class RunResult:
    run_id: str
    reason: str
    view: RunView
    processed_events: int
    recovered_unknown: tuple[str, ...]


def _claim_digest(data: Mapping[str, Any]) -> str:
    """Keep event conflict detection without persisting arbitrary agent text."""
    raw = json.dumps(dict(data), sort_keys=True, ensure_ascii=True, default=str)
    return "sha256:" + hashlib.sha256(raw.encode()).hexdigest()


class CoreLoop:
    """One run, one log, one authority, one stop law."""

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
        clock: Callable[[], float] = time.monotonic,
        cancel: Callable[[], bool] | None = None,
    ) -> None:
        self.log = log
        self.effects = effects
        self.run_id = run_id or log.run_id
        self.authority = authority
        self.objective = objective
        self.lease_id = lease_id
        self.wall_time = wall_time
        self.context_chars = context_chars
        self.max_consecutive_refusals = max_consecutive_refusals
        self.clock = clock
        self.cancel = cancel
        self._started = clock()
        self._refusals = 0
        self._turn_boundary = False
        self._delivered = 0
        self._processed = 0
        self._recovered: tuple[str, ...] = ()

    def open(self) -> tuple[str, ...]:
        """Open the log and reconcile in-flight work. Idempotent on reopen."""
        if not self.log.records():
            self.log.append(
                NewEvent(
                    kind="run.opened",
                    producer="harness",
                    run_id=self.run_id,
                    payload={"run_id": self.run_id},
                )
            )
        recovered = self.effects.recover_pending()
        if self.lease_id is None:
            self.lease_id = self.effects.issue_lease("attempt_1").lease_id
        self._started = self.clock()
        return recovered

    def ingest(self, raw: Any) -> str | None:
        """Record one untrusted event and apply its effect on the authority.

        Callers that drive turns themselves use this instead of ``run``; the
        stop law is then consulted with ``decision``.
        """
        return self._ingest(raw)

    def decision(self) -> Decision:
        """The current stop decision over the externally observable bounds."""
        return stop_decision(self._bounds())

    def terminate(self, reason: str) -> RunResult:
        """Append the terminal record once and return the settled view."""
        self._terminate(reason)
        view = self._view()
        return RunResult(self.run_id, reason, view, self._processed, self._recovered)

    def view(self) -> RunView:
        return self._view()

    def deliver(self, session: Session) -> Any:
        """Render and deliver the current context; returns the awaitable."""
        return self._deliver(session, self._view())

    async def run(self, session: Session) -> RunResult:
        view = self._view()
        if view.terminal_reason is not None:
            return RunResult(self.run_id, view.terminal_reason, view, 0, ())
        recovered = self.open()
        self._recovered = recovered
        self._processed = 0
        reason = "session_ended"
        try:
            async for raw in session.events():
                self._processed += 1
                denial = self._ingest(raw)
                if denial is not None or self._turn_boundary:
                    await self._deliver(session, self._view())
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

    # -- ingest ---------------------------------------------------------
    def _ingest(self, raw: Any) -> str | None:
        """Record one untrusted event and apply its effect on the authority."""
        event_type = str(getattr(raw, "type", ""))
        data = getattr(raw, "data", None)
        if not event_type or not isinstance(data, Mapping):
            return None
        event_id = getattr(raw, "event_id", None)
        agent_event_id = f"agent:{event_id}" if event_id else None
        claim = NewEvent(
            kind="claim.recorded", producer="agent", run_id=self.run_id, event_id=agent_event_id,
            payload={"claim_id": agent_event_id or event_type, "producer": "agent",
                     "text": _claim_digest(data), "agent_type": event_type},
        )
        if event_type in USAGE_EVENTS:
            try:
                amount = Amounts.parse(data, "usage")
            except ValueError:
                self.log.append(claim)
            else:
                self.effects.charge(amount, claim=claim)
            return None
        self.log.append(claim)
        denial: str | None = None
        if event_type in INTENT_EVENTS:
            denial = self._admit(data)
        elif event_type in RESULT_EVENTS:
            self._settle(data)
            self._refusals = 0
        elif event_type in REFUSAL_EVENTS:
            self._refusals += 1
        if event_type in TURN_BOUNDARY_EVENTS:
            self._turn_boundary = True
        return denial

    def _admit(self, data: Mapping[str, Any]) -> str | None:
        effect = data.get("effect")
        if not isinstance(effect, str) or not effect or self.lease_id is None:
            return "invalid_intent"
        payload = data.get("payload", {})
        if not isinstance(payload, Mapping):
            return "invalid_intent"
        requested = data.get("requested")
        try:
            admission = self.effects.admit(
                self.lease_id,
                effect=effect,
                payload=payload,
                requested=requested if isinstance(requested, Mapping) else None,
            )
        except (ValueError, InvalidTransition):
            return "invalid_intent"
        return None if admission.allowed else admission.reason

    def _settle(self, data: Mapping[str, Any]) -> None:
        action_id = data.get("action_id")
        if not isinstance(action_id, str) or not action_id:
            return
        try:
            if data.get("error") or data.get("timed_out"):
                severity = data.get("severity", "benign")
                if severity not in {"benign", "unsafe"}:
                    severity = "benign"
                self.effects.mark_unknown(action_id, str(data.get("error", "no_result")),
                                          severity=severity)
            else:
                actual = data.get("actual")
                self.effects.settle(
                    action_id, actual if isinstance(actual, Mapping) else None
                )
        except InvalidTransition:
            return

    # -- control --------------------------------------------------------
    def _bounds(self) -> Bounds:
        event = self.log.latest_verdict()
        verdict = Verdict.from_payload(event.payload) if event is not None else None
        reached = self.wall_time is not None and self.clock() - self._started >= self.wall_time
        return Bounds(
            remaining_budget_fraction=self.effects.remaining_fraction(),
            deadline_exceeded=reached,
            cancelled=bool(self.cancel is not None and self.cancel()),
            objective_closed=verdict is not None and verdict.status is VerdictStatus.VERIFIED,
            unsafe_unknown=bool(self.effects.unsafe_unknown()),
            consecutive_refusals=self._refusals,
            max_consecutive_refusals=self.max_consecutive_refusals,
        )

    def _view(self) -> RunView:
        return build_view(self.log.records(), effects=self.effects, run_id=self.run_id)

    async def _deliver(self, session: Session, view: RunView) -> None:
        text = view.context(max_chars=self.context_chars)
        await session.observe(
            ObservationMessage(
                type="core.context",
                data={"text": text, "revision": view.event_count},
            )
        )
        self._delivered += 1
        self.log.append(
            NewEvent(
                kind="session.context_delivered",
                producer="harness",
                run_id=self.run_id,
                payload={"revision": view.event_count},
            )
        )

    def _terminate(self, reason: str) -> None:
        if self._view().terminal_reason is not None:
            return
        self.log.append(
            NewEvent(
                kind="run.terminal",
                producer="harness",
                run_id=self.run_id,
                payload={"reason": reason},
            )
        )

    # -- operator -------------------------------------------------------
    def operator_hint(self, text: str, *, hint_id: str) -> None:
        """Direction input, recorded as control; never a verdict."""
        if not text:
            raise ValueError("hint text is required")
        self.log.append(
            NewEvent(
                kind="hint.recorded",
                producer="operator",
                run_id=self.run_id,
                event_id=f"hint:{hint_id}",
                payload={"hint_id": hint_id, "text": text},
            )
        )

    def record_observation(
        self,
        *,
        observation_id: str,
        producer: str,
        kind: str,
        payload: Mapping[str, Any],
    ) -> None:
        """Record an independently produced observation; agent producers are refused."""
        self.log.append(
            NewEvent(
                kind="observation.recorded",
                producer=producer,
                run_id=self.run_id,
                event_id=f"obs:{observation_id}",
                payload={
                    "observation_id": observation_id,
                    "producer": producer,
                    "kind": kind,
                    "payload": dict(payload),
                },
            )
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
        self.log.append(
            NewEvent(
                kind="evidence.recorded",
                producer=producer,
                run_id=self.run_id,
                event_id=f"evidence:{evidence_id}",
                payload={
                    "evidence_id": evidence_id,
                    "proposition": proposition,
                    "observations": list(observations),
                    "producer": producer,
                    "supports": supports,
                },
            )
        )

    def record_verdict(self, verdict: Verdict) -> None:
        """Append an authorized verdict; only the authority can build one."""
        if self.authority is None:
            raise TrustViolation("no verdict authority is configured for this run")
        view = self._view()
        expected = self.authority.decide(
            self.objective or verdict.proposition, view.evidence,
            {item.observation_id: item for item in view.observations},
        )
        if verdict != expected:
            raise TrustViolation("verdict does not match this run's objective and evidence")
        self.log.append(
            NewEvent(
                kind="verdict.recorded",
                producer=verdict.authority,
                run_id=self.run_id,
                event_id=f"verdict:{verdict.verdict_id}",
                payload=verdict.as_payload(),
            )
        )
