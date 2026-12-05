from __future__ import annotations

import json
from collections import Counter
from collections.abc import Sequence
from datetime import UTC, datetime
from typing import Any

from .focus import DEFAULT_FOCUS_CLAIM_THRESHOLD, FocusBuilder, FocusItem, FocusRequest, FocusSet
from .models import (
    TRUST_RANK,
    Observation,
    WorldRecord,
    WorldSnapshot,
    is_bookkeeping_record,
)
from .retrieval import WorldRetriever

# Offline token estimate: deterministic ASCII-equivalent heuristic with no
# vocabulary or model dependency. Four characters per token is conservative
# for English/tooling text; the estimate only bounds context assembly, never
# billing (usage accounting stays on provider telemetry).
CHARS_PER_TOKEN = 4

# Per-action lines are a bounded tail, not a full log: the 2026-10-16 projection
# rendered every command with its full provenance blob and reached ~18KB of
# bookkeeping that crowded out the findings. Semantic observations are listed in
# full (bounded by ``max_observations``); Harness bookkeeping is summarised.
RECENT_ACTION_LINES = 8

# A hypothesis can record the condition that made it look dead. These are the
# Harness-observed facts that make such a condition stale: a credential, a
# session, a privilege, or a newly reachable scope. The mapping is deliberately
# small and deterministic - it is an observation trigger, never a planner.
REACTIVATION_SIGNALS: dict[str, str] = {
    "credential": "missing_credential",
    "credential.access": "missing_credential",
    "session": "missing_session",
    "session.access": "missing_session",
    "privilege": "missing_privilege",
    "privilege.escalation": "missing_privilege",
    "network.access": "target_scope",
    "target.scope": "target_scope",
}
# Readable strength labels for observations. ``verified`` is reserved for the
# verification authority; extracted scanner facts never claim it.
EVIDENCE_LABELS: dict[str, str] = {
    "network.service": "surface",
    "web.endpoint": "surface",
    "web.technology": "version-match",
    "web.vulnerability": "confirmed-vuln",
    "credential.access": "credential",
}


def estimate_tokens(text: str) -> int:
    """Deterministic offline token estimate used for context budgeting."""
    if not text:
        return 0
    return (len(text) + CHARS_PER_TOKEN - 1) // CHARS_PER_TOKEN


def _clip(text: str | None, limit: int) -> str:
    if not text:
        return ""
    return text if len(text) <= limit else text[:limit].rstrip() + " ..."


def _focus_line(item: FocusItem, *, with_reason: bool = False) -> str:
    confidence = f" conf={item.confidence:.2f}" if item.confidence is not None else ""
    reason = f" ({item.reason})" if with_reason and item.reason else ""
    return (
        f"- [{item.epistemic_status}] {item.kind}:{item.type} {item.label}"
        f"{confidence}{reason}"
    )


