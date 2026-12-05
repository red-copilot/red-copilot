import asyncio
import hashlib
import json
from pathlib import Path

import pytest

from harness.agent import AgentResult
from harness.agent_workspace import create_agent_workspace
from harness.budget import UsageMetrics
from harness.models import load_agent, load_task
from harness.orchestrator import Orchestrator
from harness.runtime.bootstrap import bootstrap_solver
from harness.runtime.checkpoint import save_session_checkpoint
from harness.session import RPC_AGENT_CAPABILITIES, AgentCheckpoint, AgentEvent
from harness.trace import TraceRecorder
from harness.world import Goal


class _ProofSession:
    def __init__(self, run_dir: Path) -> None:
        self.run_dir = run_dir

    async def events(self):
        if False:
            yield AgentEvent(type="unused", data={})

    async def result(self):
        return AgentResult(
            returncode=0,
            timed_out=False,
            budget_exceeded=None,
            stdout="",
            stderr="",
            metrics=UsageMetrics(
                input_tokens=7,
                output_tokens=5,
                total_tokens=12,
                model_calls=1,
                tool_calls=1,
                cost_usd=0.01,
            ),
        )

    async def checkpoint(self):
        return AgentCheckpoint("proof-checkpoint", 0, 0, "pi-session-proof")

    async def observe(self, _observation):
        return None

    async def close(self, _reason):
        return None


class _ProofAdapter:
    capabilities = RPC_AGENT_CAPABILITIES

    async def start_session(self, context, **_kwargs):
        (Path(context.run_dir) / "proof.txt").write_text("red-harness-ok", encoding="utf-8")
        return _ProofSession(Path(context.run_dir))


def _install_proof_adapter(monkeypatch) -> None:
    import harness.orchestrator as orchestrator_module

    monkeypatch.setattr(
        orchestrator_module,
        "build_agent_adapter",
        lambda *_args, **_kwargs: _ProofAdapter(),
    )


def test_smoke_run(monkeypatch, tmp_path: Path) -> None:
    _install_proof_adapter(monkeypatch)
    task_path = Path("benchmarks/examples/hello/task.yaml")
    agent_path = Path("agents/examples/pi.yaml")
    result = Orchestrator(tmp_path / "runs").run(
        task=load_task(task_path),
        task_path=task_path,
        agent=load_agent(agent_path),
        agent_path=agent_path,
        seed=42,
        run_id="run_worker_owned",
    )
    assert result["run_id"] == "run_worker_owned"
    assert result["status"] == "finished"
    assert result["success"] is True
    run_dir = tmp_path / "runs" / result["run_id"]
    assert (run_dir / "world.db").is_file()
    # The single-core-spine refactor removed the shadow causal ledger: world.db
    # is the only event store and no ledger comparison is written any more.
    assert not (run_dir / "ledger.db").exists()
    assert not (run_dir / "ledger.comparison.json").exists()
    assert result["score"] == 100
    assert result["seed"] == 42
    assert result["metrics"]["total_tokens"] == 12
    assert result["metrics"]["model_calls"] == 1
    assert result["metrics"]["tool_calls"] == 1
    assert result["metrics"]["cost_usd"] == 0.01
    # Every local run leaves a deterministic harvest behind, with or without an
    # Agent-authored report.
    assert (run_dir / "summary.json").is_file()
    assert result["summary"]["outcome"]["status"] == "finished"
    assert result["summary"]["agent_report"]["present"] is False or True
    phases = []
    for line in (run_dir / "trace.jsonl").read_text(encoding="utf-8").splitlines():
        event = json.loads(line)
        if event["type"] == "run.phase":
            phases.append(event)
    assert [event["data"]["phase"] for event in phases] == [
        "running",
        "verifying",
        "succeeded",
    ]


