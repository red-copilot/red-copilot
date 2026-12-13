"""Arena adapter for the core ledger. Platform evidence alone closes the objective.

Pi execution notifications are telemetry. Resource cleanup and transport remain
outside the core, and the diagnostic trace never supplies a verdict.
"""

from __future__ import annotations

import asyncio
import hashlib
import logging
import tempfile
import time
from dataclasses import asdict, dataclass, field
from pathlib import Path
from typing import Any, Callable

from ..agent import AgentRunContext, build_agent_adapter
from ..core import CoreLoop, Effects, EventLog, SolverAction, VerdictAuthority
from ..models import AgentSpec, BudgetSpec, ObjectiveSpec, TaskSpec
from ..runtime.results import persist_run_result
from ..session import AgentObservation
from ..trace import TraceRecorder
from . import core_session
from .base import BenchmarkAdapter, BenchmarkCase, BenchmarkSession, EvaluationResult, Submission
from .protocol import SubmissionInbox

# The evaluator observation is only trusted when the platform answered.
EVALUATOR_PRODUCER = "harness.evaluator"
PROPOSITION_SUFFIX = "objective-complete"
# Re-poll the platform this often while the Agent works, so a solved challenge
# stops the session instead of burning the remaining window.
EVALUATION_POLL_SECONDS = 30.0


@dataclass
class CoreCaseResult:
    """The sweep-facing result; shaped like the v2 runner's dict."""

    run_id: str
    case_id: str
    status: str
    success: bool
    score: float
    reason: str
    duration_ms: int
    submissions_attempted: int
    submissions_accepted: int
    terminal_reason: str | None
    verdict: str | None
    metrics: dict[str, float] = field(default_factory=dict)
    error_type: str | None = None

    def as_dict(self) -> dict[str, Any]:
        result = asdict(self)
        if not self.error_type:
            result.pop("error_type")
        return result


def _statement(case: BenchmarkCase) -> str:
    statement = case.metadata.get("statement")
    if isinstance(statement, str) and statement:
        return statement
    logging.getLogger(__name__).warning("missing public statement; using placeholder")
    return f"Solve challenge {case.id} ({case.benchmark})."


def _project(run_dir: Path, context: str, result: CoreCaseResult, trace: TraceRecorder) -> None:
    persist_run_result(run_dir=run_dir, result=result.as_dict(), trace=trace)
    with tempfile.NamedTemporaryFile(dir=run_dir, mode="w", encoding="utf-8", delete=False) as file:
        temporary = Path(file.name)
        try:
            file.write(context)
            file.flush()
            temporary.replace(run_dir / "world.context.txt")
        finally:
            temporary.unlink(missing_ok=True)


async def run_case_core(
    *,
    adapter: BenchmarkAdapter,
    case: BenchmarkCase,
    agent: AgentSpec,
    budgets: BudgetSpec,
    seed: int,
    run_dir: Path,
    run_id: str,
    submission_extractor: Callable[[Any], list[Submission]] | None = None,
    wall_time: float | None = None,
) -> CoreCaseResult:
    """Provision, drive, evaluate and tear down one case on the core."""
    if submission_extractor is not None:
        logging.getLogger(__name__).warning("submission_extractor ignored; counts cover inbox only")
    started = time.monotonic()
    session = await adapter.provision(case)
    try:
        run_dir.mkdir(parents=True, exist_ok=True)
        log = EventLog(run_dir / "core.db", run_id=run_id)
        try:
            if log.head()[0] or (run_dir / "result.json").exists():
                raise RuntimeError("run already contains a ledger or terminal result")
            return await _drive_case(
                adapter=adapter, session=session, case=case, agent=agent, budgets=budgets,
                seed=seed, run_dir=run_dir, run_id=run_id, log=log, started=started,
                wall_time=wall_time,
            )
        finally:
            log.close()
    finally:
        try:
            await asyncio.wait_for(adapter.teardown(session), timeout=30)
        except Exception as exc:  # noqa: BLE001 - preserve the primary error
            logging.getLogger(__name__).warning("case cleanup failed (%s)", type(exc).__name__)


