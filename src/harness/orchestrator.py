from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import math
import re
import shutil
import signal
import sqlite3
import stat
import threading
import uuid
from collections.abc import Callable
from contextlib import closing
from dataclasses import asdict, replace
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from . import __version__
from .agent import AgentRunContext, build_agent_adapter
from .agent_workspace import (
    create_agent_workspace,
    prepare_agent_task_view,
    sync_agent_workspace,
)
from .budget import UsageMetrics, enforced_budget_limits
from .environment import build_environment
from .gateway_runtime import GatewayConfig, build_gateway_runtime
from .models import AgentSpec, TaskSpec
from .runtime import bootstrap_solver
from .runtime.checkpoint import (
    load_recovery_state,
    persist_control_state,
    run_action_owner,
    save_session_checkpoint,
)
from .runtime.evidence import persist_objective_verdict
from .runtime.lifecycle import (
    RunLifecycle,
    resolve_run_status,
    settle_with_trace,
    transition_with_trace,
)
from .runtime.projections import finalize_world_goal, network_result, run_summary, world_result
from .runtime.results import persist_run_result
from .secureio import read_regular_text
from .session import AgentObservation
from .trace import TraceRecorder
from .verifier import VerifierError, run_verifier
from .world import Goal, SQLiteWorldRepository, WorldRepository

_logger = logging.getLogger(__name__)


def _sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _new_run_id() -> str:
    stamp = datetime.now(UTC).strftime("%Y%m%dT%H%M%SZ")
    return f"run_{stamp}_{uuid.uuid4().hex[:8]}"


def _sum_usage(previous: UsageMetrics, current: dict[str, int | float]) -> dict[str, int | float]:
    return {
        field: getattr(previous, field) + current.get(field, 0)
        for field in UsageMetrics.__dataclass_fields__
    }


def _remaining_budget_task(task: TaskSpec, started_at: datetime, used: UsageMetrics) -> TaskSpec:
    """Rebase a resumed run's budgets on what is actually left.

    Wall clock is checked here: a spent window leaves nothing to run, so the
    resume is refused. The usage dimensions are handed to the Agent and the
    adapters as *remaining* allowances, which is what keeps the two accounting
    paths on the same edge: the Harness ledger compares cumulative usage -
    recovered usage included - against the declared ceiling, while an adapter
    only ever sees the usage of its own session.

    Every declared ceiling stays armed. A dimension that is already spent gets
    the smallest allowance the task contract allows, which opens the finalize
    window instead of refusing the resume, because crossing a usage ceiling is
    soft: the run summarises and stops rather than dying on the spot.
    """
    elapsed = max(0, math.ceil((datetime.now(UTC) - started_at).total_seconds()))
    remaining_wall_time = task.budgets.wall_time - elapsed
    if remaining_wall_time <= 0:
        raise RuntimeError("resume budget exhausted: wall_time")
    spent = {
        "max_tokens": used.total_tokens,
        "max_model_calls": used.model_calls,
        "max_tool_calls": used.tool_calls,
        "max_cost_usd": used.cost_usd,
    }
    remaining: dict[str, int | float | None] = {"wall_time": remaining_wall_time}
    for field, spent_value in spent.items():
        limit = getattr(task.budgets, field)
        if limit is None:
            remaining[field] = None
        elif field == "max_cost_usd":
            remaining[field] = max(float(limit) - float(spent_value), 1e-6)
        else:
            remaining[field] = max(int(limit) - int(spent_value), 1)
    return task.model_copy(
        update={"budgets": task.budgets.model_copy(update=remaining)}
    )


class RunInterrupted(Exception):
    """Raised for a graceful process signal so run-owned resources can close."""


