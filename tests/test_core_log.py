"""Log contract: one writer, one order, one hash chain, no trust upgrade."""

from __future__ import annotations

import sqlite3
from contextlib import closing
from pathlib import Path

import pytest

from harness.core import (
    EventConflict,
    EventCorruption,
    EventLog,
    NewEvent,
    TrustViolation,
)


def _log(tmp_path: Path) -> EventLog:
    return EventLog(tmp_path / "core.db", run_id="run-1")


def _claim(event_id: str = "c1", text: str = "hello") -> NewEvent:
    return NewEvent(
        kind="claim.recorded",
        producer="agent",
        run_id="run-1",
        event_id=event_id,
        payload={"claim_id": event_id, "producer": "agent", "text": text},
    )


def test_append_assigns_contiguous_sequence_and_verifies(tmp_path: Path) -> None:
    log = _log(tmp_path)
    first = log.append(_claim("c1"))
    second = log.append(_claim("c2", "world"))
    assert (first.seq, second.seq) == (1, 2)
    assert second.prev_hash == first.record_hash
    log.verify()
    assert [event.event_id for event in log.records()] == ["c1", "c2"]
    log.close()


def test_reopen_continues_the_sequence_and_chain(tmp_path: Path) -> None:
    log = _log(tmp_path)
    log.append(_claim("c1"))
    head = log.head()
    log.close()

    reopened = _log(tmp_path)
    third = reopened.append(_claim("c3", "again"))
    assert third.seq == 2
    assert reopened.head()[0] == 2
    assert head[1] == third.prev_hash
    reopened.verify()
    reopened.close()


def test_same_event_id_and_content_is_idempotent(tmp_path: Path) -> None:
    log = _log(tmp_path)
    first = log.append(_claim("c1"))
    again = log.append(_claim("c1"))
    assert again.seq == first.seq
    assert len(log.records()) == 1
    log.close()


def test_same_event_id_with_different_content_is_a_conflict(tmp_path: Path) -> None:
    log = _log(tmp_path)
    log.append(_claim("c1"))
    with pytest.raises(EventConflict):
        log.append(_claim("c1", "different"))
    assert len(log.records()) == 1
    log.close()


def test_a_failing_batch_leaves_no_partial_write(tmp_path: Path) -> None:
    log = _log(tmp_path)
    with pytest.raises(EventConflict) as excinfo:
        log.append_batch([_claim("dup"), _claim("dup", "different")])
    assert "different content" in str(excinfo.value)
    assert log.records() == ()
    log.close()


@pytest.mark.parametrize(
    "kind",
    ["observation.recorded", "evidence.recorded", "verdict.recorded", "run.terminal"],
)
def test_an_agent_producer_cannot_write_above_the_claim_tier(
    tmp_path: Path, kind: str
) -> None:
    log = _log(tmp_path)
    with pytest.raises(TrustViolation):
        log.append(
            NewEvent(kind=kind, producer="agent", run_id="run-1", payload={})
        )
    assert log.records() == ()
    log.close()


def test_agent_sub_producers_are_still_agents(tmp_path: Path) -> None:
    log = _log(tmp_path)
    with pytest.raises(TrustViolation):
        log.append(
            NewEvent(
                kind="verdict.recorded",
                producer="agent:worker",
                run_id="run-1",
                payload={},
            )
        )
    log.close()


def test_tampered_payload_is_detected(tmp_path: Path) -> None:
    log = _log(tmp_path)
    log.append(_claim("c1"))
    log.close()
    with closing(sqlite3.connect(tmp_path / "core.db")) as conn:
        conn.execute(
            "UPDATE core_event SET payload = ? WHERE event_id = ?",
            ('{"claim_id":"c1","producer":"agent","text":"tampered"}', "c1"),
        )
        conn.commit()
    reopened = _log(tmp_path)
    with pytest.raises(EventCorruption):
        reopened.verify()
    reopened.close()


def test_unknown_kind_is_rejected(tmp_path: Path) -> None:
    log = _log(tmp_path)
    with pytest.raises(Exception) as excinfo:
        log.append(NewEvent(kind="made.up", producer="harness", run_id="run-1", payload={}))
    assert "unknown event kind" in str(excinfo.value)
    log.close()
