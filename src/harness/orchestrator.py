from __future__ import annotations

from .ts_runtime import RpcClient

import asyncio
import hashlib
import logging
import shutil
import signal
import sqlite3
import stat
import threading
import uuid
from collections.abc import Callable
from contextlib import closing
from dataclasses import asdict
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

from . import __version__
from .agent import AgentRunContext, build_agent_adapter
from .agent_workspace import create_agent_workspace, prepare_agent_task_view, sync_agent_workspace
from .budget import UsageMetrics, enforced_budget_limits
from .environment import build_environment
from .gateway_runtime import GatewayConfig, build_gateway_runtime
from .models import AgentSpec, TaskSpec
from .runtime import bootstrap_solver
from .runtime.checkpoint import (
    load_recovery_state, persist_control_state, run_action_owner, save_session_checkpoint,
)
from .runtime.evidence import persist_objective_verdict
from .runtime.lifecycle import (
    RunLifecycle, resolve_run_status, settle_with_trace, transition_with_trace,
)
from .runtime.projections import finalize_world_goal, network_result, run_summary, world_result
from .runtime.results import persist_run_result
from .secureio import read_regular_text
from .session import AgentObservation
from .trace import TraceRecorder
from .verifier import VerifierError, run_verifier
from .world import Goal, SQLiteWorldRepository, WorldRepository

_logger = logging.getLogger(__name__)
_client = RpcClient(
    Path(__file__).resolve().with_name("orchestrator") / "engine.mjs", label="orchestrator"
)


