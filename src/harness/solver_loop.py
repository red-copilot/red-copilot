"""Solver loop compatibility adapter over the TypeScript solver engine."""

from __future__ import annotations
import logging
from collections.abc import Callable  # noqa: E702
from dataclasses import asdict, dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from typing import ClassVar  # noqa: E702
from .aci import TypedACI
from .action_verifier import ActionVerifier
from .hints import HINTS_FILE, HintCursor, HintRecord  # noqa: E702
from .progress import ProgressLedger, empty_steer_counts
from .secureio import read_regular_text
from .session import AgentEvent, AgentObservation, AgentSession  # noqa: E702
from .solver_policy import SolverAction, SolverDecision, decide_solver_action
from .trace import TraceRecorder
from .ts_runtime import RpcClient
from .verification import AuthorizedActionVerdict, ObservationRecord, VerifierRegistry
from .world import Observation, WorldContextBuilder, WorldRepository
from .world.live import WorldInboxCursor  # noqa: E702

_logger = logging.getLogger(__name__)
_ENGINE = Path(__file__).resolve().with_name("solver_loop") / "engine.mjs"
_client = RpcClient(_ENGINE, label="solver loop", default=str)  # noqa: E702


def _call(op: str, /, **args):
    return _client.call(op, args)  # noqa: E704


MAX_PROCESSED_EVENT_IDS = 50_000
MAX_OBSERVATION_RECORDS = 32
SLOW_TOOL_CALL_MS = 180_000
SUMMARY_SECTIONS: tuple[tuple[str, tuple[str, ...]], ...] = (
    ("confirmed", ("已确认事实", "confirmed fact", "confirmed")),
    ("unconfirmed", ("未确认假设", "unconfirmed", "hypothes")),
    ("ruled out", ("已尝试并排除", "ruled out", "tried and")),
    ("unfinished", ("未完成意图", "unfinished", "open intent")),
)
MAX_SUMMARY_BYTES = 256 * 1024
CONTEXT_BRIEF_MAX_CHARS = 8000
CONTEXT_BRIEF_FACTS = 12
CONTEXT_BRIEF_RULED_OUT = 8
CONTEXT_BRIEF_FAILURES = 5  # noqa: E702


def missing_summary_sections(summary_path: Path) -> list[str]:
    """Return the report sections the Agent did not write (bounded, no symlinks)."""
    try:
        text = (
            read_regular_text(summary_path, max_bytes=MAX_SUMMARY_BYTES)
            if summary_path.stat(follow_symlinks=False).st_size <= MAX_SUMMARY_BYTES
            else None
        )  # noqa: E701
    except (OSError, ValueError):
        text = None  # noqa: E701
    return list(_call("missing_sections", text=text))


@dataclass
class SolverLoopStats:
    aci_accepted: int = 0
    aci_rejected: int = 0
    aci_world_mutations: int = 0
    inbox_accepted: int = 0
    inbox_rejected: int = 0
    duplicate_events: int = 0
    conflicting_event_ids: int = 0
    steer_counts: dict[str, int] = field(default_factory=empty_steer_counts)
    tool_calls: int = 0
    tool_failures: int = 0
    tool_time_ms: int = 0
    slow_tool_calls: list[dict] = field(default_factory=list)
    context_tokens_final: int = 0
    last_verification_key: tuple | None = None  # noqa: E701, E702