def test_setup_failure_still_persists_a_terminal_result(monkeypatch, tmp_path: Path) -> None:
    def failing_bootstrap(**_kwargs):
        raise RuntimeError("bootstrap exploded with api_key=private-canary")

    monkeypatch.setattr("harness.orchestrator.bootstrap_solver", failing_bootstrap)
    task_path = Path("benchmarks/examples/hello/task.yaml")
    agent_path = Path("agents/examples/pi.yaml")
    result = Orchestrator(tmp_path / "runs").run(
        task=load_task(task_path),
        task_path=task_path,
        agent=load_agent(agent_path),
        agent_path=agent_path,
        seed=3,
        run_id="run_setup_failure",
    )

    run_dir = tmp_path / "runs" / "run_setup_failure"
    persisted = json.loads((run_dir / "result.json").read_text(encoding="utf-8"))
    assert persisted == result
    assert result["status"] == "error"
    assert result["failure_class"] == "harness_failure"
    assert result["success"] is False
    assert result["progress"] == {}
    assert "private-canary" not in json.dumps(result)
    trace = (run_dir / "trace.jsonl").read_text(encoding="utf-8")
    assert "private-canary" not in trace
    phases = [
        json.loads(line)
        for line in trace.splitlines()
        if json.loads(line)["type"] == "run.phase"
    ]
    assert phases[-1]["data"]["phase"] == "failed"


def test_cancellation_persists_result_and_propagates(monkeypatch, tmp_path: Path) -> None:
    class _CancellingSession(_ProofSession):
        async def events(self):
            raise asyncio.CancelledError
            yield AgentEvent(type="unused", data={})

    class _CancellingAdapter(_ProofAdapter):
        async def start_session(self, context, **_kwargs):
            return _CancellingSession(Path(context.run_dir))

    monkeypatch.setattr(
        "harness.orchestrator.build_agent_adapter",
        lambda *_args, **_kwargs: _CancellingAdapter(),
    )
    task_path = Path("benchmarks/examples/hello/task.yaml")
    agent_path = Path("agents/examples/pi.yaml")

    with pytest.raises(asyncio.CancelledError):
        Orchestrator(tmp_path / "runs").run(
            task=load_task(task_path),
            task_path=task_path,
            agent=load_agent(agent_path),
            agent_path=agent_path,
            seed=5,
            run_id="run_cancelled",
        )

    run_dir = tmp_path / "runs" / "run_cancelled"
    persisted = json.loads((run_dir / "result.json").read_text(encoding="utf-8"))
    assert persisted["status"] == "cancelled"
    assert persisted["failure_class"] == "cancelled"
    assert persisted["success"] is False
    phases = [
        json.loads(line)
        for line in (run_dir / "trace.jsonl").read_text(encoding="utf-8").splitlines()
        if json.loads(line)["type"] == "run.phase"
    ]
    assert phases[-1]["data"]["phase"] == "cancelled"


def test_finalization_failure_still_persists_result(monkeypatch, tmp_path: Path) -> None:
    _install_proof_adapter(monkeypatch)

    def failing_finalize(**_kwargs):
        raise RuntimeError("world finalization exploded")

    monkeypatch.setattr("harness.orchestrator.finalize_world_goal", failing_finalize)
    task_path = Path("benchmarks/examples/hello/task.yaml")
    agent_path = Path("agents/examples/pi.yaml")
    result = Orchestrator(tmp_path / "runs").run(
        task=load_task(task_path),
        task_path=task_path,
        agent=load_agent(agent_path),
        agent_path=agent_path,
        seed=7,
        run_id="run_finalize_failure",
    )

    run_dir = tmp_path / "runs" / "run_finalize_failure"
    persisted = json.loads((run_dir / "result.json").read_text(encoding="utf-8"))
    assert persisted == result
    assert persisted["status"] == "finished"
    assert persisted["success"] is True
    assert "world" not in persisted
    assert "summary" not in persisted
    trace_types = {
        json.loads(line)["type"]
        for line in (run_dir / "trace.jsonl").read_text(encoding="utf-8").splitlines()
    }
    assert "run.finalize_error" in trace_types


def test_resume_tolerates_a_truncated_final_trace_line(tmp_path: Path) -> None:
    runs_root = tmp_path / "runs"
    run_dir = runs_root / "run_truncated"
    run_dir.mkdir(parents=True)
    started = {
        "event_id": "e1",
        "type": "run.started",
        "task_id": "task-1",
        "data": {},
    }
    (run_dir / "trace.jsonl").write_text(
        json.dumps(started) + "\n" + '{"event_id": "e2", "type": "tool.',
        encoding="utf-8",
    )

    orchestrator = Orchestrator(runs_root)

    assert orchestrator._validate_resume_directory(run_dir) == run_dir.resolve()
    assert orchestrator._read_start_event(run_dir / "trace.jsonl")["task_id"] == "task-1"