def _sha256(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def _new_run_id() -> str:
    now, digest = datetime.now(UTC).isoformat(), uuid.uuid4().hex
    return str(_client.call("run.new_id", {"now": now, "hex": digest}))


def _sum_usage(previous: UsageMetrics, current: dict[str, int | float]) -> dict[str, int | float]:
    return {
        field: getattr(previous, field) + current.get(field, 0)
        for field in UsageMetrics.__dataclass_fields__
    }


def _remaining_budget_task(task: TaskSpec, started_at: datetime, used: UsageMetrics) -> TaskSpec:
    """Rebase a resumed run's budgets on what is actually left."""
    elapsed = (datetime.now(UTC) - started_at).total_seconds()
    remaining = _client.call("budgets.remaining", {
        "budget": task.budgets.model_dump(mode="json"),
        "elapsed_seconds": elapsed,
        "used": {
            "total_tokens": used.total_tokens, "model_calls": used.model_calls,
            "tool_calls": used.tool_calls, "cost_usd": used.cost_usd,
        },
    })
    return task.model_copy(update={"budgets": task.budgets.model_copy(update=remaining)})


class RunInterrupted(Exception):
    """Raised for a graceful process signal so run-owned resources can close."""


class Orchestrator:
    def __init__(
        self, runs_root: str | Path = ".harness/runs", *,
        world_repository_factory: Callable[[Path], WorldRepository] = SQLiteWorldRepository,
    ) -> None:
        self.runs_root = Path(runs_root)
        self.world_repository_factory = world_repository_factory

    def run(
        self, *, task: TaskSpec, task_path: Path, agent: AgentSpec, agent_path: Path,
        seed: int = 0, gateway_config: GatewayConfig | None = None,
        resume_world_events: Path | None = None, resume_run_dir: Path | None = None,
        run_id: str | None = None, context_token_budget: int | None = None,
    ) -> dict:
        args: dict[str, Any] = dict(
            task=task, task_path=task_path, agent=agent, agent_path=agent_path, seed=seed,
            gateway_config=gateway_config, resume_world_events=resume_world_events,
            resume_run_dir=resume_run_dir, run_id=run_id,
            context_token_budget=context_token_budget)
        if threading.current_thread() is not threading.main_thread():
            return self._run(**args)
        previous_handlers: dict[int, object] = {}
        received_signal = False

        def interrupt(signum, _frame) -> None:
            nonlocal received_signal
            if received_signal:
                return
            received_signal = True
            raise RunInterrupted(f"received {signal.Signals(signum).name}")

        for signum in (signal.SIGINT, signal.SIGTERM):
            previous_handlers[signum] = signal.signal(signum, interrupt)
        try:
            return self._run(**args)
        finally:
            for signum, handler in previous_handlers.items():
                signal.signal(signum, handler)

    def _run(
        self, *, task: TaskSpec, task_path: Path, agent: AgentSpec, agent_path: Path,
        seed: int = 0, gateway_config: GatewayConfig | None = None,
        resume_world_events: Path | None = None, resume_run_dir: Path | None = None,
        run_id: str | None = None, context_token_budget: int | None = None,
    ) -> dict:
        plan = _client.call("run.setup", {
            "executor_count": len(agent.executors),
            "resume_run_dir": resume_run_dir is not None,
            "resume_world_events": resume_world_events is not None, "run_id": run_id,
        })
        is_resume = bool(plan["is_resume"])
        if is_resume:
            run_dir = self._validate_resume_directory(resume_run_dir)
            run_id = run_dir.name
            _client.call("resume.agents", {
                "has_pi": agent.pi is not None,
                "workspace_is_dir": (
                    stat.S_ISDIR((run_dir / "agent-workspace").stat(follow_symlinks=False).st_mode)
                    if agent.pi is not None else False
                ),
            })
            agent_workspace = run_dir / "agent-workspace"
            started_trace = self._read_start_event(run_dir / "trace.jsonl")
            _client.call("resume.identity", {
                "started_task_sha256": started_trace.get("task_sha256"),
                "task_sha256": _sha256(task_path),
                "started_agent_sha256": started_trace.get("agent_sha256"),
                "agent_sha256": _sha256(agent_path),
                "started_task_id": started_trace.get("task_id"), "task_id": task.id,
            })
        else:
            run_id = str(plan["run_id"]) if plan["run_id"] else _new_run_id()
            run_dir = (self.runs_root / run_id).resolve()
            run_dir.mkdir(parents=True, exist_ok=False)
            agent_workspace = create_agent_workspace(run_dir)
        trace = TraceRecorder(run_dir / "trace.jsonl", run_id, task.id)
        lifecycle = RunLifecycle()
        previous_phase, status, usage = lifecycle.phase, "running", UsageMetrics()
        verification: dict[str, Any] = _client.call("verification.initial")
        failure_class: str | None = None
        progress = world = context_builder = solver_loop = gateway_runtime = environment = None
        run_phase = "setup"

        def build_result(state: str, failure: str, verdict: dict, metrics: dict) -> dict:
            return self._base_result(
                run_id=run_id, task=task, agent=agent, seed=seed, task_path=task_path,
                agent_path=agent_path, status=state, failure_class=failure,
                verification=verdict, metrics=metrics, progress=progress,
                gateway_config=gateway_config)

        def fail_run(exc: Exception, stage: str) -> dict:
            """Record a setup failure and persist a diagnosable terminal result."""
            nonlocal status, failure_class, verification
            error_type = type(exc).__name__
            outcome = _client.call("failure.setup", {"stage": stage, "error_type": error_type})
            status = "error"
            _logger.error("run setup failed stage=%s error_type=%s", stage, error_type)
            failure_class, verification = outcome["failure_class"], outcome["verification"]
            if not lifecycle.terminal:
                settle_with_trace(lifecycle, trace, status)
            trace.emit("run.error", data=outcome["trace"])
            result = build_result(status, failure_class, verification, outcome["metrics"])
            persist_run_result(run_dir=run_dir, trace=trace, result=result)
            return result

        try:
            task_dir = task_path.resolve().parent
            agent_task_dir = prepare_agent_task_view(
                task_dir=task_dir, run_root=run_dir,
                verifier_entrypoint=task.verification.entrypoint,
            )
            world_event_path, world_db_path = run_dir / "world.events.jsonl", run_dir / "world.db"
            if resume_world_events is not None:
                source = resume_world_events.resolve()
                kind = _client.call("world_resume.plan", {
                    "exists": source.is_file(), "suffix": source.suffix, "source": str(source),
                })
                if kind == "sqlite":
                    with closing(sqlite3.connect(source)) as source_db, closing(
                        sqlite3.connect(world_db_path)
                    ) as target_db:
                        source_db.backup(target_db)
                else:
                    shutil.copyfile(source, world_event_path)
            root_goal = Goal(
                id=f"goal:{task.id}:objective", description=task.objective.description,
                status="active", priority=1.0,
                attributes={"task_id": task.id, "category": task.category},
            )
            budget_limits = enforced_budget_limits(task.budgets)
            runtime = bootstrap_solver(
                run_dir=run_dir, trace=trace, goal=root_goal, actor=f"agent:{agent.id}",
                context_query=task.objective.description,
                world_repository_factory=self.world_repository_factory,
                budget_limits=budget_limits, agent_workspace=agent_workspace,
                resume_existing=is_resume, context_token_budget=context_token_budget,
                context_window_tokens=(
                    agent.pi.context_window_tokens if agent.pi is not None else None),
                max_consecutive_refusals=(
                    agent.pi.max_consecutive_refusals if agent.pi is not None else 0),
            )
            world, context_builder = runtime.world, runtime.context_builder
            progress, solver_loop = runtime.progress, runtime.loop
            recovery_checkpoint, recovered_usage, session_task = None, UsageMetrics(), task
            if is_resume:
                recovery_checkpoint, restored_progress = load_recovery_state(
                    run_dir, current_world_revision=world.revision, trace=trace)
                recovery = _client.call("resume.plan", {
                    "reconciled_actions": bool(restored_progress.reconciled_actions),
                    "agent_session_id": recovery_checkpoint.agent_session_id,
                    "budget_used": recovery_checkpoint.budget_used,
                })
                # The resumed session replays its event file from the start;
                # these identities are what keep the replay from being new work.
                solver_loop.restore_processed_event_ids(recovery_checkpoint.processed_event_ids)
                recovered_usage = UsageMetrics(**recovery["usage"])
                session_task = _remaining_budget_task(
                    task, restored_progress.started_at, recovered_usage)
            task_verifier_authority = runtime.verifier_registry.register("task_verifier")
            progress_path = run_dir / "progress.json"
            sync_agent_workspace(run_dir=run_dir, workspace=agent_workspace)
            lifecycle.transition("running")
            environment = build_environment(
                task.environment, task_dir=task_dir, run_id=run_id, trace=trace,
                resume_existing=is_resume,
            )
        except Exception as exc:  # noqa: BLE001 - setup failure still leaves a result
            return fail_run(exc, run_phase)

        for event in _client.call("run.trace_setup", {
            "agent_id": agent.id, "seed": seed, "gateway_enabled": gateway_config is not None,
            "task_sha256": _sha256(task_path), "agent_sha256": _sha256(agent_path),
            "resumed_world": resume_world_events is not None, "is_resume": is_resume,
            "agent_session_id": recovery_checkpoint.agent_session_id if is_resume else None,
            "previous_phase": previous_phase, "phase": lifecycle.phase}):
            trace.emit(event["type"], data=event["data"])

        run_phase = "environment_startup"
        unwinding: BaseException | None = None

        def record_failure(exc: BaseException, run_status: str) -> None:
            nonlocal status, failure_class, verification
            status = run_status
            cancelled = run_status == "cancelled" or isinstance(exc, RunInterrupted)
            error_type = type(exc).__name__
            outcome = _client.call("failure.record", {
                "phase": run_phase, "run_status": run_status, "error_type": error_type,
                "is_cancelled_error": isinstance(exc, asyncio.CancelledError),
                "is_run_interrupted": isinstance(exc, RunInterrupted),
                "message": str(exc) if cancelled else None,
            })
            failure_class, verification = outcome["failure_class"], outcome["verification"]
            _logger.error(
                "run failed phase=%s status=%s error_type=%s", run_phase, run_status, error_type)
            if not lifecycle.terminal:
                settle_with_trace(lifecycle, trace, status)
            trace.emit("run.error", data=outcome["trace"])

        try:
            handle = environment.start()
            run_phase = "gateway_startup"
            gateway_plan = _client.call("gateway.start", {
                "enabled": gateway_config is not None, "network": agent.network,
            })
            if gateway_plan["enabled"]:
                gateway_runtime = build_gateway_runtime(
                    config=gateway_config, run_dir=agent_workspace, task_dir=agent_task_dir,
                    trace=trace,
                )
                gateway_runtime.start()
            run_phase = "agent_execution"
            adapter = build_agent_adapter(agent, trace=trace)
            # Unknown adapters (test doubles, future types) degrade to the
            # least-capable contract rather than failing the run.
            trace.emit("agent.capabilities", actor="harness", data=asdict(adapter.capabilities))
            context_plan = _client.call("run.context_plan", {
                "seed": seed,
                "gateway": None if gateway_runtime is None else {
                    "url": gateway_runtime.url, "token": gateway_runtime.token,
                    "usage_path": str(gateway_runtime.usage_event_path)},
                "resume": None if not is_resume else {
                    "gateway_event_offset": (
                        recovery_checkpoint.gateway_event_offset
                        if gateway_runtime is not None else None),
                    "agent_session_id": recovery_checkpoint.agent_session_id},
            })
            if context_plan["gateway_usage_path"] is not None:
                context_plan["gateway_usage_path"] = Path(str(context_plan["gateway_usage_path"]))
            run_context = AgentRunContext(
                task=session_task, task_dir=task_dir, agent_task_dir=agent_task_dir,
                run_dir=agent_workspace, environment_project=handle.project_name,
                environment_network=handle.network_name, **context_plan,
            )

            async def run_session():
                agent_session = await adapter.start_session(run_context)

                async def persist_state(metrics) -> None:
                    await persist_control_state(
                        run_dir=run_dir, session=agent_session, world_revision=world.revision,
                        progress=progress, budget_used=_sum_usage(recovered_usage, metrics),
                        processed_event_ids=solver_loop.processed_event_ids,
                    )

                try:
                    await persist_state(getattr(agent_session, "usage_metrics", {}))
                    startup_decision = solver_loop.decide()
                    if startup_decision.action.value == "stop":
                        plan = _client.call(
                            "session.stop_plan", {"reason": startup_decision.reason})
                        trace.emit(plan["trace_type"], actor=plan["trace"]["actor"],
                                   data=plan["trace"]["data"])
                        await agent_session.observe(AgentObservation(**plan["observation"]))
                        await agent_session.close(plan["close_reason"])
                        result = await agent_session.result()
                        await persist_state(result.metrics.as_dict())
                        return result
                    async for event in agent_session.events():
                        decision = await solver_loop.process_event(agent_session, event)
                        # process_event has already written progress.json and
                        # published the Agent views for this event, so only the
                        # checkpoint is left to commit. Progress may lead it by
                        # this one event; load_recovery_state accepts that skew.
                        await save_session_checkpoint(
                            run_dir=run_dir, session=agent_session,
                            world_revision=world.revision, progress=progress,
                            budget_used=_sum_usage(
                                recovered_usage, getattr(agent_session, "usage_metrics", {})),
                            processed_event_ids=solver_loop.processed_event_ids,
                        )
                        if decision.action.value == "stop":
                            await agent_session.close(f"solver-stop:{decision.reason}")
                            break
                        # The local run path cannot restart the Agent session, so a
                        # long context degrades to steering the brief in place.
                        restart_reason = progress.context_restart_due()
                        if restart_reason is not None:
                            _, brief = solver_loop.write_carry_forward_brief(restart_reason)
                            progress.record_context_restart()
                            plan = _client.call("session.context_restart_plan", {
                                "reason": restart_reason, "brief_chars": len(brief),
                                "brief": brief, "degraded": True,
                            })
                            trace.emit(plan["trace"]["type"], actor=plan["trace"]["actor"],
                                       data=plan["trace"]["data"])
                            await agent_session.observe(AgentObservation(**plan["observation"]))
                    result = await agent_session.result()
                    await persist_state(result.metrics.as_dict())
                    return result
                except BaseException:
                    close = getattr(agent_session, "close", None)
                    if callable(close):
                        try:
                            await close("harness_run_error")
                        except Exception as close_exc:  # noqa: BLE001 - preserve original failure
                            plan = _client.call("session.close_error", {
                                "error_type": type(close_exc).__name__,
                                "message": str(close_exc),
                            })
                            trace.emit(plan["type"], data=plan["data"])
                    raise

            with run_action_owner(run_dir):
                agent_result = asyncio.run(run_session())
            usage = UsageMetrics(**_sum_usage(recovered_usage, agent_result.metrics.as_dict()))
            agent_outcome = _client.call("run.agent_outcome", {
                "timed_out": agent_result.timed_out,
                "budget_exceeded": agent_result.budget_exceeded,
            })
            if agent_outcome["kind"] != "verify":
                status = resolve_run_status(
                    timed_out=agent_outcome["kind"] == "timeout",
                    budget_exceeded=agent_outcome["kind"] == "budget_exceeded",
                )
                verification = agent_outcome["verification"]
            else:
                transition_with_trace(lifecycle, trace, "verifying")
                run_phase = "verification"
                try:
                    verified, vout, verr = run_verifier(
                        task, task_dir=task_dir, run_dir=agent_workspace,
                        environment_project=handle.project_name,
                        environment_network=handle.network_name, trace=trace, seed=seed,
                    )
                except VerifierError as exc:
                    outcome = _client.call("verification.outcome", {
                        "available": False, "error_type": type(exc).__name__,
                    })
                else:
                    (run_dir / "verifier.stdout.log").write_text(vout, encoding="utf-8")
                    (run_dir / "verifier.stderr.log").write_text(verr, encoding="utf-8")
                    outcome = _client.call("verification.outcome", {
                        "available": True, "verification": verified.model_dump(),
                    })
                verification = outcome["verification"]
                persist_objective_verdict(
                    run_dir=run_dir, run_id=run_id, world_revision=world.revision,
                    producer_authority=task_verifier_authority,
                    registry=runtime.verifier_registry, progress=progress, trace=trace,
                    **outcome["verdict"],
                )
                progress.write(progress_path)
                status = resolve_run_status(
                    timed_out=False, budget_exceeded=False) if outcome["available"] else "error"
        except asyncio.CancelledError as exc:
            unwinding = exc
            record_failure(exc, "cancelled")
            raise
        except Exception as exc:  # noqa: BLE001 - orchestrator boundary records all failures.
            record_failure(exc, "cancelled" if isinstance(exc, RunInterrupted) else "error")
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
                    data = _client.call("trace.error_data", {
                        "error_type": type(exc).__name__, "message": str(exc)})
                    trace.emit(f"{owner}.error", data=data)
                except Exception as report_exc:  # noqa: BLE001 - trace may be unavailable.
                    _logger.error(
                        "could not record %s cleanup failure in run trace (%s)",
                        owner, type(report_exc).__name__)
            if unwinding is not None:
                # A cancellation or interrupt must not lose the terminal
                # artifact. Persist first, then let the original exception win.
                try:
                    duration_ms = 0
                    if progress is not None:
                        elapsed = (datetime.now(UTC) - progress.started_at).total_seconds()
                        duration_ms = int(_client.call(
                            "metrics.duration", {"elapsed_seconds": elapsed}))
                    persist_run_result(
                        run_dir=run_dir, trace=trace,
                        result=build_result(
                            status, failure_class or "harness_failure", verification,
                            {"duration_ms": duration_ms}))
                except Exception as persist_exc:  # noqa: BLE001 - preserve the original unwind
                    _logger.error(
                        "could not persist terminal result during unwind (%s)",
                        type(persist_exc).__name__)

        solver_loop.finish_ingest()
        if not lifecycle.terminal:
            settle_with_trace(lifecycle, trace, status, success=bool(verification["success"]))

        final_metrics = _client.call("run.metrics", {
            "elapsed_seconds": (datetime.now(UTC) - progress.started_at).total_seconds(),
            "usage": usage.as_dict(), "refusal_count": progress.refusal_count,
            "consecutive_refusals": progress.consecutive_refusals,
            "last_refusal_reason": progress.last_refusal_reason})
        failure_class = _client.call("failure.derive", {
            "failure_class": failure_class, "status": status,
            "verdict": progress.objective_verdict,
            "verification_success": verification["success"]})
        result = build_result(status, failure_class, verification, final_metrics)
        if is_resume and status == "error":
            try:
                world.flush()
            except Exception as exc:  # noqa: BLE001 - preserve the interrupted result
                trace.emit("world.flush_error", data=_client.call(
                    "trace.error_data", {"error_type": type(exc).__name__}))
            trace.emit("run.interrupted", data=_client.call(
                "run.interrupted", {"message": result["message"]}))
            persist_run_result(run_dir=run_dir, trace=trace, result=result)
            return result
        finalization = _client.call("run.finalization", {
            "status": status, "success": result["success"],
            "failure_class": failure_class, "resumed": resume_world_events is not None})
        try:
            finalize_world_goal(
                world=world, goal=root_goal, context_builder=context_builder, run_dir=run_dir,
                status=status, success=result["success"], score=result["score"])
            world.flush()
            result["world"] = world_result(
                world=world, solver_loop=solver_loop, agent_id=agent.id)
            result["world"]["resumed"] = finalization["resumed"]
            # Deterministic harvest (Cairn-style conclude fallback): every local run
            # leaves a summary of facts, intents, and exploration behind.
            result["summary"] = run_summary(
                world=world, progress=progress, run_dir=run_dir,
                outcome=finalization["outcome"],
                agent_report_path=agent_workspace / "agent.summary.md")
        except Exception as exc:  # noqa: BLE001 - a summary failure must not lose the result
            _logger.error("run finalization failed (%s)", type(exc).__name__)
            trace.emit("run.finalize_error", data=_client.call(
                "trace.error_data", {"error_type": type(exc).__name__}))
        persist_run_result(run_dir=run_dir, trace=trace, result=result)
        return result

    @staticmethod
    def _base_result(
        *, run_id: str, task: TaskSpec, agent: AgentSpec, seed: int, task_path: Path,
        agent_path: Path, status: str, failure_class: str, verification: dict[str, Any],
        metrics: dict[str, Any], progress: Any, gateway_config: GatewayConfig | None,
    ) -> dict:
        """Build the terminal result fields shared by success and failure paths."""
        return _client.call("result.base", {
            "run_id": run_id, "task_id": task.id, "agent_id": agent.id, "seed": seed,
            "status": status, "failure_class": failure_class, "verification": verification,
            "metrics": metrics,
            "progress": progress.model_dump(mode="json") if progress is not None else {},
            "gateway": {
                "enabled": gateway_config is not None,
                "model_proxy": bool(gateway_config and gateway_config.model_upstream),
                "docker_access": bool(gateway_config)},
            "network": network_result(agent),
            "versions": {
                "harness": __version__, "task_sha256": _sha256(task_path),
                "agent_sha256": _sha256(agent_path)},
        })

    @staticmethod
    def _trace_events(trace_path: Path) -> list[dict]:
        """Parse a run trace, tolerating one crash-truncated final line."""
        text = read_regular_text(trace_path, max_bytes=64 * 1024 * 1024)
        return list(_client.call("trace.events", {"text": text}))

    def _validate_resume_directory(self, candidate: Path) -> Path:
        runs_root, path = self.runs_root.resolve(), Path(candidate)
        root_ok, symlink = runs_root.is_dir(), path.is_symlink()
        resolved = path if symlink or not root_ok else path.resolve(strict=True)
        facts: dict[str, Any] = {
            "runs_root_exists": root_ok, "is_symlink": symlink, "runs_root": str(runs_root),
            "resolved_parent": str(resolved.parent), "resolved_is_dir": resolved.is_dir()}
        if root_ok and not symlink and resolved.parent == runs_root and resolved.is_dir():
            facts["result_exists"] = (resolved / "result.json").exists()
            trace_path = resolved / "trace.jsonl"
            if not facts["result_exists"]:
                facts["trace_regular"] = stat.S_ISREG(
                    trace_path.stat(follow_symlinks=False).st_mode)
                if facts["trace_regular"]:
                    facts["finished"] = any(
                        event.get("type") == "run.finished"
                        for event in self._trace_events(trace_path))
        _client.call("resume.directory", facts)
        return resolved

    @staticmethod
    def _read_start_event(trace_path: Path) -> dict:
        events = Orchestrator._trace_events(trace_path)
        return dict(_client.call("trace.start_event", {"events": events}))
