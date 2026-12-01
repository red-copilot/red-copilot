"""Core loop end to end: ingest untrusted events, admit effects, stop on bounds."""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from typing import Any

from harness.core import (
    CoreLoop,
    Effects,
    EventLog,
    VerdictAuthority,
    intent_digest,
)


@dataclass(frozen=True)
class FakeEvent:
    type: str
    data: dict[str, Any]
    event_id: str | None = None


class FakeSession:
    def __init__(self, events: list[FakeEvent]) -> None:
        self._events = events
        self.observed: list[Any] = []
        self.closed: str | None = None

    async def events(self):
        for event in self._events:
            yield event

    async def observe(self, observation: Any) -> None:
        self.observed.append(observation)

    async def close(self, reason: str) -> None:
        self.closed = reason


def _action_id(effect: str, payload: dict[str, Any]) -> str:
    return f"act_{intent_digest(effect, payload)[:20]}"


def _loop(tmp_path: Path, **kwargs) -> tuple[EventLog, Effects, CoreLoop]:
    log = EventLog(tmp_path / "core.db", run_id="run-1")
    effects = Effects(log, limits=kwargs.pop("limits", None))
    loop = CoreLoop(log=log, effects=effects, **kwargs)
    return log, effects, loop


async def test_intent_result_and_usage_are_recorded_end_to_end(tmp_path: Path) -> None:
    payload = {"cmd": "id"}
    action_id = _action_id("shell", payload)
    log, effects, loop = _loop(tmp_path, limits={"tokens": 100})
    session = FakeSession(
        [
            FakeEvent("action.intent", {"effect": "shell", "payload": payload}, "e1"),
            FakeEvent("tool.result", {"action_id": action_id, "actual": {"tokens": 5}}, "e2"),
            FakeEvent("model.usage", {"tokens": 3}, "e3"),
            FakeEvent("agent.settled", {}, "e4"),
        ]
    )
    result = await loop.run(session)
    assert result.reason == "session_ended"
    assert effects.charged.tokens == 8
    assert effects.reserved.tokens == 0
    assert effects.action(action_id).state == "settled"
    assert result.view.terminal_reason == "session_ended"
    assert session.closed == "session_ended"
    kinds = [event.kind for event in log.records()]
    assert kinds.count("claim.recorded") == 4
    assert "session.context_delivered" in kinds
    log.close()


async def test_budget_exhaustion_is_the_only_inferred_stop(tmp_path: Path) -> None:
    log, effects, loop = _loop(tmp_path, limits={"tokens": 10})
    session = FakeSession([FakeEvent("model.usage", {"tokens": 10}, "e1")])
    result = await loop.run(session)
    assert result.reason == "budget_exhausted"
    assert result.view.terminal_reason == "budget_exhausted"
    assert session.closed == "budget_exhausted"
    log.close()


async def test_an_unsafe_unknown_stops_the_run(tmp_path: Path) -> None:
    payload = {"cmd": "rm -rf /tmp/x"}
    action_id = _action_id("shell", payload)
    log, effects, loop = _loop(tmp_path)
    session = FakeSession(
        [
            FakeEvent("action.intent", {"effect": "shell", "payload": payload}, "e1"),
            FakeEvent(
                "tool.result",
                {"action_id": action_id, "error": "timeout", "severity": "unsafe"},
                "e2",
            ),
        ]
    )
    result = await loop.run(session)
    assert result.reason == "unsafe_unknown"
    assert effects.action(action_id).state == "unknown"
    assert effects.reserved == effects.action(action_id).reserved
    log.close()


async def test_a_benign_unknown_does_not_stop_the_run(tmp_path: Path) -> None:
    payload = {"cmd": "id"}
    action_id = _action_id("shell", payload)
    log, effects, loop = _loop(tmp_path)
    session = FakeSession(
        [
            FakeEvent("action.intent", {"effect": "shell", "payload": payload}, "e1"),
            FakeEvent("tool.result", {"action_id": action_id, "error": "timeout"}, "e2"),
        ]
    )
    result = await loop.run(session)
    assert result.reason == "session_ended"
    assert effects.action(action_id).state == "unknown"
    log.close()


