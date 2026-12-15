"""Solver loop compatibility adapter over the TypeScript solver engine.

Per-event planning, correlation, steering, verification decisions, summary
section checks and the carry-forward brief live in ``harness/solver_loop/*.mts``
bundled to ``harness/solver_loop/engine.mjs``. This module keeps the Python
object interactions (World, trace, session, ACI, verifier, timers) and the
historical public surface.
"""
from __future__ import annotations

import logging
from collections.abc import Callable
from dataclasses import asdict, dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from typing import ClassVar

from .aci import TypedACI
from .action_verifier import ActionVerifier
from .hints import HINTS_FILE, HintCursor, HintRecord
from .progress import ProgressLedger, empty_steer_counts
from .secureio import read_regular_text
from .session import AgentEvent, AgentObservation, AgentSession
from .solver_policy import SolverAction, SolverDecision, decide_solver_action
from .trace import TraceRecorder
from .ts_runtime import RpcClient
from .verification import AuthorizedActionVerdict, ObservationRecord, VerifierRegistry
from .world import Observation, WorldContextBuilder, WorldRepository
from .world.live import WorldInboxCursor

_logger = logging.getLogger(__name__)

_ENGINE = Path(__file__).resolve().with_name("solver_loop") / "engine.mjs"
_client = RpcClient(_ENGINE, label="solver loop", default=str)

MAX_PROCESSED_EVENT_IDS = 50_000
# Harness observations answer "what did the Harness itself see" for the next
# action verdict; they are bounded and never mirror the trace.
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
CONTEXT_BRIEF_FAILURES = 5


def missing_summary_sections(summary_path: Path) -> list[str]:
    """Return the report sections the Agent did not write (bounded, no symlinks)."""
    text: str | None = None
    try:
        if summary_path.stat(follow_symlinks=False).st_size <= MAX_SUMMARY_BYTES:
            text = read_regular_text(summary_path, max_bytes=MAX_SUMMARY_BYTES)
    except (OSError, ValueError):
        pass
    return list(_client.call("missing_sections", {"text": text}))


@dataclass
class SolverLoopStats:
    aci_accepted: int = 0
    aci_rejected: int = 0
    aci_world_mutations: int = 0
    inbox_accepted: int = 0
    inbox_rejected: int = 0
    duplicate_events: int = 0
    conflicting_event_ids: int = 0
    # Delivered Agent observations by bucket: only what the Agent received.
    steer_counts: dict[str, int] = field(default_factory=empty_steer_counts)
    tool_calls: int = 0
    tool_failures: int = 0
    tool_time_ms: int = 0
    slow_tool_calls: list[dict] = field(default_factory=list)
    context_tokens_final: int = 0
    last_verification_key: tuple | None = None


