"""Offline regression cases for the Harness integrity review."""

from types import SimpleNamespace
from unittest.mock import AsyncMock

import pytest

from harness.core import (
    CoreLoop,
    Effects,
    EventLog,
    Evidence,
    Observation,
    TrustViolation,
    VerdictAuthority,
)


def test_verdict_requires_same_proposition_and_committed_observation(tmp_path):
    authority = VerdictAuthority("harness.evaluator")
    obs = Observation("o", "harness.evaluator", "status", {})
    other = Evidence("a", "A", ("o",), "harness.evaluator", True)
    same = Evidence("b", "B", ("o",), "harness.evaluator", False)
    assert authority.decide("B", [other], {"o": obs}).status == "inconclusive"
    assert authority.decide("B", [other, same], {"o": obs}).status == "refuted"
    log = EventLog(tmp_path / "core.db", run_id="demo")
    try:
        loop = CoreLoop(log=log, effects=Effects(log), authority=authority)
        with pytest.raises(TrustViolation):
            loop.record_verdict(authority.decide("A", [other], {"o": obs}))
        assert not loop.view().objective_closed()
    finally:
        log.close()


@pytest.mark.parametrize(
    "row, expected",
    [
        ({"is_completed": "false", "correct_flag_count": 0, "flag_count": 1}, False),
        ({"correct_flag_count": 1}, False),
        ({"correct_flag_count": 0, "flag_count": -1}, False),
        ({"is_completed": False, "correct_flag_count": 1, "flag_count": 1}, False),
        ({"isCompleted": True, "correctFlagCount": 0, "flagCount": 2}, False),
        ({"isCompleted": True}, True),
        ({"correctFlagCount": "2", "flagCount": "2"}, True),
    ],
)
async def test_progress_contract(row, expected):
    import json
    import shutil
    import subprocess
    from pathlib import Path

    from harness.benchmark.arena_adapter import ArenaBenchmarkAdapter

    client = SimpleNamespace(solver_list_challenges=AsyncMock(return_value=[dict(row, id="d")]))
    adapter = ArenaBenchmarkAdapter(client, competition_id="c", attempt_id="a")
    session = SimpleNamespace(case_id="d", metadata={})
    assert (await adapter.evaluate(session)).success is expected
    node = shutil.which("node")
    if node is None:
        pytest.skip("Node.js is required for the packaged hosted driver")
    bundle = Path(__file__).parents[1] / "src/harness/hosted/agent.mjs"
    script = (
        "const m = await import(process.argv[1]);"
        "process.stdout.write(JSON.stringify(m.completed(JSON.parse(process.argv[2]))));"
    )
    result = subprocess.run(
        [
            node,
            "--input-type=module",
            "-e",
            script,
            bundle.as_uri(),
            json.dumps(row),
        ],
        capture_output=True,
        text=True,
        timeout=30,
        check=True,
    )
    assert json.loads(result.stdout) is expected


def test_ambiguous_or_absent_identifiers_never_match():
    from harness.benchmark.arena_adapter import ArenaBenchmarkAdapter

    match = ArenaBenchmarkAdapter._match_entry
    assert match([{"name": "other"}], challenge_id="a") is None
    assert match([{"id": "a"}, {"id": "a"}], challenge_id="a") is None
    assert match([{"id": "a"}, {"id": "b"}], challenge_id="a", code="b") is None
    assert match([{"id": ["a"]}], challenge_id="a") is None


def test_usage_replay_including_reopen(tmp_path):
    event = SimpleNamespace(type="model.usage", event_id="measure", data={"tokens": 10})
    for _ in range(2):
        log = EventLog(tmp_path / "ledger", run_id="demo")
        try:
            loop = CoreLoop(log=log, effects=Effects(log))
            for _ in range(10):
                loop.ingest(event)
            assert loop.effects.charged.tokens == 10
            assert len(loop.view().claims) == 1
            assert sum(r.kind == "budget.charged" for r in log.records()) == 1
        finally:
            log.close()


def test_usage_batch_is_atomic(tmp_path, monkeypatch):
    log = EventLog(tmp_path / "ledger", run_id="demo")
    commit = log.append_batch

    def interrupt(events):
        batch = tuple(events)
        if any(row.kind == "budget.charged" for row in batch):
            raise OSError("simulated write error")
        return commit(batch)

    monkeypatch.setattr(log, "append_batch", interrupt)
    try:
        loop = CoreLoop(log=log, effects=Effects(log))
        with pytest.raises(OSError):
            loop.ingest(SimpleNamespace(type="model.usage", event_id="m", data={"tokens": 3}))
        assert log.records() == ()
        assert loop.effects.charged.tokens == 0
    finally:
        log.close()