class SolverLoop:
    """Shared state/verification loop for interactive AgentSession execution."""

    VERIFY_EVENTS: ClassVar[frozenset[str]] = frozenset(
        {"tool.result", "progress.updated", "world.observe"}
    )

    def __init__(
        self,
        *,
        world: WorldRepository,
        progress: ProgressLedger,
        run_dir: Path,
        trace: TraceRecorder,
        actor: str,
        context_query: str,
        planned_world_revision: int,
        typed_aci: TypedACI | None = None,
        action_verifier: ActionVerifier | None = None,
        verifier_registry: VerifierRegistry | None = None,
        context_builder: WorldContextBuilder | None = None,
        world_inbox: WorldInboxCursor | None = None,
        finalize_requests_submission: bool = False,
        submission_due_fraction: float | None = None,
        processed_event_ids: dict[str, str] | None = None,
        hint_cursor: HintCursor | None = None,
        world_inbox_path: Path | None = None,
        sync_agent_views: Callable[[], None] | None = None,
        summary_path: Path | None = None,
        notes_dir: Path | None = None,
    ) -> None:
        self.world, self.progress, self.run_dir, self.trace, self.actor = (
            world,
            progress,
            run_dir,
            trace,
            actor,
        )
        self.context_query, self.planned_world_revision = context_query, planned_world_revision
        self.typed_aci = typed_aci or TypedACI()
        self.verifier_registry = verifier_registry or VerifierRegistry()
        self.action_verifier = action_verifier or ActionVerifier(self.verifier_registry)
        self.context_builder = context_builder or WorldContextBuilder()
        self.world_inbox = world_inbox or WorldInboxCursor(
            world_inbox_path or run_dir / "world.inbox.jsonl", world, actor=actor
        )
        self.hint_cursor = hint_cursor or HintCursor(run_dir / HINTS_FILE)
        self._delivered_hint_ids: set[str] = {
            record_id.removeprefix("human.hint:")
            for record_id in world.readonly_snapshot.observations
            if record_id.startswith("human.hint:")
        }
        self.progress_path, self.summary_path = (
            run_dir / "progress.json",
            summary_path or run_dir / "agent.summary.md",
        )
        self.notes_dir, self.sync_agent_views = notes_dir, sync_agent_views
        self.finalize_requests_submission, self.submission_due_fraction = (
            finalize_requests_submission,
            submission_due_fraction,
        )
        self._finalize_steered = self._finalize_prompted = self._submission_due_steered = False
        self._observations: list[ObservationRecord] = []
        self.stats = SolverLoopStats()
        self._dedupe_id = str(
            _call("dedupe.create", entries=list((processed_event_ids or {}).items()))
        )  # noqa: E701, E702, E704

    async def _apply_actions(
        self, session: AgentSession, actions: list[dict], *, event_id: str | None = None
    ) -> None:
        for action in actions:
            if action["kind"] == "trace":
                self.trace.emit(
                    action["type"],
                    actor=action["actor"],
                    data=action["data"],
                    **action.get("options", {}),
                )  # noqa: E701
            elif action["kind"] == "observe":
                await session.observe(AgentObservation(type=action["type"], data=action["data"]))  # noqa: E701
            elif action["kind"] == "world_upsert":
                before = self.world.revision
                self.world.upsert(
                    "observation",
                    Observation(**action["observation"]),
                    actor=action["actor"],
                    source_event_id=event_id,
                )
                self.trace.emit(
                    "world.state.updated",
                    data={
                        "revision_before": before,
                        "revision_after": self.world.revision,
                        "cause": action["cause"],
                    },
                )  # noqa: E701, E702

    async def _apply_aci_outcome(
        self,
        session: AgentSession,
        event: AgentEvent,
        before_revision: int,
        *,
        mutations: int,
        error: Exception | None,
    ) -> None:
        plan = _call(
            "aci_outcome",
            event_type=event.type,
            ok=error is None,
            error_type=type(error).__name__ if error is not None else None,
            message=str(error) if error is not None else None,
            mutations=mutations,
            revision_before=before_revision,
            revision_after=self.world.revision,
        )
        self.stats.aci_accepted += plan["accepted"]
        self.stats.aci_rejected += plan["rejected"]
        self.stats.aci_world_mutations += plan["world_mutations"]
        await self._apply_actions(session, plan["actions"])  # noqa: E701, E702, E704

    async def process_event(
        self,
        session: AgentSession,
        event: AgentEvent,
        *,
        trusted_verdict: AuthorizedActionVerdict | None = None,
    ) -> SolverDecision:
        progress, world, stats = self.progress, self.world, self.stats
        ingress = _call(
            "event_ingress_plan",
            event_type=event.type,
            data=event.data,
            event_id=event.event_id,
            correlations=list(progress.tool_event_correlations.items()),
            active_actions=list(progress.active_actions.values()),
            dedupe_id=self._dedupe_id,
            world_revision=world.revision,
            no_progress_count=progress.no_progress_count,
            remaining_budget_fraction=progress.remaining_budget_fraction,
        )  # noqa: E702
        if event.type in {"tool.call", "tool.result"}:
            data = dict(event.data)
            if ingress["correlations"] is not None:
                data["tool_call_id"] = ingress["data"]["tool_call_id"]
                progress.tool_event_correlations.clear()
                progress.tool_event_correlations.update(
                    (str(k), str(v)) for k, v in ingress["correlations"]
                )  # noqa: E702
            event = AgentEvent(type=event.type, data=data, event_id=event.event_id)
        duplicate = ingress["duplicate"]
        if duplicate is not None:
            setattr(stats, duplicate["stats_field"], getattr(stats, duplicate["stats_field"]) + 1)
            await self._apply_actions(session, duplicate["actions"])
            return SolverDecision(SolverAction(duplicate["action"]), duplicate["reason"])  # noqa: E701, E702
        progress.record_event(event)
        before_revision = world.revision
        observation_plan = _call(
            "event_observation_plan",
            actor=self.actor,
            event_type=event.type,
            data=event.data,
            event_id=event.event_id,
            last_action=progress.last_action or {},
            stats={
                "tool_calls": stats.tool_calls,
                "tool_failures": stats.tool_failures,
                "tool_time_ms": stats.tool_time_ms,
                "slow_tool_calls": stats.slow_tool_calls,
            },
        )
        await self._apply_actions(session, observation_plan["actions"])  # noqa: E702
        for field_name, value in observation_plan["stats"].items():
            setattr(stats, field_name, value)  # noqa: E701
        try:
            mutations = self.typed_aci.apply(
                event, world=world, progress=progress, actor=self.actor
            )  # noqa: E701
        except (KeyError, TypeError, ValueError) as exc:
            _logger.warning(
                "aci event rejected event_type=%s error_type=%s", event.type, type(exc).__name__
            )
            await self._apply_aci_outcome(session, event, before_revision, mutations=0, error=exc)  # noqa: E701, E702
        else:
            await self._apply_aci_outcome(
                session, event, before_revision, mutations=mutations, error=None
            )  # noqa: E701
        live_ingest = self.world_inbox.poll()
        stats.inbox_accepted += live_ingest.accepted
        stats.inbox_rejected += live_ingest.rejected  # noqa: E702
        for hint in self.hint_cursor.poll():
            observation = self._absorb_operator_hint(hint)
            if observation is not None:
                self._count_steer("hint")
                await session.observe(AgentObservation(**observation))  # noqa: E701, E702
        after_revision = world.revision
        if live_ingest.accepted or live_ingest.rejected:
            self.trace.emit(
                "world.ingested",
                data=_call(
                    "live_ingest_trace_data",
                    accepted=live_ingest.accepted,
                    rejected=live_ingest.rejected,
                    errors=[error.model_dump() for error in live_ingest.errors[:10]],
                    revision_before=before_revision,
                    revision_after=after_revision,
                ),
            )  # noqa: E701
        if after_revision != before_revision:
            self.trace.emit(
                "world.state.updated",
                data={"revision_before": before_revision, "revision_after": after_revision},
            )  # noqa: E701
        if event.type in self.VERIFY_EVENTS:
            verification = self.action_verifier.verify(
                progress,
                run_id=self.trace.run_id,
                planned_world_revision=self.planned_world_revision,
                current_world_revision=after_revision,
                evidence_world_revision=before_revision,
                trusted_verdict=trusted_verdict,
                observations=tuple(self._observations),
            )
            if verification is None:
                progress.skipped_verifications += 1  # noqa: E701
            else:
                plan = _call(
                    "verification_apply_plan",
                    verification=verification.model_dump(mode="json"),
                    last_action=progress.last_action or {},
                    last_verification_key=stats.last_verification_key,
                    world_revision=world.revision,
                    event_id=event.event_id,
                )
                if plan["changed"]:
                    key = plan["key"]
                    stats.last_verification_key = (
                        key[0],
                        key[1],
                        key[2],
                        tuple(key[3]),
                        key[4],
                        key[5],
                    )
                    progress.record_verification(verification)
                    self._count_steer(plan["steer_bucket"]) if plan[
                        "steer_bucket"
                    ] is not None else None
                    await self._apply_actions(session, plan["actions"], event_id=event.event_id)  # noqa: E701, E702
        self._write_context()
        progress.write(self.progress_path)
        self._sync_agent_views()  # noqa: E702
        steers = _call(
            "session_steer_plans",
            finalize_steered=self._finalize_steered,
            finalize_prompted=self._finalize_prompted,
            submission_due_steered=self._submission_due_steered,
            objective_completed=progress.objective_completed,
            exceeded_dimension=progress.budget_exceeded_dimension,
            budget_exceeded_at=progress.budget_exceeded_at is not None,
            submission_due_fraction=self.submission_due_fraction,
            submissions_attempted=progress.submissions_attempted,
            fractions=progress.budget_fractions(),
            event_type=event.type,
            summary_exists=self.summary_path.is_file()
            if event.type == "pi.agent_settled"
            else False,
            finalize_requests_submission=self.finalize_requests_submission,
        )
        for plan in steers:
            await self._apply_steer_plan(session, plan)  # noqa: E701
        decision = self.decide(event_type=event.type)
        plan = _call(
            "decision_plan",
            action=decision.action.value,
            reason=decision.reason,
            budget_exceeded_at=progress.budget_exceeded_at is not None,
            budget_grace_elapsed=progress.budget_grace_elapsed,
            event_type=event.type,
            event_id=event.event_id,
            world_revision=world.revision,
            no_progress_count=progress.no_progress_count,
            remaining_budget_fraction=progress.remaining_budget_fraction,
        )
        decision = SolverDecision(SolverAction(plan["action"]), plan["reason"])
        await self._apply_actions(session, plan["actions"])
        return decision  # noqa: E702

    def note_observation(self, observation: ObservationRecord) -> None:
        """Record something the Harness itself saw for the next verdict."""
        self._observations.append(observation)
        del self._observations[:-MAX_OBSERVATION_RECORDS]  # noqa: E702, E704

    def _count_steer(self, bucket: str) -> None:
        if bucket in self.stats.steer_counts:
            self.stats.steer_counts[bucket] += 1  # noqa: E701

    def note_delivered_steer(self, bucket: str) -> None:
        """Account for a steer delivered by a Harness-owned composition point."""
        bucket in self.stats.steer_counts or (_ for _ in ()).throw(
            ValueError(f"unknown steer bucket: {bucket}")
        )
        self._count_steer(bucket)  # noqa: E702, E704

    def metrics_snapshot(self) -> dict:
        """Run-level metric fields shared with ``result.json`` and the sweep summary."""
        return _call(
            "metrics_snapshot",
            stats=asdict(self.stats),
            progress={
                "refusal_count": self.progress.refusal_count,
                "consecutive_refusals": self.progress.consecutive_refusals,
                "last_refusal_reason": self.progress.last_refusal_reason,
            },
        )  # noqa: E702, E704

    processed_event_ids = property(
        lambda self: dict(_call("dedupe.snapshot", dedupe_id=self._dedupe_id))
    )

    def restore_processed_event_ids(self, processed_event_ids: dict[str, str]) -> None:
        """Take back the dedupe identities a checkpoint saved for this run."""
        _call(
            "dedupe.restore", dedupe_id=self._dedupe_id, entries=list(processed_event_ids.items())
        )  # noqa: E702, E704

    async def _apply_steer_plan(self, session: AgentSession, plan: dict) -> None:
        if plan["stamp_budget_exceeded"]:
            self.progress.budget_exceeded_at = datetime.now(UTC)  # noqa: E701
        for attr in plan["flag_attrs"]:
            setattr(self, attr, True)  # noqa: E701
        trace, observation = plan["trace"], plan["observation"]
        trace is not None and self.trace.emit(
            trace["type"], actor=trace["actor"], data=trace["data"]
        )
        plan["steer_bucket"] is not None and self._count_steer(plan["steer_bucket"])  # noqa: E702
        if observation is not None:
            await session.observe(AgentObservation(**observation))  # noqa: E701

    def decide(self, *, event_type: str | None = None) -> SolverDecision:
        del event_type
        return decide_solver_action(
            remaining_budget_fraction=self.progress.remaining_budget_fraction,
            consecutive_refusals=self.progress.consecutive_refusals,
            max_consecutive_refusals=self.progress.max_consecutive_refusals,
        )  # noqa: E702, E704

    def _absorb_operator_hint(self, hint: HintRecord, *, late: bool = False) -> dict | None:
        """Record an operator hint in World and trace; None when already delivered."""
        if hint.id in self._delivered_hint_ids:
            return None  # noqa: E701
        self._delivered_hint_ids.add(hint.id)
        plan = _call("hint_plan", hint_id=hint.id, text=hint.text, late=late)
        self.world.upsert("observation", Observation(**plan["observation"]), actor="harness")
        self.trace.emit("solver.hint", actor="harness", data=plan["trace_data"])
        return {"type": "solver.hint", "data": plan["observation_data"]}  # noqa: E702

    def finish_ingest(self) -> None:
        report = self.world_inbox.poll()
        self.stats.inbox_accepted += report.accepted
        self.stats.inbox_rejected += report.rejected
        self.trace.emit(
            "world.ingested",
            data=_call(
                "finish_ingest_trace_data",
                accepted=report.accepted,
                rejected=report.rejected,
                errors=[error.model_dump() for error in report.errors[:10]],
            ),
        )  # noqa: E702
        for hint in self.hint_cursor.poll():
            self._absorb_operator_hint(hint, late=True)  # noqa: E701

    def _write_context(self) -> None:
        snapshot = self.world.readonly_snapshot
        focus = self.context_builder.build_focus(
            snapshot, reference=self.context_query, subgoal=self.progress.current_subgoal
        )
        rendered = self.context_builder.render(
            snapshot,
            query=self.context_query,
            focus=focus,
            budget=self.progress.agent_budget_lines(),
            telemetry=self.progress.agent_telemetry_lines(),
        )
        (self.run_dir / "world.context.txt").write_text(rendered, encoding="utf-8")  # noqa: E702, E704

    def carry_forward_brief(self, reason: str) -> str:
        """Summarise the run into the state a fresh session must inherit."""
        snapshot = self.world.snapshot
        intent = self.progress.action_intent or {}
        return _call(
            "carry_forward_brief",
            reason=reason,
            revision=snapshot.revision,
            tool_calls=self.progress.tool_calls,
            confirmed_facts=list(self.progress.confirmed_facts),
            snapshot=snapshot.model_dump(mode="json"),
            current_subgoal=self.progress.current_subgoal,
            intent_description=intent.get("description"),
            notes_dir=str(self.notes_dir) if self.notes_dir is not None else None,
        )  # noqa: E702, E704

    def write_carry_forward_brief(self, reason: str) -> tuple[Path, str]:
        """Write the brief into the run directory and return it with its path."""
        brief = self.carry_forward_brief(reason)
        path = self.run_dir / "carry-forward.md"
        path.write_text(brief, encoding="utf-8")
        return path, brief  # noqa: E702, E704

    def _sync_agent_views(self) -> None:
        self.sync_agent_views is not None and self.sync_agent_views()  # noqa: E704
