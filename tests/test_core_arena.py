"""The Arena path on the core: independent evaluation closes the objective."""

from __future__ import annotations

import asyncio
import json
import sqlite3
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import pytest
from typer.testing import CliRunner

from harness.audit import audit_run
from harness.benchmark import core_arena
from harness.benchmark.base import (
    BenchmarkCase,
    BenchmarkSession,
    EvaluationResult,
    Submission,
    SubmissionResult,
)
from harness.cli import app
from harness.models import AgentSpec, BudgetSpec, ObjectiveSpec


@dataclass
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

    async def result(self) -> Any:
        return None


class FakeAgentAdapter:
    def __init__(self, session: FakeSession) -> None:
        self.session = session

    async def start_session(self, context: Any) -> FakeSession:
        return self.session


class FakeBenchmarkAdapter:
    def __init__(
        self,
        *,
        evaluate: list[EvaluationResult] | None = None,
        accept: bool = True,
    ) -> None:
        self.evaluations = list(evaluate or [])
        self.accept = accept
        self.submissions: list[Submission] = []
        self.provisioned = 0
        self.torn_down = 0

    async def discover(self) -> list[BenchmarkCase]:
        return []

    async def provision(self, case: BenchmarkCase) -> BenchmarkSession:
        self.provisioned += 1
        return BenchmarkSession(
            id=f"{case.benchmark}-{case.id}",
            benchmark=case.benchmark,
            case_id=case.id,
            objective=ObjectiveSpec(description="solve"),
        )

    async def submit(
        self, session: BenchmarkSession, submission: Submission
    ) -> SubmissionResult:
        self.submissions.append(submission)
        return SubmissionResult(accepted=self.accept, completed=self.accept)

    async def evaluate(self, session: BenchmarkSession) -> EvaluationResult:
        if self.evaluations:
            return self.evaluations.pop(0)
        return EvaluationResult(success=False, score=0.0)

    async def teardown(self, session: BenchmarkSession) -> None:
        self.torn_down += 1


def _agent() -> AgentSpec:
    return AgentSpec.model_validate(
        {
            "apiVersion": "harness/v1",
            "id": "a",
            "image": "img",
            "network": "host",
            "pi": {"provider": "deepseek", "model": "deepseek-chat"},
        }
    )


def _case() -> BenchmarkCase:
    return BenchmarkCase(id="web-1", benchmark="arena", metadata={"statement": "find flag"})


def _run(
    tmp_path: Path,
    *,
    session: FakeSession,
    adapter: FakeBenchmarkAdapter,
    monkeypatch: pytest.MonkeyPatch,
) -> core_arena.CoreCaseResult:
    monkeypatch.setattr(
        core_arena, "build_agent_adapter", lambda spec, *, trace: FakeAgentAdapter(session)
    )
    return asyncio.run(
        core_arena.run_case_core(
            adapter=adapter,
            case=_case(),
            agent=_agent(),
            budgets=BudgetSpec(wall_time=60),
            seed=1,
            run_dir=tmp_path / "run",
            run_id="run-core-arena",
        )
    )