async def test_an_authorized_verdict_closes_the_objective(tmp_path: Path) -> None:
    log, effects, loop = _loop(tmp_path, authority=VerdictAuthority("verifier.local"))
    loop.record_observation(
        observation_id="obs-1",
        producer="harness.verifier",
        kind="http.status",
        payload={"status": 200},
    )
    loop.record_evidence(
        evidence_id="ev-1",
        proposition="objective",
        observations=("obs-1",),
        producer="harness.verifier",
        supports=True,
    )
    from harness.core import Evidence, Observation

    verdict = loop.authority.decide(
        "objective",
        [Evidence("ev-1", "objective", ("obs-1",), "harness.verifier", True)],
        {"obs-1": Observation("obs-1", "harness.verifier", "http.status", {"status": 200})},
    )
    loop.record_verdict(verdict)
    session = FakeSession([FakeEvent("claim", {"text": "done"}, "e1")])
    result = await loop.run(session)
    assert result.reason == "objective_closed"
    assert result.view.verdict is not None
    assert result.view.verdict.status == "verified"
    log.close()


async def test_agent_text_and_tool_exit_never_close_the_objective(tmp_path: Path) -> None:
    log, effects, loop = _loop(tmp_path)
    session = FakeSession(
        [
            FakeEvent("goal.completed", {"objective": "done"}, "e1"),
            FakeEvent("tool.result", {"exit_code": 0, "status": "accepted"}, "e2"),
            FakeEvent("agent.settled", {"text": "I verified the flag"}, "e3"),
        ]
    )
    result = await loop.run(session)
    assert result.view.verdict is None
    assert not result.view.objective_closed()
    assert result.reason == "session_ended"
    log.close()


async def test_replayed_event_ids_are_idempotent(tmp_path: Path) -> None:
    log, effects, loop = _loop(tmp_path)
    event = FakeEvent("claim", {"text": "same"}, "e1")
    session = FakeSession([event, event])
    await loop.run(session)
    claims = [e for e in log.records() if e.kind == "claim.recorded"]
    assert len(claims) == 1
    log.close()


async def test_a_terminal_run_does_not_execute_again(tmp_path: Path) -> None:
    log, effects, loop = _loop(tmp_path)
    await loop.run(FakeSession([FakeEvent("claim", {"text": "one"}, "e1")]))
    before = len(log.records())
    second = await loop.run(FakeSession([FakeEvent("claim", {"text": "two"}, "e2")]))
    assert second.reason == "session_ended"
    assert len(log.records()) == before
    log.close()


async def test_recovery_turns_in_flight_actions_into_unknown(tmp_path: Path) -> None:
    log, effects, _ = _loop(tmp_path)
    admission = effects.admit(loop_lease(effects), effect="shell", payload={"cmd": "id"})
    assert admission.action_id is not None
    effects.mark_dispatched(admission.action_id)
    log.close()

    reopened = EventLog(tmp_path / "core.db", run_id="run-1")
    effects = Effects(reopened)
    loop = CoreLoop(log=reopened, effects=effects)
    result = await loop.run(FakeSession([]))
    assert result.recovered_unknown == (admission.action_id,)
    assert effects.action(admission.action_id).state == "unknown"
    reopened.close()


def loop_lease(effects: Effects) -> str:
    return effects.issue_lease("attempt-1", effects=("shell",), ttl_seconds=600).lease_id


async def test_context_is_bounded_and_contains_no_advice(tmp_path: Path) -> None:
    log, effects, loop = _loop(tmp_path, context_chars=200)
    session = FakeSession(
        [
            FakeEvent("claim", {"text": "x" * 5000}, "e1"),
            FakeEvent("agent.settled", {}, "e2"),
        ]
    )
    await loop.run(session)
    assert session.observed
    text = session.observed[-1].data["text"]
    assert len(text) <= 200
    assert "truncated" in text
    assert "you should" not in text.lower()
    log.close()
