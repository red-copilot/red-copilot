"""Pure, externally bounded stop decisions for the interactive solver loop.

The Harness owns environment, trust, accounting and recovery; the Agent owns
cognition. Control therefore stops only on external limits - a budget ceiling
or an explicitly configured provider-refusal ceiling - never because the
Harness inferred that the Agent was repeating itself, making no progress, or
using a tool too slowly. Refusal counting observes the provider, not the task.

The stop law and its solver-facing reason mapping live in
``harness/solver_policy/*.mts`` and are bundled to
``harness/solver_policy/engine.mjs``. This module keeps the historical Python
enum/record shape and fail-closed ``ValueError`` surface.
"""
from __future__ import annotations

from .ts_runtime import RpcClient

import math
from dataclasses import dataclass
from enum import StrEnum
from pathlib import Path
from typing import Any

_ENGINE = Path(__file__).resolve().with_name("solver_policy") / "engine.mjs"


_client = RpcClient(_ENGINE, label="solver policy")


def _jsonable(value: Any) -> Any:
    if isinstance(value, float):
        if math.isnan(value):
            return {"$float": "nan"}
        if math.isinf(value):
            return {"$float": "inf" if value > 0 else "-inf"}
        return value
    if isinstance(value, (list, tuple)):
        return [_jsonable(item) for item in value]
    if isinstance(value, dict):
        return {str(key): _jsonable(item) for key, item in value.items()}
    return value




class SolverAction(StrEnum):
    CONTINUE = "continue"
    STOP = "stop"


@dataclass(frozen=True)
class SolverDecision:
    action: SolverAction
    reason: str


# Kept for callers that imported the historical alias table.
_REASON_ALIASES = {"within_bounds": "no_control_action_required"}


def decide_solver_action(
    *,
    remaining_budget_fraction: float = 1.0,
    consecutive_refusals: int = 0,
    max_consecutive_refusals: int = 0,
) -> SolverDecision:
    """Return the externally bounded stop decision.

    Invalid input fails closed in the TypeScript law (``ValueError``), exactly
    as this function used to.
    """
    result = _client.call(
        "decide",
        _jsonable(
            {
                "remaining_budget_fraction": remaining_budget_fraction,
                "consecutive_refusals": consecutive_refusals,
                "max_consecutive_refusals": max_consecutive_refusals,
            }
        ),
    )
    action = SolverAction.STOP if result["action"] == "stop" else SolverAction.CONTINUE
    return SolverDecision(action, str(result["reason"]))
