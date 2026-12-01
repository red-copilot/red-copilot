"""Pure, externally bounded stop decisions for the interactive solver loop.

The Harness owns environment, trust, accounting and recovery; the Agent owns
cognition. Control therefore stops only on external limits - a budget ceiling
or an explicitly configured provider-refusal ceiling - never because the
Harness inferred that the Agent was repeating itself, making no progress, or
using a tool too slowly. Refusal counting observes the provider, not the task.

The law itself has exactly one implementation: :func:`harness.core.law.stop_decision`.
This module is the solver-facing adapter that keeps the historical
``SolverDecision`` shape and reason strings.
"""
from __future__ import annotations

from dataclasses import dataclass
from enum import StrEnum

from .core.law import Bounds, SolverAction as CoreAction
from .core.law import stop_decision


class SolverAction(StrEnum):
    CONTINUE = "continue"
    STOP = "stop"


@dataclass(frozen=True)
class SolverDecision:
    action: SolverAction
    reason: str


# The core law names "continue" as ``within_bounds``; the solver loop has always
# emitted ``no_control_action_required`` in its trace and tests.
_REASON_ALIASES = {"within_bounds": "no_control_action_required"}


def decide_solver_action(
    *,
    remaining_budget_fraction: float = 1.0,
    consecutive_refusals: int = 0,
    max_consecutive_refusals: int = 0,
) -> SolverDecision:
    """Return the externally bounded stop decision.

    Invalid input fails closed in the core law (``ValueError``), exactly as this
    function used to.
    """
    decision = stop_decision(
        Bounds(
            remaining_budget_fraction=remaining_budget_fraction,
            consecutive_refusals=consecutive_refusals,
            max_consecutive_refusals=max_consecutive_refusals,
        )
    )
    action = (
        SolverAction.STOP if decision.action is CoreAction.STOP else SolverAction.CONTINUE
    )
    return SolverDecision(action, _REASON_ALIASES.get(decision.reason, decision.reason))
