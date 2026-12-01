"""Evidence and stop law: only an authorized verdict closes the objective."""

from __future__ import annotations

import pytest

from harness.core import (
    Bounds,
    EventLog,
    Evidence,
    Observation,
    SolverAction,
    TrustViolation,
    VerdictAuthority,
    VerdictStatus,
    stop_decision,
)


def _observation(observation_id: str = "obs-1", producer: str = "harness.probe") -> Observation:
    return Observation(
        observation_id=observation_id,
        producer=producer,
        kind="http.status",
        payload={"status": 200},
    )


def _evidence(
    *observations: str,
    producer: str = "harness.verifier",
    supports: bool = True,
    evidence_id: str = "ev-1",
) -> Evidence:
    return Evidence(
        evidence_id=evidence_id,
        proposition="target exploitable",
        observations=observations,
        producer=producer,
        supports=supports,
    )


def test_no_evidence_is_inconclusive() -> None:
    authority = VerdictAuthority("verifier.local")
    verdict = authority.decide("target exploitable", [], {})
    assert verdict.status is VerdictStatus.INCONCLUSIVE
    assert verdict.reason == "no_evidence"


def test_evidence_without_a_known_observation_is_inconclusive() -> None:
    authority = VerdictAuthority("verifier.local")
    verdict = authority.decide("p", [_evidence("missing")], {})
    assert verdict.status is VerdictStatus.INCONCLUSIVE
    assert verdict.reason == "missing_observation:missing"


def test_an_unauthorized_evidence_producer_is_a_trust_violation() -> None:
    authority = VerdictAuthority("verifier.local")
    with pytest.raises(TrustViolation):
        authority.decide("p", [_evidence("obs-1", producer="agent")], {"obs-1": _observation()})


def test_an_agent_authored_observation_cannot_be_referenced() -> None:
    authority = VerdictAuthority("verifier.local")
    observations = {"obs-1": _observation(producer="agent")}
    with pytest.raises(TrustViolation):
        authority.decide("p", [_evidence("obs-1")], observations)


def test_all_supporting_evidence_verifies_and_all_refuting_refutes() -> None:
    authority = VerdictAuthority("verifier.local")
    observations = {"obs-1": _observation(), "obs-2": _observation("obs-2", "harness.evaluator")}
    verified = authority.decide(
        "p",
        [
            _evidence("obs-1", evidence_id="ev-1"),
            _evidence("obs-2", producer="harness.evaluator", evidence_id="ev-2"),
        ],
        observations,
    )
    assert verified.status is VerdictStatus.VERIFIED
    refuted = authority.decide("p", [_evidence("obs-1", supports=False)], observations)
    assert refuted.status is VerdictStatus.REFUTED


def test_contradictory_evidence_is_inconclusive() -> None:
    authority = VerdictAuthority("verifier.local")
    observations = {"obs-1": _observation(), "obs-2": _observation("obs-2")}
    verdict = authority.decide(
        "p",
        [
            _evidence("obs-1", evidence_id="ev-1", supports=True),
            _evidence("obs-2", evidence_id="ev-2", supports=False),
        ],
        observations,
    )
    assert verdict.status is VerdictStatus.INCONCLUSIVE
    assert verdict.reason == "contradictory"


def test_an_agent_cannot_append_a_verdict_event(tmp_path) -> None:
    from harness.core import NewEvent

    log = EventLog(tmp_path / "core.db", run_id="run-1")
    with pytest.raises(TrustViolation):
        log.append(
            NewEvent(kind="verdict.recorded", producer="agent", run_id="run-1", payload={})
        )
    assert log.records() == ()
    log.close()


def test_the_stop_law_reads_only_external_bounds() -> None:
    cases = [
        (Bounds(), "within_bounds"),
        (Bounds(cancelled=True), "cancelled"),
        (Bounds(objective_closed=True), "objective_closed"),
        (Bounds(unsafe_unknown=True), "unsafe_unknown"),
        (Bounds(deadline_exceeded=True), "deadline_exceeded"),
        (Bounds(remaining_budget_fraction=0.0), "budget_exhausted"),
        (Bounds(consecutive_refusals=3, max_consecutive_refusals=3), "provider_refusal"),
    ]
    for bounds, reason in cases:
        decision = stop_decision(bounds)
        assert decision.reason == reason
        assert decision.action is (
            SolverAction.CONTINUE if reason == "within_bounds" else SolverAction.STOP
        )


def test_the_stop_law_is_total_and_deterministic() -> None:
    bounds = Bounds(remaining_budget_fraction=0.25, deadline_exceeded=False)
    assert stop_decision(bounds) == stop_decision(bounds)
    with pytest.raises(ValueError):
        stop_decision(Bounds(remaining_budget_fraction=float("nan")))
    with pytest.raises(ValueError):
        stop_decision(Bounds(consecutive_refusals=-1))
    with pytest.raises(ValueError):
        stop_decision(Bounds(max_consecutive_refusals=True))
