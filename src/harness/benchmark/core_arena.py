"""Drive one Cyber Arena case on the single core spine.

This is the migrated replacement for the generic ``BenchmarkRunner.run_case``
on the Arena path. The core owns every authoritative fact:

* untrusted Agent events are recorded as claims and, where they cross the
  boundary, admitted and reserved before they execute;
* the platform's evaluation is recorded as an independent observation, bound to
  evidence and decided by the verdict authority - Agent text and a local
  submission accept never close the objective;
* the stop law consumes only external bounds.

What stays outside the core: provisioning, submission transport, the Pi
session, and the run directory's projections. The evaluator here is the
platform, not the Agent. ``trace.jsonl`` is kept as a redacted diagnostic
record; it is never read back to decide anything.
"""

from __future__ import annotations

import hashlib
import json
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

from ..agent import AgentRunContext, build_agent_adapter
from ..core import (
    CoreLoop,
    Effects,
    EventLog,
    SolverAction,
    VerdictAuthority,
)
from ..models import AgentSpec, BudgetSpec, ObjectiveSpec, TaskSpec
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
        return {
            "run_id": self.run_id,
            "case_id": self.case_id,
            "status": self.status,
            "success": self.success,
            "score": self.score,
            "reason": self.reason,
            "duration_ms": self.duration_ms,
            "metrics": dict(self.metrics),
            "submissions_attempted": self.submissions_attempted,
            "submissions_accepted": self.submissions_accepted,
            "terminal_reason": self.terminal_reason,
            "verdict": self.verdict,
            **({"error_type": self.error_type} if self.error_type else {}),
        }


async def _evaluate(adapter: BenchmarkAdapter, session: BenchmarkSession) -> EvaluationResult:
    raw = await adapter.evaluate(session)
    if isinstance(raw, EvaluationResult):
        return raw
    if not isinstance(raw, dict):
        raise TypeError("benchmark evaluator returned an inconsistent result")
    return EvaluationResult.model_validate(raw)


def _proposition(case: BenchmarkCase) -> str:
    return f"{case.id}:{PROPOSITION_SUFFIX}"


def _statement(case: BenchmarkCase) -> str:
    statement = case.metadata.get("statement")
    if isinstance(statement, str) and statement:
        return statement
    return f"Solve challenge {case.id} ({case.benchmark})."


def _digest(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()


def _project(run_dir: Path, context: str, result: CoreCaseResult) -> None:
    """Write the Agent-facing context and the case result; both are projections."""
    (run_dir / "world.context.txt").write_text(context, encoding="utf-8")
    (run_dir / "result.json").write_text(
        json.dumps(result.as_dict(), ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )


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
    started = time.monotonic()
    session = await adapter.provision(case)
    run_dir.mkdir(parents=True, exist_ok=True)
    log = EventLog(run_dir / "core.db", run_id=run_id)
    effects = Effects(log, limits=core_session.core_limits(budgets))
    authority = VerdictAuthority(EVALUATOR_PRODUCER)
    effective_wall = float(budgets.wall_time if wall_time is None else wall_time)
    loop = CoreLoop(
        log=log,
        effects=effects,
        run_id=run_id,
        authority=authority,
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
                "value_sha256": _digest(submission.value),
            },
        )

    async def refresh_evaluation() -> bool:
        """Poll the platform; a completed evaluation is the only objective witness."""
        nonlocal evaluation
        try:
            current = await _evaluate(adapter, session)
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
            proposition=_proposition(case),
            observations=("platform-evaluation",),
            producer=EVALUATOR_PRODUCER,
            supports=True,
        )
        view = loop.view()
        loop.record_verdict(
            authority.decide(
                _proposition(case),
                view.evidence,
                {item.observation_id: item for item in view.observations},
            )
        )
        return True

    try:
        agent_session = await adapter_instance.start_session(context)
        inbox = SubmissionInbox(workspace / "submission.inbox.jsonl")
        last_poll = time.monotonic()
        async for raw in agent_session.events():
            translated = core_session.translate(raw)
            if translated is not None:
                loop.ingest(translated)
            if translated is not None and translated.type == core_session.TURN_BOUNDARY:
                view = loop.view()
                await agent_session.observe(
                    AgentObservation(
                        type="core.context",
                        data={"text": view.context(), "revision": view.event_count},
                    )
                )
            for submission in inbox.poll():
                await submit(submission)
            now = time.monotonic()
            if now - last_poll >= EVALUATION_POLL_SECONDS:
                last_poll = now
                if await refresh_evaluation():
                    reason = "objective_closed"
                    break
            decision = loop.decision()
            if decision.action is SolverAction.STOP:
                reason = decision.reason
                break
        else:
            # The session ended without a stop: still let the platform speak.
            if await refresh_evaluation():
                reason = "objective_closed"
        if reason != "objective_closed" and await refresh_evaluation():
            reason = "objective_closed"
    except BaseException as exc:  # noqa: BLE001 - teardown must still run
        error_type = type(exc).__name__
        reason = "harness_error"
        raise
    finally:
        if agent_session is not None:
            try:
                await agent_session.close(reason)
            except Exception:  # noqa: BLE001 - the terminal record matters more
                pass
        try:
            await adapter.teardown(session)
        except Exception:  # noqa: BLE001 - teardown is best-effort per case
            pass
        # A case that ends without an authorized verified verdict is recorded as
        # inconclusive rather than left silent: the absence of evidence is a
        # fact, and it never reads as success.
        if loop.view().verdict is None:
            view = loop.view()
            loop.record_verdict(
                authority.decide(
                    _proposition(case),
                    view.evidence,
                    {item.observation_id: item for item in view.observations},
                )
            )
        result = loop.terminate(reason)
        view = loop.view()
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
        _project(run_dir, view.context(), outcome)
        log.close()
    return outcome


__all__ = [
    "CoreCaseResult",
    "EVALUATOR_PRODUCER",
    "run_case_core",
]