class WorldContextBuilder:
    """Build a compact, deterministic Agent-facing projection of world state."""

    def __init__(
        self,
        *,
        max_observations: int = 20,
        max_failures: int = 10,
        max_ruled_out: int = 10,
        max_relations: int = 20,
        max_chars: int = 16000,
        focus_max_chars: int = 2000,
        focus_claim_threshold: float = DEFAULT_FOCUS_CLAIM_THRESHOLD,
        focus_enabled: bool = True,
        token_budget: int | None = None,
        retriever: WorldRetriever | None = None,
        focus_builder: FocusBuilder | None = None,
    ) -> None:
        self.max_observations = max_observations
        self.max_failures = max_failures
        self.max_ruled_out = max_ruled_out
        self.max_relations = max_relations
        self.max_chars = max_chars
        self.focus_max_chars = focus_max_chars
        self.focus_claim_threshold = focus_claim_threshold
        self.focus_enabled = focus_enabled
        if token_budget is not None:
            if token_budget < 1:
                raise ValueError("token_budget must be a positive number of tokens")
            # A token budget tightens the character budgets instead of
            # replacing them: the focus block keeps up to a quarter of the
            # budget, the state projection gets the rest. ``None`` keeps the
            # legacy character-only budgets byte-identical.
            total_chars = token_budget * CHARS_PER_TOKEN
            self.focus_max_chars = min(self.focus_max_chars, total_chars // 4)
            self.max_chars = min(self.max_chars, total_chars - self.focus_max_chars)
        self.focus_builder = focus_builder or FocusBuilder()
        self.retriever = retriever or WorldRetriever(
            limits={
                "observations": max_observations,
                "failures": max_failures,
                "relations": max_relations,
            }
        )

    def build_focus(
        self,
        snapshot: WorldSnapshot,
        *,
        reference: str,
        subgoal: str | None = None,
    ) -> FocusSet:
        """Derive the bounded working set for one solver round."""
        return self.focus_builder.build(
            snapshot,
            FocusRequest(
                reference=reference,
                subgoal=subgoal,
                claim_threshold=self.focus_claim_threshold,
            ),
        )

    @staticmethod
    def _valid_values(collection: dict, moment: datetime) -> list[Any]:
        return [item for item in collection.values() if item.is_valid_at(moment)]

    @staticmethod
    def _state_meta(item: WorldRecord) -> dict:
        """Bounded metadata for the Agent-facing line.

        The full provenance record belongs in the trace and the audit, not in
        the projection: actor, event and source ids were the bulk of the ~18KB
        context the 2026-10-16 runs carried. The trust tier stays, because
        "claim" versus "evidence" is the part a decision depends on.
        """
        metadata = item.model_dump(
            mode="json",
            include={"observed_at", "valid_from", "expires_at", "supersedes", "contradicts"},
            exclude_none=True,
            exclude_defaults=True,
        )
        trust = item.provenance.epistemic_status
        if trust != "unclassified":
            metadata["epistemic_status"] = trust
        return metadata

    @staticmethod
    def _line(
        prefix: str,
        object_id: str,
        type_name: str,
        payload: dict,
        *,
        label: str | None = None,
    ) -> str:
        compact = json.dumps(payload, ensure_ascii=False, sort_keys=True, separators=(",", ":"))
        tag = f" [{label}]" if label else ""
        return f"- {prefix} {object_id} [{type_name}]{tag} {compact}"

    @staticmethod
    def _evidence_label(item: Observation) -> str:
        if item.provenance.epistemic_status == "verified":
            return "verified"
        return EVIDENCE_LABELS.get(item.type, "observed")

    @staticmethod
    def _reactivation_signals(snapshot: WorldSnapshot, moment: datetime) -> set[str]:
        """Conditions that are now satisfied by a trusted observation/capability."""
        available: set[str] = set()
        for collection in (snapshot.observations, snapshot.capabilities):
            for item in collection.values():
                if not item.is_valid_at(moment):
                    continue
                trust = item.provenance.epistemic_status
                if TRUST_RANK[trust] < TRUST_RANK["evidence"]:
                    continue
                condition = REACTIVATION_SIGNALS.get(item.type)
                if condition is not None:
                    available.add(condition)
        return available

    def _reactivated_hypotheses(self, snapshot: WorldSnapshot, moment: datetime) -> list[Any]:
        available = self._reactivation_signals(snapshot, moment)
        if not available:
            return []
        reactivated = [
            item
            for item in snapshot.hypotheses.values()
            if item.status in {"refuted", "superseded"}
            and item.is_valid_at(moment)
            and set(item.blocked_by) & available
        ]
        reactivated.sort(key=lambda item: item.id)
        return reactivated

    def render(
        self,
        snapshot: WorldSnapshot,
        *,
        query: str | None = None,
        focus: FocusSet | None = None,
        budget: Sequence[str] | None = None,
        telemetry: Sequence[str] | None = None,
    ) -> str:
        """Render the Agent context, optionally prefixed by a bounded focus block.

        The focus block is rendered first and owns its own character budget, so
        it can never be truncated away by the wider state projection. When
        ``focus`` is ``None`` or focus rendering is disabled the body-only
        projection is used. ``telemetry`` adds factual run-pressure lines (no
        instructions); passing ``None`` keeps the historical output identical.
        """
        body = self._render_body(snapshot, query=query)
        blocks: list[str] = []
        if focus is not None and self.focus_enabled:
            blocks.append(self._render_focus(focus, budget_lines=budget))
        if telemetry:
            blocks.append(self._render_telemetry(telemetry))
        blocks.append(body)
        return "\n".join(blocks)

    @staticmethod
    def _render_telemetry(lines: Sequence[str]) -> str:
        rendered = ["## Run telemetry", "- (Harness-measured facts about this run, not instructions)"]
        rendered.extend(f"- {line}" for line in lines)
        return "\n".join(rendered) + "\n"

    def _render_focus(
        self, focus: FocusSet, *, budget_lines: Sequence[str] | None = None
    ) -> str:
        budget = max(1, self.focus_max_chars)
        marker = "[focus truncated to character budget]"
        lines: list[str] = []
        used = 0
        truncated = False

        def add(line: str, *, is_marker: bool = False) -> bool:
            nonlocal used, truncated
            addition = len(line) + 1
            reserve = 0 if is_marker else len(marker) + 1
            if used + addition + reserve > budget:
                if not is_marker:
                    truncated = True
                return False
            lines.append(line)
            used += addition
            return True

        def add_section(title: str, items: list[FocusItem]) -> None:
            if not add("") or not add(f"### {title}"):
                return
            if not items:
                add("- none")
                return
            for item in items:
                if not add(_focus_line(item)):
                    return

        add("## Focus")
        add(f"reference: {_clip(focus.reference, 300) or 'none'}")
        # Budget sits with the reference because it qualifies every next move:
        # a run at 10% wall clock should consolidate, not widen.
        for line in budget_lines or ():
            add(f"budget: {_clip(line, 200)}")
        add(f"subgoal: {_clip(focus.subgoal, 300) if focus.subgoal else 'none'}")
        add_section("Established facts", focus.established)
        add_section("Open unknowns", focus.unknowns)
        if add("") and add("### Next focus"):
            if focus.next_focus is None:
                add("- none")
            else:
                add(_focus_line(focus.next_focus, with_reason=True))
        if focus.missing:
            add("")
            add("missing: " + ", ".join(focus.missing))
        if truncated:
            add(marker, is_marker=True)
        return "\n".join(lines) + "\n"

    def _render_body(self, snapshot: WorldSnapshot, *, query: str | None = None) -> str:
        # One validity moment for the whole projection: a record that expires
        # mid-render is in or out everywhere, not depending on its position.
        moment = datetime.now(UTC)
        selected = self.retriever.retrieve(snapshot, query=query)
        reactivated = self._reactivated_hypotheses(snapshot, moment)
        reactivated_ids = {item.id for item in reactivated}
        lines = [
            "# Red Harness World Context",
            f"revision: {snapshot.revision}",
            "",
        ]
        # Re-opened paths stay at the top: they are the one piece of state that
        # changed meaning since the Agent last looked, and the Agent still owns
        # the decision to re-test them.
        if reactivated:
            lines.extend(
                [
                    "## Re-opened hypotheses",
                    (
                        "- (blocked earlier; a matching capability or observation is now"
                        " present - re-test only if it still applies)"
                    ),
                ]
            )
            for hypothesis in reactivated[: self.max_ruled_out]:
                lines.append(
                    self._line(
                        "re-opened",
                        hypothesis.id,
                        "hypothesis",
                        {
                            "statement": hypothesis.statement,
                            "blocked_by": hypothesis.blocked_by,
                            "confidence": hypothesis.confidence,
                            **hypothesis.attributes,
                            **self._state_meta(hypothesis),
                        },
                    )
                )
            omitted = len(reactivated) - self.max_ruled_out
            if omitted > 0:
                lines.append(f"- ({omitted} more re-opened hypotheses omitted)")
            lines.append("")
        lines.append("## Goals")

        goals = sorted(
            selected["goals"],
            key=lambda item: (-item.priority, item.id),
        )
        if goals:
            for goal in goals:
                lines.append(
                    self._line(
                        goal.status,
                        goal.id,
                        "goal",
                        {
                            "description": goal.description,
                            "priority": goal.priority,
                            "parent_id": goal.parent_id,
                            **goal.attributes,
                            **self._state_meta(goal),
                        },
                    )
                )
        else:
            lines.append("- none")

        lines.extend(["", "## Entities"])
        entities = sorted(selected["entities"], key=lambda item: item.id)
        if entities:
            for entity in entities:
                lines.append(
                    self._line(
                        "entity",
                        entity.id,
                        entity.type,
                        {**entity.attributes, **self._state_meta(entity)},
                    )
                )
        else:
            lines.append("- none")

        lines.extend(["", "## Capabilities"])
        capabilities = sorted(selected["capabilities"], key=lambda item: item.id)
        if capabilities:
            for capability in capabilities:
                lines.append(
                    self._line(
                        "capability",
                        capability.id,
                        capability.type,
                        {
                            "subject": capability.subject,
                            "scope": capability.scope,
                            **capability.attributes,
                            **self._state_meta(capability),
                        },
                    )
                )
        else:
            lines.append("- none")

        lines.extend(["", "## Open hypotheses"])
        hypotheses = sorted(selected["hypotheses"], key=lambda item: (-item.confidence, item.id))
        hypotheses = [item for item in hypotheses if item.status in {"open", "supported"}]
        if hypotheses:
            for hypothesis in hypotheses:
                lines.append(
                    self._line(
                        hypothesis.status,
                        hypothesis.id,
                        "hypothesis",
                        {
                            "statement": hypothesis.statement,
                            "confidence": hypothesis.confidence,
                            **hypothesis.attributes,
                            **self._state_meta(hypothesis),
                        },
                    )
                )
        else:
            lines.append("- none")

        # Ruled-out paths are rendered straight from the snapshot instead of the
        # retrieval ranking: a dead end matters precisely because it is not
        # relevant to the current query, so relevance ranking would hide it.
        #
        # Only evidence-backed negatives belong under "Ruled out". A hypothesis
        # the Agent itself declared dead is an opinion, and printing it beside
        # verified facts turns one thin-coverage miss into inherited truth -
        # the failure mode both postmortems describe ("my wordlist missed it"
        # becoming "this path is dead"). Those go in a separate, explicitly
        # re-openable section.
        ruled_out = [
            item
            for item in snapshot.hypotheses.values()
            if item.status in {"refuted", "superseded"}
            and item.is_valid_at(moment)
            and item.id not in reactivated_ids
        ]
        unconfirmed_negatives = [
            item
            for item in ruled_out
            if item.provenance.epistemic_status not in {"evidence", "verified"}
        ]
        ruled_out = [item for item in ruled_out if item not in unconfirmed_negatives]
        if ruled_out:
            ruled_out.sort(key=lambda item: item.id)
            ruled_out.sort(
                key=lambda item: (
                    item.observed_at or datetime.min.replace(tzinfo=UTC)
                ),
                reverse=True,
            )
            lines.extend(["", "## Ruled out"])
            for hypothesis in ruled_out[: self.max_ruled_out]:
                lines.append(
                    self._line(
                        hypothesis.status,
                        hypothesis.id,
                        "hypothesis",
                        {
                            "statement": hypothesis.statement,
                            "confidence": hypothesis.confidence,
                            **hypothesis.attributes,
                            **self._state_meta(hypothesis),
                        },
                    )
                )
            omitted = len(ruled_out) - self.max_ruled_out
            if omitted > 0:
                lines.append(f"- ({omitted} more ruled-out hypotheses omitted)")

        if unconfirmed_negatives:
            lines.extend(
                [
                    "",
                    "## Unconfirmed negatives",
                    (
                        "- (your own earlier conclusions, not verified facts - a miss"
                        " is not proof; re-open any of these when coverage was thin)"
                    ),
                ]
            )
            for hypothesis in unconfirmed_negatives[: self.max_ruled_out]:
                lines.append(
                    self._line(
                        hypothesis.status,
                        hypothesis.id,
                        "hypothesis",
                        {
                            "statement": hypothesis.statement,
                            **self._state_meta(hypothesis),
                        },
                    )
                )

        lines.extend(["", "## Artifacts"])
        artifacts = sorted(selected["artifacts"], key=lambda item: item.id)
        if artifacts:
            for artifact in artifacts:
                lines.append(
                    self._line(
                        "artifact",
                        artifact.id,
                        artifact.type,
                        {"uri": artifact.uri, **artifact.attributes, **self._state_meta(artifact)},
                    )
                )
        else:
            lines.append("- none")

        # Observations come from the snapshot rather than the retrieval slice:
        # bookkeeping (one ``tool.execution`` per command) is the bulk of the
        # record and would otherwise fill the limit and hide the findings.
        all_observations = self._valid_values(snapshot.observations, moment)
        semantic = [item for item in all_observations if not is_bookkeeping_record(item)]
        bookkeeping = [item for item in all_observations if is_bookkeeping_record(item)]
        lines.extend(["", "## Observations"])
        semantic.sort(key=lambda item: item.id)
        semantic = semantic[-self.max_observations :]
        if semantic:
            for observation in semantic:
                lines.append(
                    self._line(
                        "observation",
                        observation.id,
                        observation.type,
                        {
                            "confidence": observation.confidence,
                            "source": observation.source,
                            **observation.content,
                            **self._state_meta(observation),
                        },
                        label=self._evidence_label(observation),
                    )
                )
        else:
            lines.append("- none")
        if bookkeeping:
            failed = sum(
                1
                for item in bookkeeping
                if str((item.content or {}).get("status")) == "failed"
            )
            lines.append(
                f"- ({len(bookkeeping)} tool executions omitted; {failed} failed. "
                "See Actions for the call tally.)"
            )

        lines.extend(["", "## Actions"])
        # The tally is sourced from the snapshot, not the retrieval slice, so it
        # counts what actually happened; only the tail is bounded.
        actions = sorted(
            self._valid_values(snapshot.actions, moment), key=lambda item: item.id
        )
        if actions:
            tally = Counter(action.status for action in actions)
            lines.append(
                "- {total} recorded: {tally}".format(
                    total=len(actions),
                    tally=", ".join(
                        f"{count} {status}" for status, count in sorted(tally.items())
                    ),
                )
            )
            for action in actions[-RECENT_ACTION_LINES:]:
                payload = {"target": action.target}
                duration = (action.attributes or {}).get("duration_ms")
                if duration is not None:
                    payload["duration_ms"] = duration
                lines.append(
                    self._line(
                        action.status,
                        action.id,
                        action.type,
                        {k: v for k, v in payload.items() if v is not None}
                        | self._state_meta(action),
                    )
                )
            omitted = len(actions) - RECENT_ACTION_LINES
            if omitted > 0:
                lines.append(f"- ({omitted} earlier calls omitted; the tally above counts them)")
        else:
            lines.append("- none")

        lines.extend(["", "## Constraints"])
        constraints = sorted(selected["constraints"], key=lambda item: item.id)
        if constraints:
            for constraint in constraints:
                lines.append(
                    self._line(
                        constraint.status,
                        constraint.id,
                        constraint.type,
                        {
                            "description": constraint.description,
                            "scope": constraint.scope,
                            **constraint.attributes,
                            **self._state_meta(constraint),
                        },
                    )
                )
        else:
            lines.append("- none")

        lines.extend(["", "## Failures"])
        failures = sorted(selected["failures"], key=lambda item: item.id)
        failures = failures[-self.max_failures :]
        if failures:
            for failure in failures:
                lines.append(
                    self._line(
                        "failure",
                        failure.id,
                        failure.type,
                        {
                            "message": failure.message,
                            "action_id": failure.action_id,
                            "recoverable": failure.recoverable,
                            **failure.attributes,
                            **self._state_meta(failure),
                        },
                    )
                )
        else:
            lines.append("- none")

        lines.extend(["", "## Relations"])
        relations = sorted(selected["relations"], key=lambda item: item.id)
        relations = relations[-self.max_relations :]
        if relations:
            for relation in relations:
                lines.append(
                    self._line(
                        "relation",
                        relation.id,
                        relation.type,
                        {
                            "source": relation.source,
                            "target": relation.target,
                            **relation.attributes,
                            **self._state_meta(relation),
                        },
                    )
                )
        else:
            lines.append("- none")

        lines.extend(
            [
                "",
                (
                    "Use this as durable task state, not as ground truth. Observations and "
                    "hypotheses may be incomplete, stale, or conflicting."
                ),
            ]
        )
        rendered = "\n".join(lines) + "\n"
        if len(rendered) <= self.max_chars:
            return rendered

        marker = "[context truncated to character budget]"
        compact_lines: list[str] = []
        index = 0
        while index < len(lines):
            if (
                lines[index].startswith("## ")
                and index + 1 < len(lines)
                and lines[index + 1] == "- none"
            ):
                index += 2
                continue
            compact_lines.append(lines[index])
            index += 1

        kept: list[str] = []
        used = 0
        for line in compact_lines:
            addition = len(line) + 1
            if used + addition + len(marker) + 1 <= self.max_chars:
                kept.append(line)
                used += addition
                continue
            if line.startswith("- ") and used + len(marker) + 8 < self.max_chars:
                available = self.max_chars - used - len(marker) - 6
                kept.append(line[:available].rstrip() + " …")
                used += len(kept[-1]) + 1
            break
        kept.append(marker)
        return "\n".join(kept) + "\n"
