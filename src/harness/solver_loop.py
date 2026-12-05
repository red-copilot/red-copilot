from __future__ import annotations

import hashlib
import json
import logging
import re
import uuid
from collections.abc import Callable
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from typing import ClassVar

from .aci import TypedACI
from .action_verifier import ActionVerifier
from .hints import HINTS_FILE, HintCursor, HintRecord
from .progress import SLOW_TOOL_CALLS, ProgressLedger, empty_steer_counts
from .secureio import read_regular_text
from .session import AgentEvent, AgentObservation, AgentSession
from .solver_policy import SolverAction, SolverDecision, decide_solver_action
from .trace import TraceRecorder
from .verification import (
    AuthorizedActionVerdict,
    ObservationRecord,
    VerifierRegistry,
)
from .world import (
    Observation,
    Provenance,
    WorldContextBuilder,
    WorldRepository,
)
from .world.live import WorldInboxCursor

_logger = logging.getLogger(__name__)

MAX_PROCESSED_EVENT_IDS = 50_000
# Harness observations are kept bounded: they exist to answer "what did the
# Harness itself see" for the next action verdict, not to mirror the trace.
MAX_OBSERVATION_RECORDS = 32

# A single blocking command is the largest avoidable cost observed in the
# 2026-10-16 sweep: 19 calls ran past 180s and the longest held 927s of an
# 1800s window. The Agent picks its own per-command timeout, so the Harness
# states the ceiling in the context and marks every call that exceeds it; the
# hard clamp lives in the opt-in Pi extension.
SLOW_TOOL_CALL_MS = 180_000

# The finalize steer asks for a report with these four sections. The Agent's
# summary is untrusted text, so the Harness only *reports* what is missing; it
# never fails a run because a heading is absent. The generic English markers are
# matched as whole words: "confirmed" is a substring of "unconfirmed", so a
# plain membership test would count one section's heading for another.
SUMMARY_SECTIONS: tuple[tuple[str, tuple[str, ...]], ...] = (
    ("confirmed", ("已确认事实", "confirmed fact", "confirmed")),
    ("unconfirmed", ("未确认假设", "unconfirmed", "hypothes")),
    ("ruled out", ("已尝试并排除", "ruled out", "tried and")),
    ("unfinished", ("未完成意图", "unfinished", "open intent")),
)
MAX_SUMMARY_BYTES = 256 * 1024

# The carry-forward brief replaces a long transcript with the short version of
# the same state. It is deliberately small: it must fit in any context.
CONTEXT_BRIEF_MAX_CHARS = 8000
CONTEXT_BRIEF_FACTS = 12
CONTEXT_BRIEF_RULED_OUT = 8
CONTEXT_BRIEF_FAILURES = 5


def _mentions_summary_marker(text: str, marker: str) -> bool:
    """True when a marker appears as its own word rather than inside a longer one."""
    return re.search(rf"(?<![a-z0-9]){re.escape(marker)}", text) is not None


def missing_summary_sections(summary_path: Path) -> list[str]:
    """Return the report sections the Agent did not write.

    A missing or unreadable summary reports every section as missing; the
    caller decides whether that is worth a trace event. The path is
    Agent-authored, so the read is bounded and refuses to follow a symlink
    (the workspace is container-writable and every read is hostile input).
    """
    try:
        if summary_path.stat(follow_symlinks=False).st_size > MAX_SUMMARY_BYTES:
            return [name for name, _ in SUMMARY_SECTIONS]
        text = read_regular_text(summary_path, max_bytes=MAX_SUMMARY_BYTES).lower()
    except (OSError, ValueError):
        return [name for name, _ in SUMMARY_SECTIONS]
    missing: list[str] = []
    for name, markers in SUMMARY_SECTIONS:
        if not any(_mentions_summary_marker(text, marker.lower()) for marker in markers):
            missing.append(name)
    return missing


