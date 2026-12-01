"""The whole stop law: a pure function over externally observable bounds.

Cognition is not an input. The Harness stops on a budget ceiling, a wall-clock
deadline, an operator cancel, an authorized objective verdict, an unsafe
unknown effect or an explicit provider-refusal ceiling - nothing else.
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from enum import StrEnum


class SolverAction(StrEnum):
    CONTINUE = "continue"
    STOP = "stop"


@dataclass(frozen=True, slots=True)
class Bounds:
    remaining_budget_fraction: float = 1.0
    deadline_exceeded: bool = False
    cancelled: bool = False
    objective_closed: bool = False
    unsafe_unknown: bool = False
    consecutive_refusals: int = 0
    max_consecutive_refusals: int = 0


@dataclass(frozen=True, slots=True)
class Decision:
    action: SolverAction
    reason: str


CONTINUE = Decision(SolverAction.CONTINUE, "within_bounds")


def _non_negative_int(value: int, field: str) -> int:
    if not isinstance(value, int) or isinstance(value, bool) or value < 0:
        raise ValueError(f"{field} must be a non-negative integer")
    return value


def stop_decision(bounds: Bounds) -> Decision:
    """Total and deterministic; invalid input fails closed."""
    if not math.isfinite(bounds.remaining_budget_fraction):
        raise ValueError("remaining budget fraction must be finite")
    _non_negative_int(bounds.consecutive_refusals, "consecutive_refusals")
    _non_negative_int(bounds.max_consecutive_refusals, "max_consecutive_refusals")
    if bounds.cancelled:
        return Decision(SolverAction.STOP, "cancelled")
    if bounds.objective_closed:
        return Decision(SolverAction.STOP, "objective_closed")
    if bounds.unsafe_unknown:
        return Decision(SolverAction.STOP, "unsafe_unknown")
    if bounds.deadline_exceeded:
        return Decision(SolverAction.STOP, "deadline_exceeded")
    if bounds.remaining_budget_fraction <= 0:
        return Decision(SolverAction.STOP, "budget_exhausted")
    if (
        bounds.max_consecutive_refusals > 0
        and bounds.consecutive_refusals >= bounds.max_consecutive_refusals
    ):
        return Decision(SolverAction.STOP, "provider_refusal")
    return CONTINUE
