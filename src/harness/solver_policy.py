"""Pure, externally bounded stop decisions for the interactive solver loop.

The Harness owns environment, trust, accounting and recovery; the Agent owns
cognition. Control therefore stops only on external limits - a budget ceiling
or an explicitly configured provider-refusal ceiling - never because the
Harness inferred that the Agent was repeating itself, making no progress, or
using a tool too slowly. Refusal counting observes the provider, not the task.
"""
from __future__ import annotations

import math
from dataclasses import dataclass
from enum import StrEnum


class SolverAction(StrEnum):
    CONTINUE = "continue"
    STOP = "stop"


@dataclass(frozen=True)
class SolverDecision:
    action: SolverAction
    reason: str


def decide_solver_action(
    *,
    remaining_budget_fraction: float = 1.0,
    consecutive_refusals: int = 0,
    max_consecutive_refusals: int = 0,
) -> SolverDecision:
    """Return the externally bounded stop decision."""
    if not math.isfinite(remaining_budget_fraction):
        raise ValueError("remaining budget fraction must be finite")
    if (
        not isinstance(consecutive_refusals, int)
        or isinstance(consecutive_refusals, bool)
        or consecutive_refusals < 0
    ):
        raise ValueError("consecutive_refusals must be a non-negative integer")
    if (
        not isinstance(max_consecutive_refusals, int)
        or isinstance(max_consecutive_refusals, bool)
        or max_consecutive_refusals < 0
    ):
        raise ValueError("max_consecutive_refusals must be a non-negative integer")
    if remaining_budget_fraction <= 0:
        return SolverDecision(SolverAction.STOP, "budget_exhausted")
    if max_consecutive_refusals and consecutive_refusals >= max_consecutive_refusals:
        return SolverDecision(SolverAction.STOP, "provider_refusal")
    return SolverDecision(SolverAction.CONTINUE, "no_control_action_required")