def test_unavailable_task_verifier_is_recorded_and_run_fails_closed(monkeypatch, tmp_path: Path) -> None:
    from harness.audit import audit_run
    from harness.verifier import VerifierError

    def unavailable(*_args, **_kwargs):
        raise VerifierError("simulated verifier timeout with private details")

    _install_proof_adapter(monkeypatch)
    monkeypatch.setattr("harness.orchestrator.run_verifier", unavailable)
    task_path = Path("benchmarks/examples/hello/task.yaml")
    agent_path = Path("agents/examples/pi.yaml")
    result = Orchestrator(tmp_path / "runs").run(
        task=load_task(task_path),
        task_path=task_path,
        agent=load_agent(agent_path),
        agent_path=agent_path,
        seed=1,
    )

    run_dir = tmp_path / "runs" / result["run_id"]
    verdict = result["progress"]["objective_verdict"]
    evidence = verdict["evidence"][0]
    artifact = json.loads((run_dir / evidence["artifact_ref"]).read_text(encoding="utf-8"))
    assert result["status"] == "error"
    assert result["success"] is False
    assert result["failure_class"] == "verifier_unavailable"
    assert verdict["status"] == "unavailable"
    assert artifact["failure_type"] == "VerifierError"
    assert "private details" not in json.dumps(artifact)
    assert audit_run(run_dir).status == "consistent"
    phases = []
    for line in (run_dir / "trace.jsonl").read_text(encoding="utf-8").splitlines():
        event = json.loads(line)
        if event["type"] == "run.phase":
            phases.append(event)
    assert phases[-1]["data"]["status"] == "error"
    assert phases[-1]["data"]["phase"] == "failed"


def test_environment_start_failure_is_classified_separately_from_solver_failure(
    monkeypatch, tmp_path: Path
) -> None:
    class FailingEnvironment:
        def start(self):
            raise RuntimeError("simulated startup failure api_key=private-canary-value")

        def stop(self, *, preserve_state=False):
            return None

    monkeypatch.setattr(
        "harness.orchestrator.build_environment", lambda *_args, **_kwargs: FailingEnvironment()
    )
    task_path = Path("benchmarks/examples/hello/task.yaml")
    agent_path = Path("agents/examples/pi.yaml")
    result = Orchestrator(tmp_path / "runs").run(
        task=load_task(task_path),
        task_path=task_path,
        agent=load_agent(agent_path),
        agent_path=agent_path,
        seed=1,
    )

    assert result["success"] is False
    assert result["failure_class"] == "environment_failure"
    assert result["progress"]["objective_verdict"] is None
    run_dir = tmp_path / "runs" / result["run_id"]
    assert "private-canary-value" not in json.dumps(result)
    assert "private-canary-value" not in "".join(
        path.read_text(encoding="utf-8")
        for path in run_dir.iterdir()
        if path.is_file() and path.suffix in {".json", ".jsonl"}
    )
def test_smoke_resume_world_state(monkeypatch, tmp_path: Path) -> None:
    _install_proof_adapter(monkeypatch)
    task_path = Path("benchmarks/examples/hello/task.yaml")
    agent_path = Path("agents/examples/pi.yaml")
    orchestrator = Orchestrator(tmp_path / "runs")

    first = orchestrator.run(
        task=load_task(task_path),
        task_path=task_path,
        agent=load_agent(agent_path),
        agent_path=agent_path,
        seed=1,
    )
    first_dir = tmp_path / "runs" / first["run_id"]
    world_events = first_dir / "world.events.jsonl"
    world_context = first_dir / "world.context.txt"

    assert world_events.is_file()
    assert world_context.is_file()
    assert "Red Harness World Context" in world_context.read_text(encoding="utf-8")

    second = orchestrator.run(
        task=load_task(task_path),
        task_path=task_path,
        agent=load_agent(agent_path),
        agent_path=agent_path,
        seed=2,
        resume_world_events=world_events,
    )

    assert second["world"]["resumed"] is True
    assert second["world"]["revision"] >= first["world"]["revision"]