@pytest.mark.parametrize("op", ["remove", "upsert"])
def test_world_writer_ownership(tmp_path, op):
    from harness.world.sqlite import SQLiteWorldRepository

    store = SQLiteWorldRepository(tmp_path / "world.db")
    row = {"id": "o", "type": "example"}
    store.upsert("entity", row, actor="verifier")
    store.upsert("entity", dict(row, id="mine"), actor="agent:1")
    for key in ("o", "mine"):
        with pytest.raises(ValueError, match="owner"):
            if op == "remove":
                store.remove("entity", key, actor="agent:2")
            else:
                store.upsert("entity", dict(row, id=key), actor="agent:2")
    store.remove("entity", "mine", actor="agent:1")
    assert store.snapshot.revision == 3
    assert store.snapshot == store.replay()
    assert store.snapshot.entities["o"].provenance.actor == "verifier"


async def test_setup_error_releases_session_once(tmp_path):
    from harness.benchmark.core_arena import run_case_core

    adapter = SimpleNamespace(provision=AsyncMock(return_value="demo"), teardown=AsyncMock())
    blocked = tmp_path / "blocked"
    blocked.touch()
    with pytest.raises(FileExistsError):
        await run_case_core(
            adapter=adapter,
            case=None,
            agent=None,
            budgets=None,
            seed=1,
            run_dir=blocked,
            run_id="run",
        )
    adapter.teardown.assert_awaited_once_with("demo")


def test_ledger_rejects_foreign_run_before_write(tmp_path):
    from harness.core import EventCorruption, NewEvent

    path = tmp_path / "ledger"
    first = EventLog(path, run_id="a")
    second = EventLog(path, run_id="b")
    try:
        first.append(NewEvent(kind="run.opened", producer="harness", run_id="a", payload={}))
        with pytest.raises(EventCorruption):
            second.append(NewEvent(kind="run.opened", producer="harness", run_id="b", payload={}))
        with pytest.raises(EventCorruption):
            second.records()
        with pytest.raises(EventCorruption):
            EventLog(path, run_id="b")
        first.verify()
        assert first.head()[0] == 1
    finally:
        first.close()
        second.close()


def test_snapshot_accessor_is_the_isolation_boundary(tmp_path):
    """A write's return view is structural; ``snapshot`` carries the deep copy.

    Every submission and ACI update goes through ``upsert``, so a full copy on
    each write return would add linear work to the per-event path. Callers that
    mutate what they read take ``snapshot``, which deep-copies; the write view
    detaches the collections only.
    """
    from harness.world.sqlite import SQLiteWorldRepository

    store = SQLiteWorldRepository(tmp_path / "world.db")
    row = {"id": "a", "type": "test", "attributes": {"values": [1]}}
    store.upsert("entity", row)
    result = store.upsert("entity", dict(row, id="b"))

    # Structural detachment: collection edits do not reach the store.
    result.entities.pop("a")
    result.entities["c"] = result.entities["b"]
    assert "a" in store.snapshot.entities
    assert "c" not in store.snapshot.entities

    # The isolation boundary: mutating records read from ``snapshot`` is safe.
    snapshot = store.snapshot
    snapshot.entities["a"].attributes["values"].append(2)
    snapshot.entities["b"].provenance.actor = "other"
    assert store.snapshot == store.replay()
    assert store.snapshot.entities["a"].attributes["values"] == [1]


def test_inbox_never_splices_files_or_damages_utf8(tmp_path, monkeypatch):
    from harness.benchmark import protocol

    p = tmp_path / "inbox"
    p.write_bytes(b'{"type":"sample","value":"older')
    inbox = protocol.SubmissionInbox(p)
    assert inbox.poll() == []
    q = tmp_path / "next"
    q.write_bytes(b'new"}\n')
    q.replace(p)
    assert inbox.poll() == []
    prefix = b'{"type":"sample","value":"'
    monkeypatch.setattr(protocol, "MAX_POLL_CHUNK_BYTES", len(prefix) + 1)
    q.write_bytes(prefix + '中"}\n'.encode())
    q.replace(p)
    assert inbox.poll() == []
    assert [s.value for s in inbox.poll()] == ["中"]


def test_inbox_partial_append_and_long_line_limit(tmp_path):
    from harness.benchmark.protocol import SubmissionInbox

    p = tmp_path / "inbox"
    p.write_bytes(b'{"type":"sample","value":"half')
    cursor = SubmissionInbox(p)
    assert not cursor.poll()
    with p.open("ab") as stream:
        stream.write(b'line"}\n')
    assert [s.value for s in cursor.poll()] == ["halfline"]
    p.write_bytes(b'{"type":"sample","value":"' + b"x" * (2**20) + b'"}\n')
    assert not cursor.poll()
    assert not cursor.poll()


