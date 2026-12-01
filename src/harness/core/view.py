"""Read models: everything the loop or an operator sees is a fold of the log.

The fold never writes. Delete every projection file and the same records
produce the same view; that is the rebuild property, tested rather than
assumed.
"""

from __future__ import annotations

import json
from dataclasses import dataclass
from typing import Any, Iterable

from .effect import ActionState, Amounts, Effects
from .events import Event
from .evidence import Claim, Evidence, Observation, Verdict, VerdictStatus

MAX_CLAIMS = 24
MAX_OBSERVATIONS = 24
MAX_RECORD_CHARS = 240
DEFAULT_CONTEXT_CHARS = 8000
TRUNCATION_MARKER = "\n[context truncated]"


@dataclass(frozen=True, slots=True)
class RunView:
    run_id: str
    claims: tuple[Claim, ...]
    observations: tuple[Observation, ...]
    evidence: tuple[Evidence, ...]
    verdict: Verdict | None
    actions: tuple[ActionState, ...]
    limits: Amounts
    reserved: Amounts
    charged: Amounts
    terminal_reason: str | None
    event_count: int

    def objective_closed(self) -> bool:
        return self.verdict is not None and self.verdict.status is VerdictStatus.VERIFIED

    def open_unknown(self) -> tuple[ActionState, ...]:
        return tuple(action for action in self.actions if action.state == "unknown")

    def remaining_fraction(self) -> float:
        fractions = [
            max(getattr(self.limits, name) - getattr(self.charged, name)
                - getattr(self.reserved, name), 0.0) / getattr(self.limits, name)
            for name in ("tokens", "model_calls", "tool_calls", "cost_usd")
            if getattr(self.limits, name) > 0
        ]
        return min(fractions) if fractions else 1.0

    def context(self, *, max_chars: int = DEFAULT_CONTEXT_CHARS) -> str:
        """Stable, bounded rendering of facts. Predictions and advice never appear."""
        lines = [f"# run {self.run_id}", "## budget"]
        for name in ("tokens", "model_calls", "tool_calls", "cost_usd"):
            limit = getattr(self.limits, name)
            if limit > 0:
                lines.append(
                    f"- {name}: {getattr(self.charged, name):.0f}/{limit:.0f} charged, "
                    f"{getattr(self.reserved, name):.0f} reserved"
                )
        lines.append("## observations")
        for observation in self.observations[-MAX_OBSERVATIONS:]:
            lines.append(
                f"- [{observation.observation_id}] {observation.kind} "
                f"({observation.producer}): {_render(observation.payload)}"
            )
        if not self.observations:
            lines.append("- none recorded")
        lines.append("## claims (unverified)")
        for claim in self.claims[-MAX_CLAIMS:]:
            lines.append(f"- ({claim.producer}): {_render(claim.text)}")
        if not self.claims:
            lines.append("- none recorded")
        lines.append("## actions")
        for action in self.actions:
            suffix = f" severity={action.severity}" if action.severity else ""
            lines.append(f"- [{action.action_id}] {action.effect}: {action.state}{suffix}")
        if not self.actions:
            lines.append("- none recorded")
        if self.verdict is not None:
            lines.append("## verdict")
            lines.append(
                f"- {self.verdict.proposition}: {self.verdict.status} "
                f"({self.verdict.reason}, {self.verdict.authority})"
            )
        text = "\n".join(lines)
        if len(text) > max_chars:
            keep = max(max_chars - len(TRUNCATION_MARKER), 0)
            text = text[:keep] + TRUNCATION_MARKER
        return text


def _render(value: Any) -> str:
    if isinstance(value, str):
        text = value
    else:
        try:
            text = json.dumps(value, sort_keys=True, ensure_ascii=False)
        except (TypeError, ValueError):
            text = repr(value)
    return text if len(text) <= MAX_RECORD_CHARS else text[:MAX_RECORD_CHARS] + "..."


def build_view(
    records: Iterable[Event],
    *,
    effects: Effects,
    run_id: str | None = None,
) -> RunView:
    """Fold the log into the facts, the action states and the terminal reason."""
    claims: list[Claim] = []
    observations: list[Observation] = []
    evidence: list[Evidence] = []
    verdict: Verdict | None = None
    terminal_reason: str | None = None
    count = 0
    resolved_run = run_id or effects.run_id
    for event in records:
        count += 1
        resolved_run = event.run_id
        if event.kind == "claim.recorded":
            claims.append(Claim.from_payload(event.payload))
        elif event.kind == "observation.recorded":
            observations.append(Observation.from_payload(event.payload))
        elif event.kind == "evidence.recorded":
            evidence.append(Evidence.from_payload(event.payload))
        elif event.kind == "verdict.recorded":
            verdict = Verdict.from_payload(event.payload)
        elif event.kind == "run.terminal":
            terminal_reason = str(event.payload.get("reason", "unknown"))
    return RunView(
        run_id=resolved_run,
        claims=tuple(claims),
        observations=tuple(observations),
        evidence=tuple(evidence),
        verdict=verdict,
        actions=effects.actions(),
        limits=effects.limits,
        reserved=effects.reserved,
        charged=effects.charged,
        terminal_reason=terminal_reason,
        event_count=count,
    )