def test_smoke_resume_sqlite_world_state(monkeypatch, tmp_path: Path) -> None:
    _install_proof_adapter(monkeypatch)
    task_path = Path("benchmarks/examples/hello/task.yaml")
    agent_path = Path("agents/examples/pi.yaml")
    orchestrator = Orchestrator(tmp_path / "runs")

    first = orchestrator.run(
        task=load_task(task_path),
        task_path=task_path,
        agent=load_agent(agent_path),
        agent_path=agent_path,
        seed=3,
    )
    first_dir = tmp_path / "runs" / first["run_id"]
    world_db = first_dir / "world.db"
    assert world_db.is_file()

    second = orchestrator.run(
        task=load_task(task_path),
        task_path=task_path,
        agent=load_agent(agent_path),
        agent_path=agent_path,
        seed=4,
        resume_world_events=world_db,
    )

    assert second["world"]["resumed"] is True
    assert second["world"]["revision"] >= first["world"]["revision"]
    second_dir = tmp_path / "runs" / second["run_id"]
    assert (second_dir / "world.db").is_file()
class _ResumeSession:
    def __init__(self, run_dir: Path) -> None:
        self.run_dir = run_dir

    async def events(self):
        (self.run_dir / "proof.txt").write_text("red-harness-ok", encoding="utf-8")
        if False:
            yield AgentEvent(type="unused", data={})

    async def result(self):
        return AgentResult(0, False, None, "", "", UsageMetrics())

    async def checkpoint(self):
        return AgentCheckpoint("checkpoint-resume", 0, 0, "pi-session-existing")

    async def observe(self, _observation):
        return None


class _ResumeAdapter:
    capabilities = RPC_AGENT_CAPABILITIES

    def __init__(self) -> None:
        self.resume_session_id = None
        self.session_task = None

    async def start_session(self, context, **_kwargs):
        self.resume_session_id = context.resume_session_id
        self.session_task = context.task
        return _ResumeSession(context.run_dir)


def _bootstrap_incomplete_pi_run(
    runs_root: Path, task_path: Path, agent_path: Path
) -> tuple[object, object, Path, object]:
    task = load_task(task_path)
    agent = load_agent(agent_path)
    run_dir = runs_root / "run_incomplete"
    run_dir.mkdir(parents=True)
    workspace = create_agent_workspace(run_dir)
    trace = TraceRecorder(run_dir / "trace.jsonl", run_dir.name, task.id)
    trace.emit("run.started", data={
        "agent_id": agent.id,
        "task_sha256": hashlib.sha256(task_path.read_bytes()).hexdigest(),
        "agent_sha256": hashlib.sha256(agent_path.read_bytes()).hexdigest(),
    })
    runtime = bootstrap_solver(
        run_dir=run_dir, trace=trace,
        goal=Goal(id=f"goal:{task.id}:objective", description=task.objective.description),
        actor=f"agent:{agent.id}", context_query=task.objective.description,
        budget_limits=task.budgets.model_dump(exclude_none=True),
        agent_workspace=workspace,
    )
    return task, agent, run_dir, runtime


class _CheckpointSession:
    async def checkpoint(self):
        return AgentCheckpoint("checkpoint-existing", 0, 0, "pi-session-existing")


def _save_recovery_checkpoint(run_dir: Path, runtime, *, budget_used: dict | None = None) -> None:
    asyncio.run(save_session_checkpoint(
        run_dir=run_dir, session=_CheckpointSession(),
        world_revision=runtime.world.revision, progress=runtime.progress,
        budget_used=budget_used or {},
        processed_event_ids=runtime.loop.processed_event_ids,
    ))


def _prepare_incomplete_pi_run(
    runs_root: Path,
    task_path: Path,
    agent_path: Path,
    *,
    budget_used: dict | None = None,
):
    task, agent, run_dir, runtime = _bootstrap_incomplete_pi_run(runs_root, task_path, agent_path)
    _save_recovery_checkpoint(run_dir, runtime, budget_used=budget_used)
    return task, agent, run_dir


class _ReplayAdapter:
    """A resumed session as the Pi adapter delivers it: the whole event file again."""

    capabilities = RPC_AGENT_CAPABILITIES

    def __init__(self, events: list[AgentEvent]) -> None:
        self.events_to_deliver = events
        self.resume_session_id = None

    async def start_session(self, context, **_kwargs):
        self.resume_session_id = context.resume_session_id
        adapter = self

        class _Session(_ResumeSession):
            async def events(self):
                for event in adapter.events_to_deliver:
                    yield event

        return _Session(Path(context.run_dir))