class Orchestrator:
    def __init__(
        self,
        runs_root: str | Path = ".harness/runs",
        *,
        world_repository_factory: Callable[[Path], WorldRepository] = SQLiteWorldRepository,
    ) -> None:
        self.runs_root = Path(runs_root)
        self.world_repository_factory = world_repository_factory

    def run(
        self,
        *,
        task: TaskSpec,
        task_path: Path,
        agent: AgentSpec,
        agent_path: Path,
        seed: int = 0,
        gateway_config: GatewayConfig | None = None,
        resume_world_events: Path | None = None,
        resume_run_dir: Path | None = None,
        run_id: str | None = None,
        context_token_budget: int | None = None,
    ) -> dict:
        if threading.current_thread() is not threading.main_thread():
            return self._run(
                task=task,
                task_path=task_path,
                agent=agent,
                agent_path=agent_path,
                seed=seed,
                gateway_config=gateway_config,
                resume_world_events=resume_world_events,
                resume_run_dir=resume_run_dir,
                run_id=run_id,
                context_token_budget=context_token_budget,
            )

        previous_handlers: dict[int, object] = {}
        received_signal = False

        def interrupt(signum, _frame) -> None:
            nonlocal received_signal
            if received_signal:
                return
            received_signal = True
            signal_name = signal.Signals(signum).name
            raise RunInterrupted(f"received {signal_name}")

        for signum in (signal.SIGINT, signal.SIGTERM):
            previous_handlers[signum] = signal.signal(signum, interrupt)
        try:
            return self._run(
                task=task,
                task_path=task_path,
                agent=agent,
                agent_path=agent_path,
                seed=seed,
                gateway_config=gateway_config,
                resume_world_events=resume_world_events,
                resume_run_dir=resume_run_dir,
                run_id=run_id,
                context_token_budget=context_token_budget,
            )
        finally:
            for signum, handler in previous_handlers.items():
                signal.signal(signum, handler)

    def _run(
        self,
        *,
        task: TaskSpec,
        task_path: Path,
        agent: AgentSpec,
        agent_path: Path,
        seed: int = 0,
        gateway_config: GatewayConfig | None = None,
        resume_world_events: Path | None = None,
        resume_run_dir: Path | None = None,
        run_id: str | None = None,
        context_token_budget: int | None = None,
    ) -> dict:
        if len(agent.executors) > 1:
            raise ValueError(
                "competing executor sessions are declared but not scheduled yet; "
                "declare one executor or wait for PLN-04"
            )
        if resume_run_dir is not None and resume_world_events is not None:
            raise ValueError("resume_run_dir and resume_world_events are mutually exclusive")
        is_resume = resume_run_dir is not None
        if is_resume:
            if run_id is not None:
                raise ValueError("run_id cannot be set when resuming an existing run")
            run_dir = self._validate_resume_directory(resume_run_dir)
            run_id = run_dir.name
            if agent.pi is None:
                raise ValueError("resume requires Pi configuration")
            workspace_stat = (run_dir / "agent-workspace").stat(follow_symlinks=False)
            if not stat.S_ISDIR(workspace_stat.st_mode):
                raise ValueError("agent workspace must be a real directory")
            agent_workspace = run_dir / "agent-workspace"
            started_trace = self._read_start_event(run_dir / "trace.jsonl")
            if started_trace.get("task_sha256") != _sha256(task_path):
                raise ValueError("resume task hash does not match original run")
            if started_trace.get("agent_sha256") != _sha256(agent_path):
                raise ValueError("resume agent hash does not match original run")
            if started_trace.get("task_id") != task.id:
                raise ValueError("resume task ID does not match original run")
        else:
            run_id = run_id or _new_run_id()
            if not re.fullmatch(r"run_[A-Za-z0-9_-]{1,128}", run_id):
                raise ValueError("invalid run ID")
            run_dir = (self.runs_root / run_id).resolve()
            run_dir.mkdir(parents=True, exist_ok=False)
            agent_workspace = create_agent_workspace(run_dir)
        trace = TraceRecorder(run_dir / "trace.jsonl", run_id, task.id)
        lifecycle = RunLifecycle()
        previous_phase = lifecycle.phase
        status = "running"
        usage = UsageMetrics()
        verification: dict[str, Any] = {
            "success": False,
            "score": 0.0,
            "message": "run did not complete",
            "milestones": {},
        }
        failure_class: str | None = None
        progress = None
        world = None
        context_builder = None
        solver_loop = None
        gateway_runtime = None
        environment = None
        run_phase = "setup"

        def fail_run(exc: Exception, stage: str) -> dict:
            """Record a setup failure and persist a diagnosable terminal result."""
            nonlocal status, failure_class, verification, previous_phase
            status = "error"
            _logger.error(
                "run setup failed stage=%s error_type=%s",
                stage,
                type(exc).__name__,
            )
            failure_class = (
                "environment_failure" if stage == "environment_startup"
                else "gateway_failure" if stage == "gateway_startup"
                else "solver_failure" if stage == "agent_execution"
                else "harness_failure"
            )
            verification = {
                "success": False,
                "score": 0.0,
                "message": f"{type(exc).__name__} (details omitted)",
                "milestones": {},
            }
            if not lifecycle.terminal:
                settle_with_trace(lifecycle, trace, status)
            trace.emit(
                "run.error",
                data={"error_type": type(exc).__name__},
            )
            result = self._base_result(
                run_id=run_id,
                task=task,
                agent=agent,
                seed=seed,
                task_path=task_path,
                agent_path=agent_path,
                status=status,
                failure_class=failure_class,
                verification=verification,
                metrics={"duration_ms": 0},
                progress=progress,
                gateway_config=gateway_config,
            )
            persist_run_result(run_dir=run_dir, trace=trace, result=result)
            return result

        try:
            task_dir = task_path.resolve().parent
            agent_task_dir = prepare_agent_task_view(
                task_dir=task_dir,
                run_root=run_dir,
                verifier_entrypoint=task.verification.entrypoint,
            )
            world_event_path = run_dir / "world.events.jsonl"
            world_db_path = run_dir / "world.db"
            if resume_world_events is not None:
                source = resume_world_events.resolve()
                if not source.is_file():
                    raise FileNotFoundError(f"resume world state not found: {source}")
                if source.suffix == ".db":
                    with (
                        closing(sqlite3.connect(source)) as source_db,
                        closing(sqlite3.connect(world_db_path)) as target_db,
                    ):
                        source_db.backup(target_db)
                else:
                    shutil.copyfile(source, world_event_path)
        except Exception as exc:  # noqa: BLE001 - setup failure still leaves a result
            return fail_run(exc, run_phase)
        root_goal = Goal(
            id=f"goal:{task.id}:objective",
            description=task.objective.description,
            status="active",
            priority=1.0,
            attributes={"task_id": task.id, "category": task.category},
        )
        budget_limits = enforced_budget_limits(task.budgets)
        try:
            runtime = bootstrap_solver(
                run_dir=run_dir,
                trace=trace,
                goal=root_goal,
                actor=f"agent:{agent.id}",
                context_query=task.objective.description,
                world_repository_factory=self.world_repository_factory,
                budget_limits=budget_limits,
                agent_workspace=agent_workspace,
                resume_existing=is_resume,
                context_token_budget=context_token_budget,
                context_window_tokens=(
                    agent.pi.context_window_tokens if agent.pi is not None else None
                ),
                max_consecutive_refusals=(
                    agent.pi.max_consecutive_refusals if agent.pi is not None else 0
                ),
            )
        except Exception as exc:  # noqa: BLE001 - setup failure still leaves a result
            return fail_run(exc, run_phase)
        world = runtime.world
        context_builder = runtime.context_builder
        progress = runtime.progress
        solver_loop = runtime.loop
        recovery_checkpoint = None
        recovered_usage = UsageMetrics()
        session_task = task
        if is_resume:
            try:
                recovery_checkpoint, restored_progress = load_recovery_state(
                    run_dir,
                    current_world_revision=world.revision,
                    trace=trace,
                )
                if restored_progress.reconciled_actions:
                    raise RuntimeError(
                        "reconciled action history prevents automatic session resume"
                    )
                if not recovery_checkpoint.agent_session_id:
                    raise RuntimeError("checkpoint has no resumable Pi session ID")
                # The resumed session replays its event file from the start;
                # these identities are what keep the replay from being new work.
                solver_loop.restore_processed_event_ids(
                    recovery_checkpoint.processed_event_ids
                )
                recovered_usage = UsageMetrics(
                    input_tokens=int(recovery_checkpoint.budget_used.get("input_tokens", 0)),
                    output_tokens=int(
                        recovery_checkpoint.budget_used.get("output_tokens", 0)
                    ),
                    total_tokens=int(recovery_checkpoint.budget_used.get("total_tokens", 0)),
                    model_calls=int(recovery_checkpoint.budget_used.get("model_calls", 0)),
                    tool_calls=int(recovery_checkpoint.budget_used.get("tool_calls", 0)),
                    cost_usd=float(recovery_checkpoint.budget_used.get("cost_usd", 0)),
                )
                session_task = _remaining_budget_task(
                    task, restored_progress.started_at, recovered_usage
                )
            except Exception as exc:  # noqa: BLE001 - setup failure still leaves a result
                return fail_run(exc, run_phase)
        try:
            task_verifier_authority = runtime.verifier_registry.register("task_verifier")
            progress_path = run_dir / "progress.json"
            sync_agent_workspace(run_dir=run_dir, workspace=agent_workspace)
        except Exception as exc:  # noqa: BLE001 - setup failure still leaves a result
            return fail_run(exc, run_phase)
        lifecycle.transition("running")
        try:
            environment = build_environment(
                task.environment,
                task_dir=task_dir,
                run_id=run_id,
                trace=trace,
                resume_existing=is_resume,
            )
        except Exception as exc:  # noqa: BLE001 - setup failure still leaves a result
            return fail_run(exc, run_phase)

        start_event_data = {
                "agent_id": agent.id,
                "seed": seed,
                "gateway_enabled": gateway_config is not None,
                "task_sha256": _sha256(task_path),
                "agent_sha256": _sha256(agent_path),
                "resumed_world": resume_world_events is not None,
            }
        if is_resume:
            trace.emit("run.resumed", data={"agent_session_id": recovery_checkpoint.agent_session_id})
        else:
            trace.emit("run.started", data=start_event_data)
        trace.emit(
            "run.phase",
            data={"previous": previous_phase, "phase": lifecycle.phase},
        )

        run_phase = "environment_startup"
        unwinding: BaseException | None = None

        def record_failure(exc: BaseException, run_status: str) -> None:
            nonlocal status, failure_class, verification, previous_phase
            status = run_status
            cancelled_error = isinstance(exc, RunInterrupted) or run_status == "cancelled"
            _logger.error(
                "run failed phase=%s status=%s error_type=%s",
                run_phase,
                run_status,
                type(exc).__name__,
            )
            failure_class = (
                "cancelled" if cancelled_error else
                "environment_failure" if run_phase == "environment_startup" else
                "gateway_failure" if run_phase == "gateway_startup" else
                "solver_failure" if run_phase == "agent_execution" else
                "harness_failure"
            )
            verification = {
                "success": False,
                "score": 0.0,
                # Exception messages from providers, containers and user code
                # can contain credentials or other sensitive input. Keep the
                # durable result useful for classification without persisting
                # untrusted exception text into run artifacts.
                "message": (
                    "run cancelled" if isinstance(exc, asyncio.CancelledError)
                    else str(exc) if cancelled_error
                    else f"{type(exc).__name__} (details omitted)"
                ),
                "milestones": {},
            }
            if not lifecycle.terminal:
                settle_with_trace(lifecycle, trace, status)
            trace.emit(
                "run.error",
                data={"error_type": type(exc).__name__},
            )

        try:
            handle = environment.start()
            run_phase = "gateway_startup"
            if gateway_config is not None:
                if agent.network == "none":
                    raise ValueError("Pi network:none is incompatible with per-run Gateway")
                gateway_runtime = build_gateway_runtime(
                    config=gateway_config,
                    run_dir=agent_workspace,
                    task_dir=agent_task_dir,
                    trace=trace,
                )
                gateway_runtime.start()

            run_phase = "agent_execution"
            adapter = build_agent_adapter(
                agent,
                trace=trace,
            )
            # Unknown adapters (test doubles, future types) degrade to the
            # least-capable contract rather than failing the run.
            trace.emit(
                "agent.capabilities",
                actor="harness",
                data=asdict(adapter.capabilities),
            )
            run_context = AgentRunContext(
                task=session_task,
                task_dir=task_dir,
                agent_task_dir=agent_task_dir,
                run_dir=agent_workspace,
                environment_project=handle.project_name,
                environment_network=handle.network_name,
                seed=seed,
                gateway_url=gateway_runtime.url if gateway_runtime else None,
                gateway_token=gateway_runtime.token if gateway_runtime else None,
            )
            if gateway_runtime:
                run_context = replace(
                    run_context,
                    gateway_usage_path=gateway_runtime.usage_event_path,
                )
            if is_resume and gateway_runtime:
                run_context = replace(
                    run_context,
                    resume_gateway_event_offset=recovery_checkpoint.gateway_event_offset,
                )
            if is_resume:
                run_context = replace(
                    run_context,
                    resume_session_id=recovery_checkpoint.agent_session_id,
                )

            async def run_session():
                agent_session = await adapter.start_session(run_context)
                try:
                    await persist_control_state(
                        run_dir=run_dir,
                        session=agent_session,
                        world_revision=world.revision,
                        progress=progress,
                        budget_used=_sum_usage(
                            recovered_usage,
                            getattr(agent_session, "usage_metrics", {}),
                        ),
                        processed_event_ids=solver_loop.processed_event_ids,
                    )
                    startup_decision = solver_loop.decide()
                    if startup_decision.action.value == "stop":
                        trace.emit(
                            "solver.decision",
                            actor="harness",
                            data={"action": "stop", "reason": startup_decision.reason},
                        )
                        await agent_session.observe(
                            AgentObservation(
                                type="solver.stop", data={"reason": startup_decision.reason}
                            )
                        )
                        await agent_session.close(f"solver-stop:{startup_decision.reason}")
                        result = await agent_session.result()
                        await persist_control_state(
                            run_dir=run_dir,
                            session=agent_session,
                            world_revision=world.revision,
                            progress=progress,
                            budget_used=_sum_usage(recovered_usage, result.metrics.as_dict()),
                            processed_event_ids=solver_loop.processed_event_ids,
                        )
                        return result
                    async for event in agent_session.events():
                        decision = await solver_loop.process_event(agent_session, event)
                        # process_event has already written progress.json and
                        # published the Agent views for this event, so only the
                        # checkpoint is left to commit. Progress may lead it by
                        # this one event; load_recovery_state accepts that skew.
                        await save_session_checkpoint(
                            run_dir=run_dir,
                            session=agent_session,
                            # Cheap single-row read: the snapshot property
                            # would reload and revalidate every World record
                            # on every agent event just for this revision.
                            world_revision=world.revision,
                            progress=progress,
                            budget_used=_sum_usage(
                                recovered_usage,
                                getattr(agent_session, "usage_metrics", {}),
                            ),
                            processed_event_ids=solver_loop.processed_event_ids,
                        )
                        if decision.action.value == "stop":
                            await agent_session.close(f"solver-stop:{decision.reason}")
                            break
                        # The local run path cannot restart the Agent session,
                        # so a long context degrades to steering the brief in
                        # place instead of silently ignoring the threshold.
                        restart_reason = progress.context_restart_due()
                        if restart_reason is not None:
                            _, brief = solver_loop.write_carry_forward_brief(restart_reason)
                            progress.record_context_restart()
                            trace.emit(
                                "solver.context_restart",
                                actor="harness",
                                data={
                                    "reason": restart_reason,
                                    "from_session": None,
                                    "to_session": None,
                                    "brief_chars": len(brief),
                                    "degraded": True,
                                },
                            )
                            await agent_session.observe(
                                AgentObservation(
                                    type="solver.context_restart",
                                    data={
                                        "reason": restart_reason,
                                        "brief_file": "carry-forward.md",
                                        "brief_chars": len(brief),
                                        "degraded": True,
                                        "message": brief,
                                    },
                                )
                            )
                    result = await agent_session.result()
                    await persist_control_state(
                        run_dir=run_dir,
                        session=agent_session,
                        world_revision=world.revision,
                        progress=progress,
                        budget_used=_sum_usage(recovered_usage, result.metrics.as_dict()),
                        processed_event_ids=solver_loop.processed_event_ids,
                    )
                    return result
                except BaseException:
                    close = getattr(agent_session, "close", None)
                    if callable(close):
                        try:
                            await close("harness_run_error")
                        except Exception as close_exc:  # noqa: BLE001 - preserve original failure
                            trace.emit(
                                "agent.close_error",
                                data={"error_type": type(close_exc).__name__,
                                      "message": str(close_exc)},
                            )
                    raise

            with run_action_owner(run_dir):
                agent_result = asyncio.run(run_session())
            usage = UsageMetrics(**_sum_usage(recovered_usage, agent_result.metrics.as_dict()))

            if agent_result.timed_out:
                status = resolve_run_status(timed_out=True, budget_exceeded=False)
                verification = {
                    "success": False,
                    "score": 0.0,
                    "message": "agent exceeded wall-time budget",
                    "milestones": {},
                }
            elif agent_result.budget_exceeded:
                status = resolve_run_status(timed_out=False, budget_exceeded=True)
                verification = {
                    "success": False,
                    "score": 0.0,
                    "message": f"agent exceeded {agent_result.budget_exceeded}",
                    "milestones": {},
                }
            else:
                transition_with_trace(lifecycle, trace, "verifying")
                run_phase = "verification"
                try:
                    verified, vout, verr = run_verifier(
                        task,
                        task_dir=task_dir,
                        run_dir=agent_workspace,
                        environment_project=handle.project_name,
                        environment_network=handle.network_name,
                        trace=trace,
                        seed=seed,
                    )
                except VerifierError as exc:
                    verification = {
                        "success": False,
                        "score": 0.0,
                        "message": "task verifier unavailable",
                        "milestones": {},
                    }
                    persist_objective_verdict(
                        run_dir=run_dir,
                        run_id=run_id,
                        world_revision=world.revision,
                        producer_authority=task_verifier_authority,
                        registry=runtime.verifier_registry,
                        progress=progress,
                        trace=trace,
                        status="unavailable",
                        failure_type=type(exc).__name__,
                    )
                    progress.write(progress_path)
                    status = "error"
                else:
                    (run_dir / "verifier.stdout.log").write_text(vout, encoding="utf-8")
                    (run_dir / "verifier.stderr.log").write_text(verr, encoding="utf-8")
                    verification = verified.model_dump()
                    persist_objective_verdict(
                        run_dir=run_dir,
                        run_id=run_id,
                        world_revision=world.revision,
                        producer_authority=task_verifier_authority,
                        registry=runtime.verifier_registry,
                        progress=progress,
                        trace=trace,
                        success=verified.success,
                        score=verified.score,
                        milestones=verified.milestones,
                    )
                    progress.write(progress_path)
                    status = resolve_run_status(timed_out=False, budget_exceeded=False)
        except asyncio.CancelledError as exc:
            unwinding = exc
            record_failure(exc, "cancelled")
            raise
        except Exception as exc:  # noqa: BLE001 - orchestrator boundary records all failures.
            record_failure(
                exc, "cancelled" if isinstance(exc, RunInterrupted) else "error"
            )
        except BaseException as exc:  # noqa: BLE001 - record interrupts before propagating.
            unwinding = exc
            record_failure(exc, "error")
            raise
        finally:
            cleanup_failures: list[tuple[str, Exception]] = []
            if gateway_runtime is not None:
                try:
                    gateway_runtime.stop()
                except Exception as exc:  # noqa: BLE001 - teardown must preserve run result.
                    cleanup_failures.append(("gateway", exc))
            if environment is not None:
                try:
                    environment.stop(preserve_state=is_resume and status == "error")
                except Exception as exc:  # noqa: BLE001 - teardown must not hide the run result.
                    cleanup_failures.append(("environment", exc))
            # Resource cleanup has priority over trace reporting. A full or
            # unavailable trace filesystem must not prevent later owners from
            # receiving their stop call.
            for owner, exc in cleanup_failures:
                try:
                    trace.emit(
                        f"{owner}.error",
                        data={"error_type": type(exc).__name__, "message": str(exc)},
                    )
                except Exception as report_exc:  # noqa: BLE001 - trace may be unavailable.
                    _logger.error(
                        "could not record %s cleanup failure in run trace (%s)",
                        owner,
                        type(report_exc).__name__,
                    )
            if unwinding is not None:
                # A cancellation or interrupt must not lose the terminal
                # artifact. Persist first, then let the original exception win.
                try:
                    duration_ms = 0
                    if progress is not None:
                        duration_ms = max(
                            0,
                            int(
                                (datetime.now(UTC) - progress.started_at).total_seconds()
                                * 1000
                            ),
                        )
                    persist_run_result(
                        run_dir=run_dir,
                        trace=trace,
                        result=self._base_result(
                            run_id=run_id,
                            task=task,
                            agent=agent,
                            seed=seed,
                            task_path=task_path,
                            agent_path=agent_path,
                            status=status,
                            failure_class=failure_class or "harness_failure",
                            verification=verification,
                            metrics={"duration_ms": duration_ms},
                            progress=progress,
                            gateway_config=gateway_config,
                        ),
                    )
                except Exception as persist_exc:  # noqa: BLE001 - preserve the original unwind
                    _logger.error(
                        "could not persist terminal result during unwind (%s)",
                        type(persist_exc).__name__,
                    )

        solver_loop.finish_ingest()

        if not lifecycle.terminal:
            settle_with_trace(
                lifecycle, trace, status, success=bool(verification["success"])
            )

        duration_ms = max(
            0, int((datetime.now(UTC) - progress.started_at).total_seconds() * 1000)
        )
        metrics = {
            "duration_ms": duration_ms,
            **usage.as_dict(),
            "refusal_count": progress.refusal_count,
            "consecutive_refusals": progress.consecutive_refusals,
            "last_refusal_reason": progress.last_refusal_reason,
        }
        if failure_class is None:
            verdict = progress.objective_verdict
            if status in {"timeout", "budget_exceeded"}:
                failure_class = "solver_budget_exhaustion"
            elif isinstance(verdict, dict) and verdict.get("status") == "unavailable":
                failure_class = "verifier_unavailable"
            elif status == "cancelled":
                failure_class = "cancelled"
            elif status == "error":
                failure_class = "harness_failure"
            elif verification["success"]:
                failure_class = "success"
            else:
                failure_class = "solver_failure"
        result = self._base_result(
            run_id=run_id,
            task=task,
            agent=agent,
            seed=seed,
            task_path=task_path,
            agent_path=agent_path,
            status=status,
            failure_class=failure_class,
            verification=verification,
            metrics=metrics,
            progress=progress,
            gateway_config=gateway_config,
        )
        if is_resume and status == "error":
            try:
                world.flush()
            except Exception as exc:  # noqa: BLE001 - preserve the interrupted result
                trace.emit(
                    "world.flush_error", data={"error_type": type(exc).__name__}
                )
            trace.emit(
                "run.interrupted",
                data={"message": result["message"], "checkpoint_preserved": True},
            )
            persist_run_result(run_dir=run_dir, trace=trace, result=result)
            return result
        try:
            finalize_world_goal(
                world=world,
                goal=root_goal,
                context_builder=context_builder,
                run_dir=run_dir,
                status=status,
                success=result["success"],
                score=result["score"],
            )
            world.flush()
            result["world"] = world_result(
                world=world, solver_loop=solver_loop, agent_id=agent.id
            )
            result["world"]["resumed"] = resume_world_events is not None
            # Deterministic harvest (Cairn-style conclude fallback): every local
            # run leaves a summary of facts, intents, and exploration behind,
            # whether or not the Agent managed to write its own report first.
            result["summary"] = run_summary(
                world=world,
                progress=progress,
                run_dir=run_dir,
                outcome={
                    "status": status,
                    "success": result["success"],
                    "failure_class": failure_class,
                },
                agent_report_path=agent_workspace / "agent.summary.md",
            )
        except Exception as exc:  # noqa: BLE001 - a summary failure must not lose the result
            _logger.error("run finalization failed (%s)", type(exc).__name__)
            trace.emit(
                "run.finalize_error", data={"error_type": type(exc).__name__}
            )
        persist_run_result(run_dir=run_dir, trace=trace, result=result)
        return result

    @staticmethod
    def _base_result(
        *,
        run_id: str,
        task: TaskSpec,
        agent: AgentSpec,
        seed: int,
        task_path: Path,
        agent_path: Path,
        status: str,
        failure_class: str,
        verification: dict[str, Any],
        metrics: dict[str, Any],
        progress: Any,
        gateway_config: GatewayConfig | None,
    ) -> dict:
        """Build the terminal result fields shared by success and failure paths."""
        # Termination vocabulary shared with the benchmark runner's
        # termination_reason ("objective-complete" / "budget-exhausted"),
        # extended with the local-only exits. The resolved local status is
        # never "objective_completed" (success lives in the verdict), so a
        # successful verification publishes "objective-complete" directly;
        # a normally finished run without one stays None.
        if status in {"cancelled", "error", "timeout", "budget_exceeded"}:
            termination_reason = {
                "cancelled": "cancelled",
                "error": "error",
                "timeout": "timeout",
                "budget_exceeded": "budget-exhausted",
            }[status]
        elif bool(verification["success"]):
            termination_reason = "objective-complete"
        else:
            termination_reason = None
        return {
            "schema_version": "harness/result/v2",
            "run_id": run_id,
            "task_id": task.id,
            "agent_id": agent.id,
            "seed": seed,
            "status": status,
            "termination_reason": termination_reason,
            "failure_class": failure_class,
            "success": bool(verification["success"]),
            "score": float(verification["score"]),
            "message": verification.get("message"),
            "milestones": verification.get("milestones", {}),
            "gateway": {
                "enabled": gateway_config is not None,
                "model_proxy": bool(gateway_config and gateway_config.model_upstream),
                "docker_access": bool(gateway_config),
            },
            "metrics": metrics,
            "progress": progress.model_dump(mode="json") if progress is not None else {},
            "network": network_result(agent),
            "versions": {
                "harness": __version__,
                "task_sha256": _sha256(task_path),
                "agent_sha256": _sha256(agent_path),
            },
        }

    @staticmethod
    def _trace_events(trace_path: Path) -> list[dict]:
        """Parse a run trace, tolerating one crash-truncated final line."""
        text = read_regular_text(trace_path, max_bytes=64 * 1024 * 1024)
        lines = text.splitlines()
        truncated_tail = bool(lines) and not text.endswith(("\n", "\r"))
        events: list[dict] = []
        for index, line in enumerate(lines):
            if index == len(lines) - 1 and truncated_tail:
                # The last event was never fully written; resume treats it as
                # absent rather than permanently corrupting the directory.
                break
            event = json.loads(line)
            if not isinstance(event, dict):
                raise ValueError("run trace contains a non-object event")
            events.append(event)
        return events

    def _validate_resume_directory(self, candidate: Path) -> Path:
        runs_root = self.runs_root.resolve()
        if not runs_root.is_dir():
            raise ValueError("runs root does not exist")
        path = Path(candidate)
        if path.is_symlink():
            raise ValueError("resume run directory cannot be a symlink")
        resolved = path.resolve(strict=True)
        if resolved.parent != runs_root or not resolved.is_dir():
            raise ValueError("resume run must be a direct child of runs root")
        if (resolved / "result.json").exists():
            raise ValueError("terminal run cannot be resumed")
        trace_path = resolved / "trace.jsonl"
        trace_stat = trace_path.stat(follow_symlinks=False)
        if not stat.S_ISREG(trace_stat.st_mode):
            raise ValueError("run trace must be a regular file")
        for event in self._trace_events(trace_path):
            if event.get("type") == "run.finished":
                raise ValueError("terminal run cannot be resumed")
        return resolved

    @staticmethod
    def _read_start_event(trace_path: Path) -> dict:
        for event in Orchestrator._trace_events(trace_path):
            if event.get("type") == "run.started":
                data = event.get("data")
                if not isinstance(data, dict):
                    break
                return {**data, "task_id": event.get("task_id")}
        raise ValueError("run trace has no valid run.started event")
