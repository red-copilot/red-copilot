"""Effect authority: reserve before dispatch, unknown never replays itself."""

from __future__ import annotations

import math
from pathlib import Path

import pytest

from harness.core import Amounts, Effects, EventLog, InvalidTransition


def _open(tmp_path: Path, *, limits: dict | None = None) -> tuple[EventLog, Effects]:
    log = EventLog(tmp_path / "core.db", run_id="run-1")
    return log, Effects(log, limits=limits)


def _lease(effects: Effects) -> str:
    return effects.issue_lease("attempt-1", effects=("shell", "model"), ttl_seconds=600).lease_id


def test_admission_reserves_before_dispatch(tmp_path: Path) -> None:
    log, effects = _open(tmp_path, limits={"tokens": 100})
    admission = effects.admit(
        _lease(effects),
        effect="shell",
        payload={"cmd": "id"},
        requested={"tokens": 30},
    )
    assert admission.allowed
    assert admission.action_id is not None
    assert effects.reserved.tokens == 30
    assert effects.remaining().tokens == 70
    assert effects.action(admission.action_id).state == "admitted"
    kinds = [event.kind for event in log.records()]
    assert kinds.index("action.admitted") < kinds.index("budget.reserved")
    log.close()


def test_a_reservation_over_the_ceiling_is_denied(tmp_path: Path) -> None:
    log, effects = _open(tmp_path, limits={"tokens": 10})
    admission = effects.admit(
        _lease(effects), effect="shell", payload={"cmd": "id"}, requested={"tokens": 11}
    )
    assert not admission.allowed
    assert admission.reason == "tokens"
    assert effects.reserved == Amounts()
    assert [event.kind for event in log.records()][-1] == "action.denied"
    log.close()


def test_the_same_intent_is_never_admitted_twice(tmp_path: Path) -> None:
    log, effects = _open(tmp_path)
    lease = _lease(effects)
    first = effects.admit(lease, effect="shell", payload={"cmd": "id"})
    second = effects.admit(lease, effect="shell", payload={"cmd": "id"})
    assert first.allowed and not second.allowed
    assert second.reason == "duplicate_intent"
    log.close()


def test_an_expired_or_narrow_lease_denies(tmp_path: Path) -> None:
    log, effects = _open(tmp_path)
    expired = effects.issue_lease("a", effects=("shell",), ttl_seconds=0).lease_id
    assert effects.admit(expired, effect="shell").reason == "lease_expired"
    narrow = effects.issue_lease("b", effects=("shell",)).lease_id
    assert effects.admit(narrow, effect="model").reason == "effect_not_allowed"
    assert effects.admit("missing", effect="shell").reason == "unknown_lease"
    log.close()


def test_settlement_releases_the_reservation_and_charges_actual(tmp_path: Path) -> None:
    log, effects = _open(tmp_path, limits={"tokens": 100})
    admission = effects.admit(
        _lease(effects), effect="shell", payload={"cmd": "id"}, requested={"tokens": 30}
    )
    assert admission.action_id is not None
    effects.mark_dispatched(admission.action_id)
    effects.settle(admission.action_id, {"tokens": 12})
    assert effects.reserved == Amounts()
    assert effects.charged.tokens == 12
    assert effects.action(admission.action_id).state == "settled"
    effects.settle(admission.action_id, {"tokens": 12})  # idempotent replay
    with pytest.raises(InvalidTransition):
        effects.settle(admission.action_id, {"tokens": 99})
    log.close()


def test_unknown_holds_the_reservation_and_blocks_a_replay(tmp_path: Path) -> None:
    log, effects = _open(tmp_path, limits={"tokens": 100})
    lease = _lease(effects)
    admission = effects.admit(
        lease, effect="shell", payload={"cmd": "id"}, requested={"tokens": 30}
    )
    assert admission.action_id is not None
    effects.mark_dispatched(admission.action_id)
    effects.mark_unknown(admission.action_id, "timeout", severity="benign")
    assert effects.reserved.tokens == 30
    assert effects.action(admission.action_id).state == "unknown"
    replay = effects.admit(lease, effect="shell", payload={"cmd": "id"})
    assert not replay.allowed
    assert replay.reason == "duplicate_intent"
    log.close()


def test_reconcile_applied_charges_and_not_applied_releases(tmp_path: Path) -> None:
    log, effects = _open(tmp_path, limits={"tokens": 100})
    admission = effects.admit(
        _lease(effects), effect="shell", payload={"cmd": "id"}, requested={"tokens": 30}
    )
    assert admission.action_id is not None
    effects.mark_unknown(admission.action_id, "lost")
    effects.reconcile(admission.action_id, outcome="applied", actual={"tokens": 5})
    assert effects.reserved == Amounts()
    assert effects.charged.tokens == 5
    assert effects.action(admission.action_id).state == "reconciled"
    log.close()

    log, effects = _open(tmp_path / "other", limits={"tokens": 100})
    admission = effects.admit(
        _lease(effects), effect="shell", payload={"cmd": "id"}, requested={"tokens": 30}
    )
    assert admission.action_id is not None
    effects.mark_unknown(admission.action_id, "lost")
    effects.reconcile(admission.action_id, outcome="not_applied")
    assert effects.reserved == Amounts()
    assert effects.charged == Amounts()
    log.close()


def test_crash_recovery_marks_unknown_and_never_re_admits(tmp_path: Path) -> None:
    log, effects = _open(tmp_path)
    lease = _lease(effects)
    admission = effects.admit(lease, effect="shell", payload={"cmd": "id"})
    assert admission.action_id is not None
    effects.mark_dispatched(admission.action_id)
    log.close()  # crash before feedback

    reopened = EventLog(tmp_path / "core.db", run_id="run-1")
    recovered = Effects(reopened)
    assert recovered.in_flight()
    assert recovered.recover_pending() == (admission.action_id,)
    assert recovered.action(admission.action_id).state == "unknown"
    assert not recovered.admit(lease, effect="shell", payload={"cmd": "id"}).allowed
    assert recovered.recover_pending() == ()
    reopened.verify()
    reopened.close()


def test_unsafe_unknown_is_visible_to_the_stop_law(tmp_path: Path) -> None:
    log, effects = _open(tmp_path)
    admission = effects.admit(_lease(effects), effect="shell", payload={"cmd": "rm"})
    assert admission.action_id is not None
    effects.mark_unknown(admission.action_id, "no_feedback", severity="unsafe")
    assert [a.action_id for a in effects.unsafe_unknown()] == [admission.action_id]
    log.close()


@pytest.mark.parametrize("amount", [-1.0, math.nan, math.inf])
def test_invalid_amounts_fail_closed(tmp_path: Path, amount: float) -> None:
    log, effects = _open(tmp_path)
    with pytest.raises(ValueError):
        effects.admit(
            _lease(effects), effect="shell", requested={"tokens": amount}
        )
    log.close()


def test_unknown_dimensions_fail_closed(tmp_path: Path) -> None:
    log, effects = _open(tmp_path)
    with pytest.raises(ValueError):
        effects.admit(_lease(effects), effect="shell", requested={"widgets": 1})
    log.close()


def test_usage_is_charged_against_the_ceiling(tmp_path: Path) -> None:
    log, effects = _open(tmp_path, limits={"tokens": 10})
    effects.charge({"tokens": 10})
    assert effects.remaining_fraction() == 0
    effects.charge({"tokens": 0})
    assert len([e for e in log.records() if e.kind == "budget.charged"]) == 1
    log.close()