@dataclass
class SolverLoopStats:
    aci_accepted: int = 0
    aci_rejected: int = 0
    aci_world_mutations: int = 0
    inbox_accepted: int = 0
    inbox_rejected: int = 0
    duplicate_events: int = 0
    conflicting_event_ids: int = 0
    # Delivered Agent observations by bucket. Only what the Agent actually
    # received is counted, so a quieted steer is absent from both this count
    # and the feedback file it mirrors.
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
        self.world = world
        self.progress = progress
        self.run_dir = run_dir
        self.trace = trace
        self.actor = actor
        self.context_query = context_query
        self.planned_world_revision = planned_world_revision
        self.typed_aci = typed_aci or TypedACI()
        self.verifier_registry = verifier_registry or VerifierRegistry()
        self.action_verifier = action_verifier or ActionVerifier(self.verifier_registry)
        self.context_builder = context_builder or WorldContextBuilder()
        self.world_inbox = world_inbox or WorldInboxCursor(
            world_inbox_path or run_dir / "world.inbox.jsonl",
            world,
            actor=actor,
        )
        self.hint_cursor = hint_cursor or HintCursor(run_dir / HINTS_FILE)
        # The cursor offset is not checkpointed; World observations are the
        # durable delivery ledger so a resumed loop does not re-steer hints.
        self._delivered_hint_ids: set[str] = {
            record_id.removeprefix("human.hint:")
            for record_id in world.readonly_snapshot.observations
            if record_id.startswith("human.hint:")
        }
        self.progress_path = run_dir / "progress.json"
        self.summary_path = summary_path or (run_dir / "agent.summary.md")
        self.notes_dir = notes_dir
        self.sync_agent_views = sync_agent_views
        # Externally evaluated runs score through submitted candidates, so the
        # finalize instruction has to ask for one and the loop has to notice a
        # run that reached the halfway mark without submitting anything.
        self.finalize_requests_submission = finalize_requests_submission
        self.submission_due_fraction = submission_due_fraction
        self._finalize_steered = False
        self._finalize_prompted = False
        self._submission_due_steered = False
        self._observations: list[ObservationRecord] = []
        self.stats = SolverLoopStats()
        self._processed_event_ids: dict[str, str] = dict(processed_event_ids or {})

    def _correlate_legacy_tool_event(self, event: AgentEvent) -> AgentEvent:
        if event.type not in {"tool.call", "tool.result"}:
            return event
        data = dict(event.data)
        event_id = event.event_id
        call_id = data.get("tool_call_id")
        valid_call_id = isinstance(call_id, str) and 0 < len(call_id) <= 256
        correlations = self.progress.tool_event_correlations
        if not valid_call_id and isinstance(event_id, str):
            call_id = correlations.get(event_id)
            valid_call_id = isinstance(call_id, str) and 0 < len(call_id) <= 256

        if not valid_call_id and event.type == "tool.call":
            if isinstance(event_id, str) and event_id:
                seed = event_id.encode("utf-8")
                call_id = f"legacy_{hashlib.sha256(seed).hexdigest()[:32]}"
            else:
                call_id = f"legacy_{uuid.uuid4().hex}"
            valid_call_id = True
        elif not valid_call_id and event.type == "tool.result":
            tool = data.get("tool")
            candidates = [
                action
                for action in self.progress.active_actions.values()
                if not isinstance(tool, str) or action.get("tool") == tool
            ]
            if len(candidates) == 1:
                candidate_id = candidates[0].get("tool_call_id")
                if isinstance(candidate_id, str) and candidate_id:
                    call_id = candidate_id
                    valid_call_id = True

        if valid_call_id:
            data["tool_call_id"] = call_id
            if isinstance(event_id, str) and event_id:
                correlations[event_id] = call_id
                if len(correlations) > 100_000:
                    correlations.pop(next(iter(correlations)))
        return AgentEvent(type=event.type, data=data, event_id=event.event_id)

    async def process_event(
        self,
        session: AgentSession,
        event: AgentEvent,
        *,
        trusted_verdict: AuthorizedActionVerdict | None = None,
    ) -> SolverDecision:
        event = self._correlate_legacy_tool_event(event)
        if event.event_id:
            canonical = json.dumps(
                {"type": event.type, "data": event.data},
                ensure_ascii=False,
                sort_keys=True,
                separators=(",", ":"),
                default=str,
            )
            fingerprint = hashlib.sha256(canonical.encode("utf-8")).hexdigest()
            previous = self._processed_event_ids.get(event.event_id)
            if previous == fingerprint:
                self.stats.duplicate_events += 1
                decision = SolverDecision(SolverAction.CONTINUE, "duplicate_event")
                self._emit_decision(decision, event_type=event.type, event_id=event.event_id)
                return decision
            if previous is not None:
                self.stats.conflicting_event_ids += 1
                self.trace.emit(
                    "event.id_conflict",
                    actor="harness",
                    data={"event_id": event.event_id, "event_type": event.type},
                )
                await session.observe(
                    AgentObservation(
                        type="event.id_conflict",
                        data={"event_id": event.event_id, "event_type": event.type},
                    )
                )
                decision = SolverDecision(SolverAction.CONTINUE, "conflicting_event_id")
                self._emit_decision(decision, event_type=event.type, event_id=event.event_id)
                return decision
            self._processed_event_ids[event.event_id] = fingerprint
            if len(self._processed_event_ids) > MAX_PROCESSED_EVENT_IDS:
                self._processed_event_ids.pop(next(iter(self._processed_event_ids)))

        self.progress.record_event(event)
        # One durable progress write per event, at the end of this method.
        # The write this replaces fired before the ACI and verification
        # updates, so it recorded only the raw event counters: twice the
        # fsyncs for less state, and a wider crash window where progress
        # leads the checkpoint. The documented recovery skew (progress
        # ahead by exactly one event) is created by this final write
        # racing the checkpoint commit either way.
        before_revision = self.world.revision
        if event.type in {"tool.call", "tool.result"}:
            tool_call_id = event.data.get("tool_call_id")
            if isinstance(tool_call_id, str) and 0 < len(tool_call_id) <= 256:
                trace_data: dict[str, object] = {
                    "tool": event.data.get("tool"),
                    "tool_call_id": tool_call_id,
                    "skill_id": (self.progress.last_action or {}).get("skill_id"),
                    "source_event_id": (
                        event.event_id
                        if isinstance(event.event_id, str) and len(event.event_id) <= 256
                        else None
                    ),
                }
                if event.type == "tool.result":
                    trace_data["is_error"] = bool(event.data.get("is_error", False))
                    trace_data["execution_status"] = (self.progress.last_action or {}).get("status")
                self.trace.emit(
                    event.type,
                    actor=self.actor,
                    data=trace_data,
                    parent_event_id=event.event_id,
                    action_id=tool_call_id,
                )
                if event.type == "tool.result":
                    self._record_tool_metrics(event)

        if event.type == "context.compacted":
            # Agent-authored compaction telemetry (untrusted): mirrored with
            # the agent actor so a run audit can see where the model's
            # context was cut, never as evidence.
            self.trace.emit(
                "context.compacted", actor=self.actor, data=event.data
            )

        if event.type == "model.response":
            response = {
                "provider": event.data.get("provider"),
                "model": event.data.get("model"),
                "stop_reason": event.data.get("stop_reason"),
                "refusal": event.data.get("refusal") is True,
                "refusal_reason": event.data.get("refusal_reason"),
            }
            self.trace.emit("model.response", actor=self.actor, data=response)
            if response["refusal"]:
                self.trace.emit(
                    "model.refusal",
                    actor=self.actor,
                    data={
                        "provider": response["provider"],
                        "model": response["model"],
                        "reason": response["refusal_reason"],
                    },
                )

        if event.type == "model.usage":
            self._record_context_metrics(event)

        try:
            aci_mutations = self.typed_aci.apply(
                event,
                world=self.world,
                progress=self.progress,
                actor=self.actor,
            )
        except (KeyError, TypeError, ValueError) as exc:
            aci_mutations = 0
            self.stats.aci_rejected += 1
            _logger.warning(
                "aci event rejected event_type=%s error_type=%s",
                event.type,
                type(exc).__name__,
            )
            self.trace.emit(
                "aci.rejected",
                actor="harness",
                data={
                    "event_type": event.type,
                    "error_type": type(exc).__name__,
                    "message": str(exc),
                },
            )
            await session.observe(
                AgentObservation(
                    type="aci.feedback",
                    data={
                        "accepted": False,
                        "event_type": event.type,
                        "message": str(exc),
                    },
                )
            )
        else:
            if event.type.startswith(("world.", "action.")):
                self.stats.aci_accepted += 1
                await session.observe(
                    AgentObservation(
                        type="aci.feedback",
                        data={
                            "accepted": True,
                            "event_type": event.type,
                            "world_mutations": aci_mutations,
                        },
                    )
                )
            self.stats.aci_world_mutations += aci_mutations
            if aci_mutations:
                self.trace.emit(
                    "aci.applied",
                    actor="harness",
                    data={
                        "event_type": event.type,
                        "mutations": aci_mutations,
                        "revision_before": before_revision,
                        "revision_after": self.world.revision,
                    },
                )

        live_ingest = self.world_inbox.poll()
        self.stats.inbox_accepted += live_ingest.accepted
        self.stats.inbox_rejected += live_ingest.rejected
        # Operator hints: advisory guidance from a human operator, recorded at
        # evidence tier so the Agent and the end-of-run summary see it. A hint
        # is never an objective verdict and never verifies anything by itself.
        for hint in self.hint_cursor.poll():
            if not self._absorb_operator_hint(hint):
                continue
            self._count_steer("hint")
            await session.observe(
                AgentObservation(
                    type="solver.hint",
                    data={
                        "source": "operator",
                        "id": hint.id,
                        "text": hint.text,
                        "message": f"Operator hint ({hint.id}): {hint.text}",
                    },
                )
            )
        after_revision = self.world.revision
        if live_ingest.accepted or live_ingest.rejected:
            self.trace.emit(
                "world.ingested",
                data={
                    "accepted": live_ingest.accepted,
                    "rejected": live_ingest.rejected,
                    "errors": [error.model_dump() for error in live_ingest.errors[:10]],
                    "revision_before": before_revision,
                    "revision_after": after_revision,
                    "live": True,
                },
            )

        if after_revision != before_revision:
            self.trace.emit(
                "world.state.updated",
                data={
                    "revision_before": before_revision,
                    "revision_after": after_revision,
                },
            )

        if event.type in self.VERIFY_EVENTS:
            verification = self.action_verifier.verify(
                self.progress,
                run_id=self.trace.run_id,
                planned_world_revision=self.planned_world_revision,
                current_world_revision=after_revision,
                evidence_world_revision=before_revision,
                trusted_verdict=trusted_verdict,
                observations=tuple(self._observations),
            )
            if verification is None:
                self.progress.skipped_verifications += 1
            else:
                verification_key = (
                    verification.status,
                    verification.expected_observation,
                    verification.actual_observation,
                    tuple(verification.replan_reasons),
                    (self.progress.last_action or {}).get("tool_call_id"),
                    (self.progress.last_action or {}).get("status"),
                )
                if verification_key != self.stats.last_verification_key:
                    self.stats.last_verification_key = verification_key
                    self.progress.record_verification(verification)
                    if verification.status == "verified":
                        action_id = (self.progress.last_action or {}).get("tool_call_id")
                        if isinstance(action_id, str) and action_id:
                            revision_before_verification = self.world.revision
                            self.world.upsert(
                                "observation",
                                Observation(
                                    id=f"verified-action:{action_id}",
                                    type="action.verified",
                                    content={
                                        "action_id": action_id,
                                        "expected_observation": verification.expected_observation,
                                        "actual_observation": verification.actual_observation,
                                        "evidence": [
                                            ref.model_dump(mode="json")
                                            for ref in verification.evidence
                                        ],
                                    },
                                    confidence=1.0,
                                    source="harness.action_verifier",
                                    provenance=Provenance(epistemic_status="verified"),
                                ),
                                actor="harness",
                                source_event_id=event.event_id,
                            )
                            self.trace.emit(
                                "world.state.updated",
                                data={
                                    "revision_before": revision_before_verification,
                                    "revision_after": self.world.revision,
                                    "cause": "action.verified",
                                },
                            )
                    self.trace.emit(
                        "action.verified",
                        actor="harness",
                        data=verification.model_dump(mode="json"),
                    )
                    # Only a real verdict is worth an Agent turn. Pending and
                    # unavailable verdicts are recorded in the trace but carry
                    # no instruction the Agent can act on.
                    if verification.status in {"verified", "contradicted"}:
                        self._count_steer("verification")
                        await session.observe(
                            AgentObservation(
                                type="solver.verification",
                                data=verification.model_dump(mode="json"),
                            )
                        )

        # One projection per event, written after every mutation above. The
        # top-of-event and on-change writes it replaces each re-rendered the
        # whole World; the top-of-event one could only ever show the state the
        # previous event left behind, and an on-change one merely published
        # this event's mutations a few milliseconds before the end of the
        # event. It is written even when the World did not change, because the
        # budget clock has to tick on every event.
        self._write_context()
        self.progress.write(self.progress_path)
        # Both Agent-facing views (world.context.txt and progress.json) are
        # published together, once both are final for this event.
        self._sync_agent_views()
        await self._maybe_steer_submission_due(session)
        await self._maybe_steer_finalize(session)
        await self._maybe_reask_finalize(session, event_type=event.type)
        decision = self.decide(event_type=event.type)
        decision = self._hold_stop_for_budget_grace(decision)
        if decision.action is SolverAction.STOP:
            await session.observe(
                AgentObservation(
                    type="solver.stop",
                    data={"reason": decision.reason},
                )
            )
        self._emit_decision(decision, event_type=event.type, event_id=event.event_id)
        return decision

    def note_observation(self, observation: ObservationRecord) -> None:
        """Record something the Harness itself saw for the next verdict.

        Callers are Harness-owned integration points only - the benchmark
        submission verdict today, Harness-side probes later. An Agent-authored
        claim never reaches this list, which is what keeps the comparison
        baseline independent of the Agent's own text.
        """
        self._observations.append(observation)
        del self._observations[:-MAX_OBSERVATION_RECORDS]

    def _count_steer(self, bucket: str) -> None:
        """Record one delivered Agent observation.

        Counted here rather than inferred from the trace: the trace records the
        world change, but only the Agent-facing delivery is a steer, and a
        quieted change must not inflate the metric.
        """
        counts = self.stats.steer_counts
        if bucket in counts:
            counts[bucket] += 1

    def note_delivered_steer(self, bucket: str) -> None:
        """Account for a steer delivered by a Harness-owned composition point."""
        if bucket not in self.stats.steer_counts:
            raise ValueError(f"unknown steer bucket: {bucket}")
        self._count_steer(bucket)

    def _record_tool_metrics(self, event: AgentEvent) -> None:
        """Per-call tool telemetry, bounded to a top-N slow list.

        The 2026-10-16 sweep had 19 calls over 180s and a single 927s call; the
        run result has to show that without keeping a full per-call log.
        """
        data = event.data
        duration = data.get("duration_ms")
        duration = duration if isinstance(duration, int) and not isinstance(duration, bool) else 0
        duration = max(duration, 0)
        self.stats.tool_calls += 1
        self.stats.tool_time_ms += duration
        exit_code = data.get("exit_code")
        failed = bool(data.get("is_error")) or (
            isinstance(exit_code, int) and not isinstance(exit_code, bool) and exit_code != 0
        )
        if failed:
            self.stats.tool_failures += 1
        entry = {
            "tool": data.get("tool"),
            "tool_call_id": data.get("tool_call_id"),
            "duration_ms": duration,
            "is_error": bool(data.get("is_error")),
        }
        self.stats.slow_tool_calls.append(entry)
        self.stats.slow_tool_calls.sort(key=lambda item: item["duration_ms"], reverse=True)
        del self.stats.slow_tool_calls[SLOW_TOOL_CALLS:]
        if duration >= SLOW_TOOL_CALL_MS:
            self.trace.emit(
                "tool.slow",
                actor="harness",
                data={
                    "tool": data.get("tool"),
                    "tool_call_id": data.get("tool_call_id"),
                    "duration_ms": duration,
                    "threshold_ms": SLOW_TOOL_CALL_MS,
                },
            )

    def _record_context_metrics(self, event: AgentEvent) -> None:
        """Track the prompt size of the most recent model call."""
        data = event.data
        prompt = 0
        for key in ("input_tokens", "cache_read_tokens"):
            value = data.get(key)
            if isinstance(value, int) and not isinstance(value, bool) and value > 0:
                prompt += value
        if prompt:
            self.stats.context_tokens_final = prompt

    def metrics_snapshot(self) -> dict:
        """Run-level metric fields shared with ``result.json`` and the sweep summary."""
        return {
            "steer_counts": dict(self.stats.steer_counts),
            "tool_calls": self.stats.tool_calls,
            "tool_failures": self.stats.tool_failures,
            "tool_time_ms": self.stats.tool_time_ms,
            "slow_tool_calls": [dict(item) for item in self.stats.slow_tool_calls],
            "context_tokens_final": self.stats.context_tokens_final,
            "refusal_count": self.progress.refusal_count,
            "consecutive_refusals": self.progress.consecutive_refusals,
            "last_refusal_reason": self.progress.last_refusal_reason,
        }

    def _emit_decision(
        self, decision: SolverDecision, *, event_type: str, event_id: str | None
    ) -> None:
        self.trace.emit(
            "solver.decision",
            actor="harness",
            data={
                "action": decision.action.value,
                "reason": decision.reason,
                "event_type": event_type,
                "event_id": event_id,
                "world_revision": self.world.revision,
                "no_progress_count": self.progress.no_progress_count,
                "remaining_budget_fraction": self.progress.remaining_budget_fraction,
            },
        )

    @property
    def processed_event_ids(self) -> dict[str, str]:
        return dict(self._processed_event_ids)

    def restore_processed_event_ids(self, processed_event_ids: dict[str, str]) -> None:
        """Take back the dedupe identities a checkpoint saved for this run.

        A resumed session re-delivers the events its stream already carried;
        these are what stop the loop from consuming them as new work again.
        The checkpoint lists them oldest first, so the cap drops the oldest.
        """
        for event_id, fingerprint in processed_event_ids.items():
            self._processed_event_ids[event_id] = fingerprint
            if len(self._processed_event_ids) > MAX_PROCESSED_EVENT_IDS:
                self._processed_event_ids.pop(next(iter(self._processed_event_ids)))

    async def _maybe_steer_finalize(self, session: AgentSession) -> None:
        """Stop the Agent exploring at a soft limit and ask for a summary.

        The run is not cut off: the wall-clock deadline and every declared
        usage ceiling are soft, and the remaining grace window belongs to
        writing down what was found (facts) and what was being attempted
        (intents) so a timed-out or budget-exhausted run still leaves usable
        state. An externally evaluated run is asked for its best current
        candidate first: a report cannot score, and every observed failure in
        the 2026-10-16 sweep ended with zero submissions.
        """
        if self._finalize_steered or self.progress.objective_completed:
            return
        exceeded = self.progress.budget_exceeded_dimension
        if exceeded is None:
            return
        if exceeded != "wall_time" and self.progress.budget_exceeded_at is None:
            # Stamp when a usage dimension first crossed so the budget STOP can
            # be held for the grace window counted from here.
            self.progress.budget_exceeded_at = datetime.now(UTC)
        soft_usage = exceeded != "wall_time"
        data: dict = {"reason": "soft_budget_limit" if soft_usage else "soft_time_limit"}
        if soft_usage:
            data["budget"] = exceeded
        self._finalize_steered = True
        self.trace.emit("solver.finalize", actor="harness", data=data)
        self._count_steer("finalize")
        lead = "A run budget is exhausted" if soft_usage else "Time is up"
        submission_lead = (
            "First append your best current candidate flag to "
            "$HARNESS_SUBMISSION_INBOX as one JSON line - a rejected candidate is "
            "evidence, not a failure. Then write a short report to "
            if self.finalize_requests_submission
            else "write a short report to "
        )
        await session.observe(
            AgentObservation(
                type="solver.finalize",
                data={
                    **data,
                    "summary_file": "agent.summary.md",
                    "message": (
                        f"{lead}, and this finalize instruction overrides any earlier "
                        "instruction that told you to keep working. Stop launching new "
                        "probes and do not run any more commands. Based only on what you "
                        f"have already confirmed, {submission_lead}"
                        "$HARNESS_SUMMARY_FILE with exactly these four sections: "
                        "(1) confirmed facts - each with the evidence that confirms it; "
                        "(2) unconfirmed hypotheses; (3) what you tried and ruled out; "
                        "(4) unfinished intents. Then stop."
                    ),
                },
            )
        )

    async def _maybe_steer_submission_due(self, session: AgentSession) -> None:
        """Notice a scored run that reached the halfway mark without submitting.

        Without this, a run can spend its whole wall clock grinding one path and
        be judged only as "no submission", which is the failure shape observed
        for all fifteen losing TSec runs on 2026-10-16. This steer is on the
        same bounded footing as the budget steer: it fires once, states the
        remaining budget, and never carries a verdict.
        """
        if self._submission_due_steered or self.progress.objective_completed:
            return
        if self.submission_due_fraction is None:
            return
        if self.progress.submissions_attempted > 0:
            return
        fractions = self.progress.budget_fractions()
        if not fractions:
            return
        remaining = min(fractions.values())
        elapsed_fraction = 1.0 - remaining
        if elapsed_fraction < self.submission_due_fraction:
            return
        self._submission_due_steered = True
        data = {
            "elapsed_fraction": elapsed_fraction,
            "threshold": self.submission_due_fraction,
            "remaining_budget_fraction": remaining,
        }
        self.trace.emit("solver.submission_due", actor="harness", data=data)
        self._count_steer("submission")
        await session.observe(
            AgentObservation(
                type="solver.submission_due",
                data={
                    **data,
                    "message": (
                        "No candidate flag has been submitted yet and most of the budget "
                        "is gone. Consolidate the strongest lead you hold and append your "
                        "best current candidate to $HARNESS_SUBMISSION_INBOX as one JSON "
                        "line, or switch attack surface deliberately - a rejected "
                        "candidate is evidence, an unsubmitted one scores nothing."
                    ),
                },
            )
        )

    def _hold_stop_for_budget_grace(self, decision: SolverDecision) -> SolverDecision:
        """Keep the loop alive inside the post-exhaustion grace window.

        A usage dimension that crossed its ceiling steers finalize first; the
        policy's budget STOP goes through only once the grace window has
        elapsed, which is the same edge the adapters kill on. Without the
        hold, exhaustion would stop the session before the summary is written.
        """
        if (
            decision.action is SolverAction.STOP
            and decision.reason == "budget_exhausted"
            and self.progress.budget_exceeded_at is not None
            and not self.progress.budget_grace_elapsed
        ):
            return SolverDecision(SolverAction.CONTINUE, "budget_grace_window")
        return decision

    async def _maybe_reask_finalize(self, session: AgentSession, *, event_type: str) -> None:
        """Re-ask for the summary once a settled Agent has not written it.

        A steer injected into a busy turn can be missed entirely; a settled
        Agent gets a fresh ``prompt`` instead, which is what actually produces
        the report.
        """
        if (
            not self._finalize_steered
            or self._finalize_prompted
            or self.progress.objective_completed
            or event_type != "pi.agent_settled"
        ):
            return
        if self.summary_path.is_file():
            return
        self._finalize_prompted = True
        self.trace.emit(
            "solver.finalize", actor="harness", data={"reason": "summary_missing"}
        )
        self._count_steer("finalize")
        submission_lead = (
            "If you hold any candidate flag, append it to $HARNESS_SUBMISSION_INBOX "
            "first. Then write "
            if self.finalize_requests_submission
            else "Write "
        )
        await session.observe(
            AgentObservation(
                type="solver.finalize",
                data={
                    "reason": "summary_missing",
                    "summary_file": "agent.summary.md",
                    "message": (
                        "Your round ended without a summary. This instruction overrides any "
                        "earlier instruction to keep working: run no more commands. "
                        f"{submission_lead}"
                        "$HARNESS_SUMMARY_FILE now, based only on what you already confirmed: "
                        "confirmed facts with their evidence, unconfirmed hypotheses, what you "
                        "tried and ruled out, and unfinished intents. Then stop."
                    ),
                },
            )
        )

    def decide(self, *, event_type: str | None = None) -> SolverDecision:
        # ``event_type`` is retained for callers that log the triggering event;
        # it deliberately does not affect the stop law.
        del event_type
        return decide_solver_action(
            remaining_budget_fraction=self.progress.remaining_budget_fraction,
            consecutive_refusals=self.progress.consecutive_refusals,
            max_consecutive_refusals=self.progress.max_consecutive_refusals,
        )

    def _absorb_operator_hint(self, hint: HintRecord, *, late: bool = False) -> bool:
        """Record an operator hint in World and trace; False when already delivered.

        The hint is advisory guidance recorded at evidence tier: the Agent and
        the end-of-run summary see it, but it never verifies the objective on
        its own. Steering stays with the caller, because a hint that arrives
        while the session is closing is only absorbed into World state.
        """
        if hint.id in self._delivered_hint_ids:
            return False
        self._delivered_hint_ids.add(hint.id)
        self.world.upsert(
            "observation",
            Observation(
                id=f"human.hint:{hint.id}",
                type="human.hint",
                content={"text": hint.text},
                confidence=1.0,
                source="harness.hint",
                provenance=Provenance(epistemic_status="evidence"),
            ),
            actor="harness",
        )
        data: dict = {"source": "operator", "hint_id": hint.id, "text": hint.text}
        if late:
            data["late"] = True
        self.trace.emit("solver.hint", actor="harness", data=data)
        return True

    def finish_ingest(self) -> None:
        report = self.world_inbox.poll()
        self.stats.inbox_accepted += report.accepted
        self.stats.inbox_rejected += report.rejected
        self.trace.emit(
            "world.ingested",
            data={
                "accepted": report.accepted,
                "rejected": report.rejected,
                "errors": [error.model_dump() for error in report.errors[:10]],
            },
        )
        # Late hints still land in the World so the end-of-run summary can
        # include guidance the operator added while the session was closing.
        for hint in self.hint_cursor.poll():
            self._absorb_operator_hint(hint, late=True)

    def _write_context(self) -> None:
        # One snapshot for focus and render keeps the written context
        # revision-consistent instead of two reloads apart. The builders only
        # read it, so they share the cache's object: the deep copy ``snapshot``
        # hands out re-copied every record on every event.
        snapshot = self.world.readonly_snapshot
        focus = self.context_builder.build_focus(
            snapshot,
            reference=self.context_query,
            subgoal=self.progress.current_subgoal,
        )
        rendered = self.context_builder.render(
            snapshot,
            query=self.context_query,
            focus=focus,
            budget=self.progress.agent_budget_lines(),
            telemetry=self.progress.agent_telemetry_lines(),
        )
        (self.run_dir / "world.context.txt").write_text(rendered, encoding="utf-8")

    def carry_forward_brief(self, reason: str) -> str:
        """Summarise the run into the state a fresh session must inherit.

        The brief is the short version of the transcript that is about to be
        discarded: what is established, what is ruled out, what is still open
        and where the durable notes live. It is bounded so it fits any context.
        """
        snapshot = self.world.snapshot
        lines = [
            "# Carry-forward brief",
            f"reason: {reason}",
            f"world revision: {snapshot.revision}",
            f"tool calls so far: {self.progress.tool_calls}",
            "",
            "## Established facts",
        ]
        facts: list[str] = list(self.progress.confirmed_facts)
        for observation in sorted(snapshot.observations.values(), key=lambda item: item.id):
            trust = observation.provenance.epistemic_status
            if trust not in {"evidence", "verified"}:
                continue
            summary = observation.content.get("summary")
            text = str(summary) if isinstance(summary, str) and summary else observation.id
            if text not in facts:
                facts.append(text)
        lines.extend(f"- {fact}" for fact in facts[:CONTEXT_BRIEF_FACTS])
        if not facts:
            lines.append("- none recorded")

        lines.extend(["", "## Ruled out"])
        ruled_out = [
            item
            for item in sorted(snapshot.hypotheses.values(), key=lambda item: item.id)
            if item.status in {"refuted", "superseded"}
            and item.provenance.epistemic_status in {"evidence", "verified"}
        ]
        lines.extend(
            f"- [{item.status}] {item.statement}" for item in ruled_out[:CONTEXT_BRIEF_RULED_OUT]
        )
        # Agent-authored negatives are opinions, not facts: hand them to the
        # next session as re-openable leads so a thin-coverage miss does not
        # become inherited truth.
        unconfirmed = [
            item
            for item in sorted(snapshot.hypotheses.values(), key=lambda item: item.id)
            if item.status in {"refuted", "superseded"}
            and item.provenance.epistemic_status not in {"evidence", "verified"}
        ]
        if unconfirmed:
            lines.extend(
                [
                    "",
                    "## Unconfirmed negatives (re-open if coverage was thin)",
                ]
            )
            lines.extend(
                f"- [{item.status}] {item.statement}"
                for item in unconfirmed[:CONTEXT_BRIEF_RULED_OUT]
            )
        failures = sorted(snapshot.failures.values(), key=lambda item: item.id)
        lines.extend(
            f"- [failure] {item.message}" for item in failures[-CONTEXT_BRIEF_FAILURES:]
        )
        if not ruled_out and not failures:
            lines.append("- none recorded")

        lines.extend(["", "## Open intents"])
        intents: list[str] = []
        if self.progress.current_subgoal:
            intents.append(f"subgoal: {self.progress.current_subgoal}")
        intent = self.progress.action_intent or {}
        description = intent.get("description")
        if isinstance(description, str) and description:
            intents.append(f"last declared intent: {description}")
        for hypothesis in sorted(snapshot.hypotheses.values(), key=lambda item: item.id):
            if hypothesis.status in {"open", "supported"}:
                intents.append(f"[{hypothesis.status}] {hypothesis.statement}")
        lines.extend(f"- {item}" for item in intents[:CONTEXT_BRIEF_FACTS])
        if not intents:
            lines.append("- none recorded")

        lines.extend(
            [
                "",
                "## Pointers",
                f"- notes: {self.notes_dir if self.notes_dir is not None else 'notes directory'}",
                "- durable state: world.context.txt (Harness-rendered fact view)",
                "- write your final report to the summary file before you stop",
                "",
                (
                    "Continue from this state: do not re-derive what is listed above, and do "
                    "not re-walk a ruled-out path unless you have new evidence."
                ),
            ]
        )
        brief = "\n".join(lines) + "\n"
        if len(brief) > CONTEXT_BRIEF_MAX_CHARS:
            brief = brief[:CONTEXT_BRIEF_MAX_CHARS].rstrip() + "\n[brief truncated]\n"
        return brief

    def write_carry_forward_brief(self, reason: str) -> tuple[Path, str]:
        """Write the brief into the run directory and return it with its path."""
        brief = self.carry_forward_brief(reason)
        path = self.run_dir / "carry-forward.md"
        path.write_text(brief, encoding="utf-8")
        return path, brief

    def _sync_agent_views(self) -> None:
        if self.sync_agent_views is not None:
            self.sync_agent_views()