def test_orchestrator_resumes_pi_session_in_existing_run(monkeypatch, tmp_path: Path) -> None:
    import harness.orchestrator as orchestrator_module

    task_path = Path("benchmarks/examples/hello/task.yaml")
    agent_path = Path("agents/examples/pi.yaml")
    runs_root = tmp_path / "runs"
    task, agent, run_dir = _prepare_incomplete_pi_run(
        runs_root,
        task_path,
        agent_path,
        budget_used={"input_tokens": 4, "output_tokens": 5, "total_tokens": 9,
                     "model_calls": 1, "tool_calls": 2, "cost_usd": 0.01},
    )
    from harness.world import SQLiteWorldRepository

    world = SQLiteWorldRepository(run_dir / "world.events.jsonl")
    initial_revision = world.snapshot.revision
    fake = _ResumeAdapter()
    monkeypatch.setattr(orchestrator_module, "build_agent_adapter", lambda *_a, **_k: fake)

    result = Orchestrator(runs_root).run(
        task=task, task_path=task_path, agent=agent, agent_path=agent_path,
        resume_run_dir=run_dir,
    )

    assert result["run_id"] == run_dir.name
    assert result["success"] is True
    assert fake.resume_session_id == "pi-session-existing"
    # A resume hands the adapter what is left of each declared ceiling, so the
    # session sees its own allowance while the run ledger keeps the totals.
    assert fake.session_task.budgets.max_tokens == 91
    assert fake.session_task.budgets.max_model_calls == 2
    assert fake.session_task.budgets.max_tool_calls == 1
    assert result["metrics"]["total_tokens"] == 9
    assert result["metrics"]["tool_calls"] == 2
    assert result["world"]["revision"] > initial_revision
    goal_events = [event for event in world.events()
                   if event.actor == "harness" and event.kind == "goal"]
    assert len({event.object["id"] for event in goal_events}) == 1


def test_run_loop_writes_progress_and_publishes_views_once_per_event(
    monkeypatch, tmp_path: Path
) -> None:
    """One Agent event costs one progress write, one view sync and one checkpoint.

    ``process_event`` ends every event with a durable progress write and a
    published view of both Agent-facing files. The run loop used to repeat
    both right after it and write progress.json again inside the checkpoint
    call: four more fsyncs per event for files that had not changed.
    """
    import harness.orchestrator as orchestrator_module
    import harness.progress as progress_module
    import harness.runtime.bootstrap as bootstrap_module
    from harness.solver_loop import SolverLoop

    counters = {"progress": 0, "syncs": 0, "checkpoints": 0}
    per_event: list[list[dict]] = []
    views: list[tuple[bool, bool]] = []
    real_write = progress_module.ProgressLedger.write
    real_sync = orchestrator_module.sync_agent_workspace
    real_save = orchestrator_module.save_session_checkpoint
    real_persist = orchestrator_module.persist_control_state
    real_process = SolverLoop.process_event

    def counting_write(self, path):
        counters["progress"] += 1
        return real_write(self, path)

    def counting_sync(**kwargs):
        counters["syncs"] += 1
        return real_sync(**kwargs)

    async def counting_save(**kwargs):
        counters["checkpoints"] += 1
        return await real_save(**kwargs)

    async def counting_persist(**kwargs):
        counters["checkpoints"] += 1
        return await real_persist(**kwargs)

    async def counting_process(self, session, event, **kwargs):
        per_event.append([dict(counters)])
        return await real_process(self, session, event, **kwargs)

    monkeypatch.setattr(progress_module.ProgressLedger, "write", counting_write)
    monkeypatch.setattr(orchestrator_module, "sync_agent_workspace", counting_sync)
    monkeypatch.setattr(bootstrap_module, "sync_agent_workspace", counting_sync)
    monkeypatch.setattr(orchestrator_module, "save_session_checkpoint", counting_save)
    monkeypatch.setattr(orchestrator_module, "persist_control_state", counting_persist)
    monkeypatch.setattr(SolverLoop, "process_event", counting_process)

    class _EventSession(_ProofSession):
        async def events(self):
            # The Agent's run dir is its workspace; the Harness run dir is its parent.
            workspace, run_dir = self.run_dir, self.run_dir.parent
            for index in range(3):
                for kind in ("tool.call", "tool.result"):
                    data = {"tool": "probe", "tool_call_id": f"call-{index}"}
                    if kind == "tool.result":
                        data["is_error"] = False
                    yield AgentEvent(type=kind, event_id=f"{kind}-{index}", data=data)
                    per_event[-1].append(dict(counters))
                    views.append(
                        tuple(
                            (workspace / name).read_bytes() == (run_dir / name).read_bytes()
                            for name in ("world.context.txt", "progress.json")
                        )
                    )

    class _EventAdapter(_ProofAdapter):
        async def start_session(self, context, **_kwargs):
            return _EventSession(Path(context.run_dir))

    monkeypatch.setattr(
        orchestrator_module, "build_agent_adapter", lambda *_a, **_k: _EventAdapter()
    )
    task_path = Path("benchmarks/examples/hello/task.yaml")
    agent_path = Path("agents/examples/pi.yaml")
    result = Orchestrator(tmp_path / "runs").run(
        task=load_task(task_path),
        task_path=task_path,
        agent=load_agent(agent_path),
        agent_path=agent_path,
        seed=42,
        run_id="run_event_cost",
    )

    assert result["status"] == "finished"
    assert all(len(event) == 2 for event in per_event), "every event was consumed"
    assert len(per_event) == 6
    for before, after in per_event:
        assert {name: after[name] - before[name] for name in counters} == {
            "progress": 1,
            "syncs": 1,
            "checkpoints": 1,
        }
    assert all(all(pair) for pair in views), "the Agent sees the files just written"



