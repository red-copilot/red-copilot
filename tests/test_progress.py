"""The progress ledger records the typed contracts, never a duck-typed stand-in.

``record_intent`` and ``record_verification`` are internal APIs with exactly one
producer each (``TypedACI`` and ``ActionVerifier``). Accepting anything with a
``model_dump`` attribute - and silently falling back to ``dict(...)`` - hid a
type drift instead of failing on it, so the probes below pin the strict
contract: a plain mapping is rejected rather than coerced into progress state.
"""
import pytest
from datetime import UTC, datetime

from harness.agent_events import ActionIntentPayload
from harness.progress import ProgressLedger
from harness.verification import ActionVerdict, EvidenceRef


def _verdict() -> ActionVerdict:
    evidence = EvidenceRef(
        evidence_id="sha256:probe",
        run_id="run-1",
        action_id="call-1",
        producer="tool_adapter",
        captured_at=datetime.now(UTC),
        world_revision=2,
        artifact_ref="artifact://probe",
        artifact_hash="a" * 64,
    )
    return ActionVerdict(
        run_id="run-1",
        action_id="call-1",
        producer="tool_adapter",
        captured_at=evidence.captured_at,
        world_revision=2,
        execution_status="succeeded",
        status="verified",
        evidence=[evidence],
        actual_observation="service answered an independent probe",
    )


def test_record_intent_projects_the_typed_payload() -> None:
    ledger = ProgressLedger()
    ledger.record_intent(
        ActionIntentPayload(
            action_id="action-1",
            skill_id="recon",
            subgoal_id="subgoal-1",
            expected_observations=["banner", "version"],
        )
    )

    assert ledger.action_intent is not None
    assert ledger.action_intent["action_id"] == "action-1"
    assert ledger.action_intent["skill_id"] == "recon"
    assert ledger.current_subgoal == "subgoal-1"
    assert ledger.expected_observation == "banner"
    assert ledger.actual_observation is None


def test_record_intent_without_expectations_clears_the_expected_observation() -> None:
    ledger = ProgressLedger(expected_observation="stale banner")

    ledger.record_intent(ActionIntentPayload(action_id="action-1"))

    assert ledger.expected_observation is None
    assert ledger.current_subgoal is None


def test_record_intent_rejects_a_plain_mapping() -> None:
    ledger = ProgressLedger()

    with pytest.raises(AttributeError):
        ledger.record_intent({"skill_id": "recon"})  # type: ignore[arg-type]

    assert ledger.action_intent is None


def test_record_verification_projects_the_typed_verdict() -> None:
    ledger = ProgressLedger()

    ledger.record_verification(_verdict())

    assert ledger.last_verification is not None
    assert ledger.last_verification["status"] == "verified"
    assert ledger.verified_actions == 1


def test_record_verification_rejects_a_plain_mapping() -> None:
    ledger = ProgressLedger()

    with pytest.raises(AttributeError):
        ledger.record_verification({"status": "verified"})  # type: ignore[arg-type]

    assert ledger.last_verification is None
    assert ledger.verified_actions == 0