class SolverLoop:
    """Shared state/verification loop for interactive AgentSession execution."""

    VERIFY_EVENTS: ClassVar[frozenset[str]] = frozenset(
        {"tool.result", "progress.updated", "world.observe"}
    )

    def __init__(
        self, *, world: WorldRepository, progress: ProgressLedger, run_dir: Path,
        trace: TraceRecorder, actor: str, context_query: str, planned_world_revision: int,
        typed_aci: TypedACI | None = None, action_verifier: ActionVerifier | None = None,
        verifier_registry: VerifierRegistry | None = None,
        context_builder: WorldContextBuilder | None = None,
        world_inbox: WorldInboxCursor | None = None, finalize_requests_submission: bool = False,
        submission_due_fraction: float | None = None,
        processed_event_ids: dict[str, str] | None = None,
        hint_cursor: HintCursor | None = None, world_inbox_path: Path | None = None,
        sync_agent_views: Callable[[], None] | None = None, summary_path: Path | None = None,
        notes_dir: Path | None = None,
    ) -> None:
        self.world, self.progress, self.run_dir = world, progress, run_dir
        self.trace, self.actor = trace, actor
        self.context_query = context_query
        self.planned_world_revision = planned_world_revision
        self.typed_aci = typed_aci or TypedACI()
        self.verifier_registry = verifier_registry or VerifierRegistry()
        self.action_verifier = action_verifier or ActionVerifier(self.verifier_registry)
        self.context_builder = context_builder or WorldContextBuilder()
        self.world_inbox = world_inbox or WorldInboxCursor(
            world_inbox_path or run_dir / "world.inbox.jsonl", world, actor=actor
        )
        self.hint_cursor = hint_cursor or HintCursor(run_dir / HINTS_FILE)
        # Cursor offsets are not checkpointed; World observations are the durable
        # delivery ledger so a resumed loop does not re-steer hints.
        self._delivered_hint_ids: set[str] = {
            record_id.removeprefix("human.hint:")
            for record_id in world.readonly_snapshot.observations
            if record_id.startswith("human.hint:")
        }
        self.progress_path = run_dir / "progress.json"
        self.summary_path = summary_path or (run_dir / "agent.summary.md")
        self.notes_dir, self.sync_agent_views = notes_dir, sync_agent_views
        self.finalize_requests_submission = finalize_requests_submission
        self.submission_due_fraction = submission_due_fraction
        self._finalize_steered = self._finalize_prompted = False
        self._submission_due_steered = False
        self._observations: list[ObservationRecord] = []
        self.stats = SolverLoopStats()
        self._processed_event_ids: dict[str, str] = dict(processed_event_ids or {})

    def _correlate_legacy_tool_event(self, event: AgentEvent) -> AgentEvent:
        if event.type not in {"tool.call", "tool.result"}:
            return event
        correlations = self.progress.tool_event_correlations
        plan = _client.call("correlate_tool_event", {
            "event_type": event.type, "data": event.data, "event_id": event.event_id,
            "correlations": [[key, value] for key, value in correlations.items()],
            "active_actions": list(self.progress.active_actions.values()),
        })
        data = dict(event.data)
        if plan["correlated"]:
            data["tool_call_id"] = plan["tool_call_id"]
            correlations.clear()
            correlations.update((str(k), str(v)) for k, v in plan["correlations"])
        return AgentEvent(type=event.type, data=data, event_id=event.event_id)

    async def _duplicate_event_decision(
        self, session: AgentSession, event: AgentEvent, reason: str, duplicate: bool
    ) -> SolverDecision:
        if duplicate:
            self.stats.duplicate_events += 1
        else:
            self.stats.conflicting_event_ids += 1
            data = {"event_id": event.event_id, "event_type": event.type}
            self.trace.emit("event.id_conflict", actor="harness", data=data)
            await session.observe(AgentObservation(type="event.id_conflict", data=data))
        decision = SolverDecision(SolverAction.CONTINUE, reason)
        self._emit_decision(decision, event_type=event.type, event_id=event.event_id)
        return decision

    async def _apply_aci_outcome(
        self, session: AgentSession, event: AgentEvent, before_revision: int,
        *, mutations: int, error: Exception | None,
    ) -> None:
        plan = _client.call("aci_outcome", {
            "event_type": event.type, "ok": error is None,
            "error_type": type(error).__name__ if error is not None else None,
            "message": str(error) if error is not None else None,
            "mutations": mutations, "revision_before": before_revision,
            "revision_after": self.world.revision,
        })
        self.stats.aci_accepted += plan["accepted"]
        self.stats.aci_rejected += plan["rejected"]
        self.stats.aci_world_mutations += plan["world_mutations"]
        for action in plan["actions"]:
            if action["kind"] == "trace":
                self.trace.emit(action["type"], actor=action["actor"], data=action["data"])
            else:
                await session.observe(
                    AgentObservation(type=action["type"], data=action["data"]))

    async def process_event(
        self, session: AgentSession, event: AgentEvent, *,
        trusted_verdict: AuthorizedActionVerdict | None = None,
    ) -> SolverDecision:
        event = self._correlate_legacy_tool_event(event)
        if event.event_id:
            fingerprint = _client.call(
                "event_fingerprint", {"event_type": event.type, "data": event.data})
            previous = self._processed_event_ids.get(event.event_id)
            if previous == fingerprint:
                return await self._duplicate_event_decision(
                    session, event, "duplicate_event", True)
            if previous is not None:
                return await self._duplicate_event_decision(
                    session, event, "conflicting_event_id", False)
            self._processed_event_ids[event.event_id] = fingerprint
            if len(self._processed_event_ids) > MAX_PROCESSED_EVENT_IDS:
                self._processed_event_ids.pop(next(iter(self._processed_event_ids)))

        self.progress.record_event(event)
        before_revision = self.world.revision
        if event.type in {"tool.call", "tool.result"}:
            plan = _client.call("tool_event_plan", {
                "event_type": event.type, "data": event.data, "event_id": event.event_id,
                "last_action": self.progress.last_action or {},
                "stats": {
                    "tool_calls": self.stats.tool_calls,
                    "tool_failures": self.stats.tool_failures,
                    "tool_time_ms": self.stats.tool_time_ms,
                    "slow_tool_calls": self.stats.slow_tool_calls,
                },
            })
            trace = plan["trace"]
            if trace is not None:
                self.trace.emit(
                    event.type, actor=self.actor, data=trace["data"],
                    parent_event_id=event.event_id, action_id=trace["action_id"])
                metrics = plan["metrics"]
                if metrics is not None:
                    self.stats.tool_calls = metrics["tool_calls"]
                    self.stats.tool_failures = metrics["tool_failures"]
                    self.stats.tool_time_ms = metrics["tool_time_ms"]
                    self.stats.slow_tool_calls = metrics["slow_tool_calls"]
                    if metrics["slow_event"] is not None:
                        self.trace.emit("tool.slow", actor="harness", data=metrics["slow_event"])

        if event.type == "context.compacted":
            # Agent-authored compaction telemetry (untrusted), never evidence.
            self.trace.emit("context.compacted", actor=self.actor, data=event.data)
        if event.type == "model.response":
            plan = _client.call("model_response_plan", {"data": event.data})
            self.trace.emit("model.response", actor=self.actor, data=plan["response"])
            if plan["refusal"] is not None:
                self.trace.emit("model.refusal", actor=self.actor, data=plan["refusal"])
        if event.type == "model.usage":
            prompt = _client.call("context_prompt_tokens", {"data": event.data})
            if prompt:
                self.stats.context_tokens_final = prompt

        try:
            mutations = self.typed_aci.apply(
                event, world=self.world, progress=self.progress, actor=self.actor)
        except (KeyError, TypeError, ValueError) as exc:
            _logger.warning(
                "aci event rejected event_type=%s error_type=%s",
                event.type, type(exc).__name__)
            await self._apply_aci_outcome(
                session, event, before_revision, mutations=0, error=exc)
        else:
            await self._apply_aci_outcome(
                session, event, before_revision, mutations=mutations, error=None)

        live_ingest = self.world_inbox.poll()
        self.stats.inbox_accepted += live_ingest.accepted
        self.stats.inbox_rejected += live_ingest.rejected
        for hint in self.hint_cursor.poll():
            observation = self._absorb_operator_hint(hint)
            if observation is not None:
                self._count_steer("hint")
                await session.observe(AgentObservation(**observation))
        after_revision = self.world.revision
        if live_ingest.accepted or live_ingest.rejected:
            self.trace.emit("world.ingested", data=_client.call("live_ingest_trace_data", {
                "accepted": live_ingest.accepted, "rejected": live_ingest.rejected,
                "errors": [error.model_dump() for error in live_ingest.errors[:10]],
                "revision_before": before_revision, "revision_after": after_revision,
            }))
        if after_revision != before_revision:
            self.trace.emit("world.state.updated", data={
                "revision_before": before_revision, "revision_after": after_revision})

        if event.type in self.VERIFY_EVENTS:
            verification = self.action_verifier.verify(
                self.progress, run_id=self.trace.run_id,
                planned_world_revision=self.planned_world_revision,
                current_world_revision=after_revision, evidence_world_revision=before_revision,
                trusted_verdict=trusted_verdict, observations=tuple(self._observations),
            )
            if verification is None:
                self.progress.skipped_verifications += 1
            else:
                dump = verification.model_dump(mode="json")
                plan = _client.call("verification_plan", {
                    "verification": dump, "last_action": self.progress.last_action or {},
                    "last_verification_key": self.stats.last_verification_key,
                })
                if plan["changed"]:
                    key = plan["key"]
                    self.stats.last_verification_key = (
                        key[0], key[1], key[2], tuple(key[3]), key[4], key[5])
                    self.progress.record_verification(verification)
                    verified = plan["verified"]
                    if verified is not None:
                        revision_before = self.world.revision
                        self.world.upsert(
                            "observation", Observation(**verified["observation"]),
                            actor="harness", source_event_id=event.event_id)
                        self.trace.emit("world.state.updated", data={
                            "revision_before": revision_before,
                            "revision_after": self.world.revision,
                            "cause": "action.verified",
                        })
                    self.trace.emit("action.verified", actor="harness", data=dump)
                    if plan["steer"]:
                        self._count_steer("verification")
                        await session.observe(
                            AgentObservation(type="solver.verification", data=dump))

        # One projection, one progress write and one Agent-view sync per event.
        self._write_context()
        self.progress.write(self.progress_path)
        self._sync_agent_views()
        await self._maybe_steer_submission_due(session)
        await self._maybe_steer_finalize(session)
        await self._maybe_reask_finalize(session, event_type=event.type)
        decision = self._hold_stop_for_budget_grace(self.decide(event_type=event.type))
        if decision.action is SolverAction.STOP:
            await session.observe(
                AgentObservation(type="solver.stop", data={"reason": decision.reason}))
        self._emit_decision(decision, event_type=event.type, event_id=event.event_id)
        return decision

    def note_observation(self, observation: ObservationRecord) -> None:
        """Record something the Harness itself saw for the next verdict."""
        self._observations.append(observation)
        del self._observations[:-MAX_OBSERVATION_RECORDS]

    def _count_steer(self, bucket: str) -> None:
        counts = self.stats.steer_counts
        if bucket in counts:
            counts[bucket] += 1

    def note_delivered_steer(self, bucket: str) -> None:
        """Account for a steer delivered by a Harness-owned composition point."""
        if bucket not in self.stats.steer_counts:
            raise ValueError(f"unknown steer bucket: {bucket}")
        self._count_steer(bucket)

    def metrics_snapshot(self) -> dict:
        """Run-level metric fields shared with ``result.json`` and the sweep summary."""
        return _client.call("metrics_snapshot", {
            "stats": asdict(self.stats),
            "progress": {
                "refusal_count": self.progress.refusal_count,
                "consecutive_refusals": self.progress.consecutive_refusals,
                "last_refusal_reason": self.progress.last_refusal_reason,
            },
        })

    def _emit_decision(
        self, decision: SolverDecision, *, event_type: str, event_id: str | None
    ) -> None:
        data = _client.call("decision_trace_data", {
            "action": decision.action.value, "reason": decision.reason,
            "event_type": event_type, "event_id": event_id,
            "world_revision": self.world.revision,
            "no_progress_count": self.progress.no_progress_count,
            "remaining_budget_fraction": self.progress.remaining_budget_fraction,
        })
        self.trace.emit("solver.decision", actor="harness", data=data)

    @property
    def processed_event_ids(self) -> dict[str, str]:
        return dict(self._processed_event_ids)

    def restore_processed_event_ids(self, processed_event_ids: dict[str, str]) -> None:
        """Take back the dedupe identities a checkpoint saved for this run."""
        for event_id, fingerprint in processed_event_ids.items():
            self._processed_event_ids[event_id] = fingerprint
            if len(self._processed_event_ids) > MAX_PROCESSED_EVENT_IDS:
                self._processed_event_ids.pop(next(iter(self._processed_event_ids)))

    async def _apply_steer_plan(self, session: AgentSession, plan: dict) -> None:
        if plan["stamp_budget_exceeded"]:
            self.progress.budget_exceeded_at = datetime.now(UTC)
        for attr, flag in (
            ("_finalize_steered", "set_finalize_steered"),
            ("_submission_due_steered", "set_submission_due_steered"),
            ("_finalize_prompted", "set_finalize_prompted"),
        ):
            if plan[flag]:
                setattr(self, attr, True)
        trace, observation = plan["trace"], plan["observation"]
        if trace is not None:
            self.trace.emit(trace["type"], actor=trace["actor"], data=trace["data"])
        if plan["steer_bucket"] is not None:
            self._count_steer(plan["steer_bucket"])
        if observation is not None:
            await session.observe(AgentObservation(**observation))

    async def _maybe_steer_finalize(self, session: AgentSession) -> None:
        """Ask the Agent for a final report once a soft limit is exceeded."""
        plan = _client.call("finalize_plan", {
            "finalize_steered": self._finalize_steered,
            "objective_completed": self.progress.objective_completed,
            "exceeded_dimension": self.progress.budget_exceeded_dimension,
            "budget_exceeded_at": self.progress.budget_exceeded_at is not None,
            "finalize_requests_submission": self.finalize_requests_submission,
        })
        await self._apply_steer_plan(session, plan)

    async def _maybe_steer_submission_due(self, session: AgentSession) -> None:
        """Notice a scored run that reached the halfway mark without submitting."""
        plan = _client.call("submission_due_plan", {
            "submission_due_steered": self._submission_due_steered,
            "objective_completed": self.progress.objective_completed,
            "submission_due_fraction": self.submission_due_fraction,
            "submissions_attempted": self.progress.submissions_attempted,
            "fractions": self.progress.budget_fractions(),
        })
        await self._apply_steer_plan(session, plan)

    def _hold_stop_for_budget_grace(self, decision: SolverDecision) -> SolverDecision:
        """Keep the loop alive inside the post-exhaustion grace window."""
        if decision.action is not SolverAction.STOP:
            return decision
        plan = _client.call("hold_stop_plan", {
            "action": decision.action.value, "reason": decision.reason,
            "budget_exceeded_at": self.progress.budget_exceeded_at is not None,
            "budget_grace_elapsed": self.progress.budget_grace_elapsed,
        })
        if plan is None:
            return decision
        return SolverDecision(SolverAction(plan["action"]), plan["reason"])

    async def _maybe_reask_finalize(self, session: AgentSession, *, event_type: str) -> None:
        """Re-ask for the summary once a settled Agent has not written it."""
        plan = _client.call("reask_finalize_plan", {
            "finalize_steered": self._finalize_steered,
            "finalize_prompted": self._finalize_prompted,
            "objective_completed": self.progress.objective_completed,
            "event_type": event_type,
            "summary_exists": (
                self.summary_path.is_file() if event_type == "pi.agent_settled" else False),
            "finalize_requests_submission": self.finalize_requests_submission,
        })
        await self._apply_steer_plan(session, plan)

    def decide(self, *, event_type: str | None = None) -> SolverDecision:
        # ``event_type`` is retained for callers that log the triggering event;
        # it deliberately does not affect the stop law.
        del event_type
        return decide_solver_action(
            remaining_budget_fraction=self.progress.remaining_budget_fraction,
            consecutive_refusals=self.progress.consecutive_refusals,
            max_consecutive_refusals=self.progress.max_consecutive_refusals,
        )

    def _absorb_operator_hint(self, hint: HintRecord, *, late: bool = False) -> dict | None:
        """Record an operator hint in World and trace; None when already delivered."""
        if hint.id in self._delivered_hint_ids:
            return None
        self._delivered_hint_ids.add(hint.id)
        plan = _client.call("hint_plan", {"hint_id": hint.id, "text": hint.text, "late": late})
        self.world.upsert("observation", Observation(**plan["observation"]), actor="harness")
        self.trace.emit("solver.hint", actor="harness", data=plan["trace_data"])
        return {"type": "solver.hint", "data": plan["observation_data"]}

    def finish_ingest(self) -> None:
        report = self.world_inbox.poll()
        self.stats.inbox_accepted += report.accepted
        self.stats.inbox_rejected += report.rejected
        data = _client.call("finish_ingest_trace_data", {
            "accepted": report.accepted, "rejected": report.rejected,
            "errors": [error.model_dump() for error in report.errors[:10]],
        })
        self.trace.emit("world.ingested", data=data)
        # Late hints still land in the World for the end-of-run summary.
        for hint in self.hint_cursor.poll():
            self._absorb_operator_hint(hint, late=True)

    def _write_context(self) -> None:
        # One snapshot for focus and render keeps the written context
        # revision-consistent; readonly_snapshot avoids copying every record.
        snapshot = self.world.readonly_snapshot
        focus = self.context_builder.build_focus(
            snapshot, reference=self.context_query, subgoal=self.progress.current_subgoal)
        rendered = self.context_builder.render(
            snapshot, query=self.context_query, focus=focus,
            budget=self.progress.agent_budget_lines(),
            telemetry=self.progress.agent_telemetry_lines())
        (self.run_dir / "world.context.txt").write_text(rendered, encoding="utf-8")

    def carry_forward_brief(self, reason: str) -> str:
        """Summarise the run into the state a fresh session must inherit."""
        snapshot = self.world.snapshot
        intent = self.progress.action_intent or {}
        return _client.call("carry_forward_brief", {
            "reason": reason, "revision": snapshot.revision,
            "tool_calls": self.progress.tool_calls,
            "confirmed_facts": list(self.progress.confirmed_facts),
            "snapshot": snapshot.model_dump(mode="json"),
            "current_subgoal": self.progress.current_subgoal,
            "intent_description": intent.get("description"),
            "notes_dir": str(self.notes_dir) if self.notes_dir is not None else None,
        })

    def write_carry_forward_brief(self, reason: str) -> tuple[Path, str]:
        """Write the brief into the run directory and return it with its path."""
        brief = self.carry_forward_brief(reason)
        path = self.run_dir / "carry-forward.md"
        path.write_text(brief, encoding="utf-8")
        return path, brief

    def _sync_agent_views(self) -> None:
        if self.sync_agent_views is not None:
            self.sync_agent_views()
