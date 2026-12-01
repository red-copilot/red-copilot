"""The Pi-to-core mapping: only effects the Harness enforces leave the claim tier."""

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
from typing import Any

import pytest

from harness.benchmark import core_session
from harness.core import Effects, EventLog, TrustViolation


@dataclass(frozen=True)
class FakeEvent:
    type: str
    data: dict[str, Any]
    event_id: str | None = None


def _effects(tmp_path: Path, **limits: float) -> tuple[EventLog, Effects, str]:
    log = EventLog(tmp_path / "core.db", run_id="run-map")
    effects = Effects(log, limits=limits or None)
    lease = effects.issue_lease("attempt_1")
    return log, effects, lease.lease_id


def test_tool_call_becomes_an_admitted_intent_with_a_reservation(tmp_path: Path) -> None:
    log, effects, lease_id = _effects(tmp_path, tool_calls=5)
    translated = core_session.translate(
        FakeEvent("tool.call", {"tool": "bash", "tool_call_id": "c1"}, "e1")
    )
    assert translated is not None
    assert translated.type == "action.intent"
    assert translated.data["effect"] == core_session.TOOL_EFFECT
    assert translated.data["requested"] == {"tool_calls": 1}

    admission = effects.admit(
        lease_id,
        effect=translated.data["effect"],
        payload=translated.data["payload"],
        requested=translated.data["requested"],
    )
    assert admission.allowed
    assert effects.reserved.tool_calls == 1
    # The result event can name the action id without threading admission state.
    assert admission.action_id == core_session.tool_action_id("c1", "bash")
    log.close()


def test_tool_result_settles_the_matching_action(tmp_path: Path) -> None:
    log, effects, lease_id = _effects(tmp_path, tool_calls=5)
    payload = core_session.tool_payload("c1", "bash")
    admission = effects.admit(
        lease_id, effect=core_session.TOOL_EFFECT, payload=payload, requested={"tool_calls": 1}
    )
    assert admission.allowed and admission.action_id is not None

    translated = core_session.translate(
        FakeEvent("tool.result", {"tool": "bash", "tool_call_id": "c1"}, "e2")
    )
    assert translated is not None
    assert translated.data["action_id"] == admission.action_id
    effects.settle(translated.data["action_id"], translated.data["actual"])
    assert effects.action(admission.action_id).state == "settled"
    assert effects.charged.tool_calls == 1
    assert effects.reserved.tool_calls == 0
    log.close()


def test_a_timed_out_tool_is_an_unknown_not_a_clean_failure(tmp_path: Path) -> None:
    translated = core_session.translate(
        FakeEvent(
            "tool.result",
            {
                "tool": "bash",
                "tool_call_id": "c1",
                "timed_out": True,
                "failure_class": "timeout",
                "severity": "unsafe",
            },
            "e2",
        )
    )
    assert translated is not None
    assert translated.data["error"] == "timeout"
    assert translated.data["severity"] == "unsafe"


def test_model_usage_maps_onto_the_four_budget_dimensions() -> None:
    translated = core_session.translate(
        FakeEvent(
            "model.usage",
            {"total_tokens": 1234, "cost_usd": 0.02, "input_tokens": 1000},
            "e3",
        )
    )
    assert translated is not None
    assert translated.data == {"tokens": 1234.0, "model_calls": 1.0, "cost_usd": 0.02}


def test_negative_or_missing_usage_contributes_zero() -> None:
    translated = core_session.translate(
        FakeEvent("model.usage", {"total_tokens": -5, "cost_usd": "x"}, "e3")
    )
    assert translated is not None
    assert translated.data["tokens"] == 0.0
    assert translated.data["cost_usd"] == 0.0


def test_only_an_explicit_provider_refusal_is_counted() -> None:
    refusal = core_session.translate(
        FakeEvent("model.response", {"refusal": True, "refusal_reason": "policy"}, "e4")
    )
    assert refusal is not None and refusal.type == "provider.refusal"
    # An upstream failure is not a refusal: it must not feed the refusal ceiling.
    failure = core_session.translate(
        FakeEvent("model.response", {"stop_reason": "error"}, "e5")
    )
    assert failure is not None and failure.type == "model.response"


def test_an_event_without_an_id_or_payload_is_dropped() -> None:
    assert core_session.translate(FakeEvent("tool.call", {})) is None
    assert core_session.translate(FakeEvent("", {"tool_call_id": "c1"})) is None
    assert core_session.translate(object()) is None


def test_agent_input_cannot_be_upgraded_above_the_claim_tier(tmp_path: Path) -> None:
    """The mapping cannot write observation/evidence/verdict as the agent."""
    log, _, _ = _effects(tmp_path)
    with pytest.raises(TrustViolation):
        log.append(
            core_session_log_event("observation.recorded", producer="agent")
        )
    log.close()


def core_session_log_event(kind: str, *, producer: str):
    from harness.core import NewEvent

    return NewEvent(kind=kind, producer=producer, run_id="run-map", payload={})


def test_budget_limits_only_include_declared_dimensions() -> None:
    from harness.models import BudgetSpec

    limits = core_session.core_limits(
        BudgetSpec(wall_time=60, max_tokens=100, max_tool_calls=3)
    )
    assert limits == {"tokens": 100.0, "tool_calls": 3.0}