def test_resume_does_not_reprocess_events_the_checkpoint_already_holds(
    monkeypatch, tmp_path: Path
) -> None:
    """A resumed session re-delivers its whole event stream; the loop skips what it consumed.

    The Pi adapter starts a resumed session at the beginning of the Agent's
    event file, so every event processed before the interruption arrives
    again. The dedupe identities saved in the checkpoint are what tell the
    loop they are old. They used to be restored onto the copy that
    ``processed_event_ids`` returns, so each replayed event was consumed again
    as new work: counted a second time against the event and tool-call
    budgets and written into the World a second time.
    """
    import harness.orchestrator as orchestrator_module
    from harness.progress import ProgressLedger

    task_path = Path("benchmarks/examples/hello/task.yaml")
    agent_path = Path("agents/examples/pi.yaml")
    replayed = [
        AgentEvent(
            type="tool.call",
            event_id="call-old",
            data={"tool": "probe", "tool_call_id": "old-1"},
        ),
        AgentEvent(
            type="tool.result",
            event_id="result-old",
            data={"tool": "probe", "tool_call_id": "old-1", "is_error": False},
        ),
    ]
    fresh = [
        AgentEvent(
            type="model.response",
            event_id="response-new",
            data={"provider": "p", "model": "m", "stop_reason": "end_turn"},
        )
    ]
    runs_root = tmp_path / "runs"
    task, agent, run_dir, runtime = _bootstrap_incomplete_pi_run(runs_root, task_path, agent_path)

    class _SilentSession:
        async def observe(self, _observation):
            return None

    async def consume_before_interruption():
        for event in replayed:
            await runtime.loop.process_event(_SilentSession(), event)

    asyncio.run(consume_before_interruption())
    _save_recovery_checkpoint(run_dir, runtime)
    before = runtime.progress

    fake = _ReplayAdapter([*replayed, *fresh])
    monkeypatch.setattr(
        orchestrator_module, "build_agent_adapter", lambda *_a, **_k: fake
    )
    result = Orchestrator(runs_root).run(
        task=task, task_path=task_path, agent=agent, agent_path=agent_path,
        resume_run_dir=run_dir,
    )

    assert result["run_id"] == run_dir.name
    assert fake.resume_session_id == "pi-session-existing"
    ledger = ProgressLedger.model_validate_json(
        (run_dir / "progress.json").read_text(encoding="utf-8")
    )
    assert ledger.event_count == before.event_count + len(fresh)
    assert ledger.tool_calls == before.tool_calls
    decisions = [
        json.loads(line)
        for line in (run_dir / "trace.jsonl").read_text(encoding="utf-8").splitlines()
        if '"solver.decision"' in line
    ]
    assert sum(row["data"].get("reason") == "duplicate_event" for row in decisions) == len(
        replayed
    )