async def _drive_case(
    *, adapter: BenchmarkAdapter, session: BenchmarkSession, case: BenchmarkCase,
    agent: AgentSpec, budgets: BudgetSpec, seed: int, run_dir: Path, run_id: str,
    log: EventLog, started: float, wall_time: float | None,
) -> CoreCaseResult:
    effects = Effects(log, limits=core_session.core_limits(budgets))
    authority = VerdictAuthority(EVALUATOR_PRODUCER)
    objective = f"{case.id}:{PROPOSITION_SUFFIX}"
    effective_wall = float(budgets.wall_time if wall_time is None else wall_time)
    loop = CoreLoop(
        log=log,
        effects=effects,
        run_id=run_id,
        authority=authority,
        objective=objective,
        wall_time=effective_wall,
    )
    loop.open()

    trace = TraceRecorder(run_dir / "trace.jsonl", run_id, case.id)
    adapter_instance = build_agent_adapter(agent, trace=trace)
    workspace = run_dir / "agent-workspace"
    workspace.mkdir(parents=True, exist_ok=True)
    task = TaskSpec(
        apiVersion="harness/v1",
        id=case.id,
        name=case.id,
        category=case.benchmark,
        difficulty=case.difficulty,
        objective=ObjectiveSpec(description=_statement(case)),
        budgets=budgets,
    )
    context = AgentRunContext(
        task=task,
        task_dir=workspace,
        agent_task_dir=workspace,
        run_dir=workspace,
        seed=seed,
    )

    attempted = 0
    accepted = 0
    evaluation: EvaluationResult | None = None
    agent_session = None
    error_type: str | None = None
    reason = "session_ended"

    async def submit(submission: Submission) -> None:
        nonlocal attempted, accepted
        attempted += 1
        outcome = await adapter.submit(session, submission)
        if outcome.accepted:
            accepted += 1
        loop.record_observation(
            observation_id=f"submit:{attempted}",
            producer=EVALUATOR_PRODUCER,
            kind="benchmark.submission",
            payload={
                "accepted": outcome.accepted,
                "completed": outcome.completed,
                "value_sha256": hashlib.sha256(submission.value.encode()).hexdigest(),
            },
        )

    def record_decision() -> None:
        view = loop.view()
        loop.record_verdict(authority.decide(
            objective, view.evidence,
            {item.observation_id: item for item in view.observations},
        ))

    async def refresh_evaluation() -> bool:
        """Poll the platform; a completed evaluation is the only objective witness."""
        nonlocal evaluation
        try:
            current = EvaluationResult.model_validate(await adapter.evaluate(session))
        except Exception:  # noqa: BLE001 - a failed poll is not a verdict
            return False
        evaluation = current
        if not current.success:
            return False
        loop.record_observation(
            observation_id="platform-evaluation",
            producer=EVALUATOR_PRODUCER,
            kind="benchmark.evaluation",
            payload={"success": True, "score": current.score},
        )
        loop.record_evidence(
            evidence_id=f"{case.id}:objective",
            proposition=objective,
            observations=("platform-evaluation",),
            producer=EVALUATOR_PRODUCER,
            supports=True,
        )
        record_decision()
        return True

    try:
        agent_session = await adapter_instance.start_session(context)
        inbox = SubmissionInbox(workspace / "submission.inbox.jsonl")
        last_poll = time.monotonic()
        async for raw in agent_session.events():
            translated = core_session.translate(raw)
            denial = loop.ingest(translated) if translated is not None else None
            decision = loop.decision()
            if denial or decision.action is SolverAction.STOP:
                reason = denial or decision.reason
                break
            if translated is not None and translated.type == core_session.TURN_BOUNDARY:
                view = loop.view()
                await agent_session.observe(
                    AgentObservation(
                        type="core.context",
                        data={"text": view.context(), "revision": view.event_count},
                    )
                )
                trace.emit("core.context_recorded", data={"delivery": "unconfirmed"})
            for submission in inbox.poll():
                await submit(submission)
            now = time.monotonic()
            if now - last_poll >= EVALUATION_POLL_SECONDS:
                last_poll = now
                if await refresh_evaluation():
                    reason = "objective_closed"
                    break
        if reason != "objective_closed" and await refresh_evaluation():
            reason = "objective_closed"
    except BaseException as exc:  # noqa: BLE001 - teardown must still run
        error_type = type(exc).__name__
        reason = "harness_error"
        raise
    finally:
        if agent_session is not None:
            try:
                await asyncio.wait_for(agent_session.close(reason), timeout=30)
            except Exception as exc:  # noqa: BLE001 - preserve the terminal record
                logging.getLogger(__name__).warning("session cleanup failed (%s)", type(exc).__name__)
        # A case that ends without an authorized verified verdict is recorded as
        # inconclusive rather than left silent: the absence of evidence is a
        # fact, and it never reads as success.
        if log.latest_verdict() is None:
            record_decision()
        result = loop.terminate(reason)
        view = result.view
        outcome = CoreCaseResult(
            run_id=run_id,
            case_id=case.id,
            status="error" if error_type else ("solved" if view.objective_closed() else "ended"),
            success=view.objective_closed(),
            score=float(evaluation.score) if evaluation is not None and evaluation.success else 0.0,
            reason=result.reason,
            duration_ms=int((time.monotonic() - started) * 1000),
            submissions_attempted=attempted,
            submissions_accepted=accepted,
            terminal_reason=view.terminal_reason,
            verdict=str(view.verdict.status) if view.verdict is not None else None,
            metrics=effects.charged.as_dict(),
            error_type=error_type,
        )
        _project(run_dir, view.context(), outcome, trace)
    return outcome


__all__ = [
    "CoreCaseResult",
    "EVALUATOR_PRODUCER",
    "run_case_core",
]