def test_platform_evaluation_closes_the_objective(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    adapter = FakeBenchmarkAdapter(
        evaluate=[EvaluationResult(success=True, score=100.0)], accept=False
    )
    session = FakeSession(
        [FakeEvent("tool.call", {"tool": "bash", "tool_call_id": "c1"}, "e1")]
    )
    result = _run(tmp_path, session=session, adapter=adapter, monkeypatch=monkeypatch)

    assert result.success is True
    assert result.verdict == "verified"
    assert result.terminal_reason == "objective_closed"
    assert result.score == 100.0
    assert adapter.provisioned == 1
    assert adapter.torn_down == 1
    # The projection is written from the core view.
    assert (tmp_path / "run" / "world.context.txt").is_file()
    assert (tmp_path / "run" / "result.json").is_file()
    assert (tmp_path / "run" / "core.db").is_file()
    assert audit_run(tmp_path / "run").status == "consistent"


def test_core_audit_reads_committed_wal_without_changing_the_run(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    original = core_arena.EventLog
    logs = []

    class OpenLog(original):
        def close(self) -> None:
            logs.append(self)

    monkeypatch.setattr(core_arena, "EventLog", OpenLog)
    root = tmp_path / "run"
    try:
        _run(tmp_path, session=FakeSession([]), adapter=FakeBenchmarkAdapter(), monkeypatch=monkeypatch)
        names = ("core.db", "core.db-wal", "core.db-shm", "result.json")
        before = {name: (root / name).read_bytes() for name in names}
        audited = audit_run(root)
        assert audited.status == "consistent", audited.issues
        assert "core.db-wal" in audited.inputs
        assert {name: (root / name).read_bytes() for name in names} == before
    finally:
        for log in logs:
            original.close(log)


def test_core_audit_reports_projection_drift_and_missing_ledger(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _run(tmp_path, session=FakeSession([]), adapter=FakeBenchmarkAdapter(), monkeypatch=monkeypatch)
    root = tmp_path / "run"
    result = root / "result.json"
    data = json.loads(result.read_text())
    data["success"] = True
    result.write_text(json.dumps(data))

    audited = audit_run(root)
    assert audited.status == "contradictory"
    assert [(issue.code, issue.field) for issue in audited.issues] == [
        ("terminal_result_mismatch", "success")
    ]
    assert CliRunner().invoke(app, ["audit-run", str(root)]).exit_code == 1

    (root / "core.db").rename(root / "saved.db")
    assert CliRunner().invoke(app, ["audit-run", str(root)]).exit_code == 2
    assert audit_run(root).issues[0].file == "core.db"


def test_core_audit_reports_a_damaged_hash_chain(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _run(tmp_path, session=FakeSession([]), adapter=FakeBenchmarkAdapter(), monkeypatch=monkeypatch)
    root = tmp_path / "run"
    connection = sqlite3.connect(root / "core.db")
    try:
        connection.execute("UPDATE core_event SET record_hash = 'damaged' WHERE seq = 1")
        connection.commit()
    finally:
        connection.close()

    audited = audit_run(root)
    assert audited.status == "contradictory"
    assert audited.issues[0].code == "invalid_core_ledger"


def test_a_rejected_submission_never_closes_the_objective(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    adapter = FakeBenchmarkAdapter(
        evaluate=[EvaluationResult(success=False, score=0.0)], accept=True
    )
    # Agent claims completion; the platform says it is not solved.
    session = FakeSession(
        [
            FakeEvent("tool.result", {"tool": "bash", "tool_call_id": "c1"}, "e1"),
            FakeEvent("agent.settled", {}, "e2"),
        ]
    )
    result = _run(tmp_path, session=session, adapter=adapter, monkeypatch=monkeypatch)

    assert result.success is False
    assert result.verdict == "inconclusive"
    assert result.terminal_reason == "session_ended"


def test_missing_evaluation_evidence_is_inconclusive(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    adapter = FakeBenchmarkAdapter()
    session = FakeSession([FakeEvent("agent.settled", {}, "e1")])
    result = _run(tmp_path, session=session, adapter=adapter, monkeypatch=monkeypatch)
    assert result.success is False
    assert result.verdict == "inconclusive"


def test_agent_text_cannot_become_a_verdict(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    """A claim is recorded, but it never supplies the independent observation."""
    adapter = FakeBenchmarkAdapter(
        evaluate=[EvaluationResult(success=False, score=0.0)]
    )
    session = FakeSession(
        [
            FakeEvent(
                "tool.result",
                {"tool": "bash", "tool_call_id": "c1", "output_excerpt": "HARNESS_FLAG=x"},
                "e1",
            ),
            FakeEvent("agent.settled", {}, "e2"),
        ]
    )
    result = _run(tmp_path, session=session, adapter=adapter, monkeypatch=monkeypatch)
    assert result.verdict == "inconclusive"
    assert result.success is False


def test_budget_exhaustion_stops_the_case(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    adapter = FakeBenchmarkAdapter()
    session = FakeSession(
        [FakeEvent("model.usage", {"total_tokens": 1, "cost_usd": 0.0}, "e1")]
    )
    monkeypatch.setattr(
        core_arena, "build_agent_adapter", lambda spec, *, trace: FakeAgentAdapter(session)
    )
    result = asyncio.run(
        core_arena.run_case_core(
            adapter=adapter,
            case=_case(),
            agent=_agent(),
            budgets=BudgetSpec(wall_time=60, max_tokens=1),
            seed=1,
            run_dir=tmp_path / "run",
            run_id="run-budget",
        )
    )
    assert result.terminal_reason == "budget_exhausted"
    assert result.success is False
    # Teardown still ran on the stop path.
    assert adapter.torn_down == 1


def test_teardown_runs_when_the_session_raises(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    adapter = FakeBenchmarkAdapter()

    class Exploding(FakeSession):
        async def events(self):
            yield FakeEvent("agent.settled", {}, "e1")
            raise RuntimeError("stream died")

    session = Exploding([])
    with pytest.raises(RuntimeError):
        _run(tmp_path, session=session, adapter=adapter, monkeypatch=monkeypatch)
    assert adapter.torn_down == 1


def test_existing_terminal_artifact_cannot_be_overwritten(tmp_path, monkeypatch):
    run_dir = tmp_path / "run"
    run_dir.mkdir()
    result = run_dir / "result.json"
    result.write_text("existing")
    adapter = FakeBenchmarkAdapter()
    with pytest.raises(RuntimeError, match="terminal result"):
        _run(tmp_path, session=FakeSession([]), adapter=adapter, monkeypatch=monkeypatch)
    assert result.read_text() == "existing"
    assert adapter.torn_down == 1


def test_projection_does_not_follow_context_symlink(tmp_path, monkeypatch):
    run_dir = tmp_path / "run"
    run_dir.mkdir()
    target = tmp_path / "unrelated"
    target.write_text("existing")
    (run_dir / "world.context.txt").symlink_to(target)
    _run(tmp_path, session=FakeSession([]), adapter=FakeBenchmarkAdapter(), monkeypatch=monkeypatch)
    assert target.read_text() == "existing"
    assert not (run_dir / "world.context.txt").is_symlink()


def test_denied_intent_stops_before_later_events(tmp_path, monkeypatch):
    adapter = FakeBenchmarkAdapter()
    session = FakeSession([
        FakeEvent("action.intent", {}, "invalid"),
        FakeEvent("model.usage", {"total_tokens": 77}, "not-consumed"),
    ])
    result = _run(tmp_path, session=session, adapter=adapter, monkeypatch=monkeypatch)
    assert result.reason == "invalid_intent"
    assert result.metrics["tokens"] == 0
    assert adapter.torn_down == 1


def test_incomplete_statement_and_unconfirmed_delivery_are_visible(tmp_path, monkeypatch, caplog):
    case = BenchmarkCase(id="example", benchmark="arena")
    monkeypatch.setitem(globals(), "_case", lambda: case)
    adapter = FakeBenchmarkAdapter()
    session = FakeSession([FakeEvent("agent.settled", {}, "e")])
    _run(tmp_path, session=session, adapter=adapter, monkeypatch=monkeypatch)
    assert "missing public statement" in caplog.text
    trace = (tmp_path / "run" / "trace.jsonl").read_text()
    rows = [json.loads(line) for line in trace.splitlines()]
    event = next(row for row in rows if row["type"] == "core.context_recorded")
    assert event["data"]["delivery"] == "unconfirmed"