def test_core_claim_keeps_no_raw_payload_but_detects_conflicts(tmp_path):
    from harness.core import EventConflict
    from harness.benchmark.core_session import translate

    log = EventLog(tmp_path / "db", run_id="d")
    try:
        loop = CoreLoop(log=log, effects=Effects(log))
        sample = SimpleNamespace(
            type="custom.note", event_id="note", data={"nested": [{"token": "dummy-only-123"}]}
        )
        loop.ingest(translate(sample))
        assert "dummy-only-123" not in str(log.records())
        assert "dummy-only-123" not in loop.view().context()
        sample.data = {"nested": [{"token": "changed"}]}
        with pytest.raises(EventConflict):
            loop.ingest(translate(sample))
    finally:
        log.close()


def test_decision_does_not_reload_history(tmp_path, monkeypatch):
    log = EventLog(tmp_path / "cost.db", run_id="d")
    try:
        loop = CoreLoop(log=log, effects=Effects(log, limits={"tokens": 5}))
        loop.open()
        loop.ingest(SimpleNamespace(type="model.usage", data={"tokens": 5}, event_id="m"))
        expected = loop.view().remaining_fraction()
        assert expected == 0
        monkeypatch.setattr(log, "records", lambda: pytest.fail("full scan"))
        assert loop.decision().reason == "budget_exhausted"
    finally:
        log.close()


async def test_partial_provision_releases_environment(monkeypatch):
    from harness.benchmark.arena_adapter import ArenaBenchmarkAdapter

    client = SimpleNamespace(control_environment=AsyncMock())
    adapter = ArenaBenchmarkAdapter(client, competition_id="c")
    monkeypatch.setattr(adapter, "ensure_solver", AsyncMock(return_value="a"))
    monkeypatch.setattr(adapter, "_start_challenge", AsyncMock(return_value={}))
    monkeypatch.setattr(adapter, "_solver_entry", AsyncMock(side_effect=ValueError("invalid")))
    with pytest.raises(ValueError, match="invalid"):
        await adapter.provision(SimpleNamespace(id="d"))
    client.control_environment.assert_awaited_once_with("a", "close", challenge_id="d")


def test_previous_chunk_reader_keeps_its_public_contract(tmp_path):
    from harness.secureio import poll_regular_chunk

    path = tmp_path / "rows"
    path.write_bytes(b"abc\n")
    first, offset, identity = poll_regular_chunk(path, 0, chunk_bytes=4)
    assert first == b"abc\n" and offset == 4
    path.write_bytes(b"b\n")
    assert poll_regular_chunk(path, offset, chunk_bytes=4, identity=identity)[:2] == (b"b\n", 2)


async def test_materials_without_root_cannot_write(tmp_path):
    from harness.benchmark.arena_adapter import ArenaBenchmarkAdapter, ArenaError

    adapter = ArenaBenchmarkAdapter(SimpleNamespace(), competition_id="demo")
    with pytest.raises(ArenaError):
        await adapter._download_handouts(SimpleNamespace(id="case"), "case", {})


@pytest.mark.parametrize("bad_id", ["..", "../other", "/other"])
async def test_materials_reject_unsafe_directory_identifiers(tmp_path, bad_id):
    from harness.benchmark.arena_adapter import ArenaBenchmarkAdapter, ArenaError

    adapter = ArenaBenchmarkAdapter(
        SimpleNamespace(), competition_id="demo", materials_root=tmp_path
    )
    with pytest.raises(ArenaError):
        await adapter._download_handouts(SimpleNamespace(id=bad_id), "case", {})
    assert not list(tmp_path.iterdir())


def test_verified_verdict_for_another_objective_cannot_close_run(tmp_path):
    authority = VerdictAuthority("harness.evaluator")
    log = EventLog(tmp_path / "db", run_id="r")
    try:
        loop = CoreLoop(log=log, effects=Effects(log), authority=authority, objective="B")
        loop.record_observation(
            observation_id="obs", producer="harness.evaluator", kind="status", payload={}
        )
        loop.record_evidence(
            evidence_id="ev",
            proposition="A",
            observations=("obs",),
            producer="harness.evaluator",
            supports=True,
        )
        view = loop.view()
        observations = {o.observation_id: o for o in view.observations}
        with pytest.raises(TrustViolation):
            loop.record_verdict(authority.decide("A", view.evidence, observations))
        loop.record_verdict(authority.decide("B", view.evidence, observations))
        assert not loop.view().objective_closed()
        assert loop.decision().reason == "within_bounds"
    finally:
        log.close()
