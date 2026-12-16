"""Usage accounting and soft ceiling decisions backed by the budget TypeScript engine."""

from __future__ import annotations
import time
from collections.abc import Mapping
from dataclasses import asdict, dataclass
from pathlib import Path
from typing import Any  # noqa: E702
from .models import BudgetSpec
from .trace import TraceRecorder
from .ts_runtime import RpcClient, SerializationError  # noqa: E702

FINALIZE_GRACE_SECONDS = 180
USAGE_DIMENSION_SOURCES: dict[str, tuple[str, str]] = {
    "max_tokens": ("total_tokens", "tokens"),
    "max_model_calls": ("model_calls", "model_calls"),
    "max_tool_calls": ("tool_calls", "tool_calls"),
    "max_cost_usd": ("cost_usd", "cost_usd"),
}
USAGE_DIMENSIONS = tuple(USAGE_DIMENSION_SOURCES)
_ENGINE = Path(__file__).resolve().with_name("budget") / "engine.mjs"
_client = RpcClient(_ENGINE, label="budget")  # noqa: E702


def _spec_fields(spec: BudgetSpec) -> dict[str, Any]:
    return {"wall_time": spec.wall_time, **{n: getattr(spec, n, None) for n in USAGE_DIMENSIONS}}


def enforced_budget_limits(spec: BudgetSpec) -> dict[str, float]:
    return {
        str(key): float(value)
        for key, value in _client.call(
            "enforced_budget_limits", {"spec": _spec_fields(spec)}
        ).items()
    }


def usage_value(metrics: UsageMetrics, dimension: str) -> float:
    return float(
        _client.call("usage_value", {"metrics": metrics.as_dict(), "dimension": dimension})
    )


def usage_budget_exceeded(metrics: UsageMetrics, spec: BudgetSpec) -> str | None:
    return _client.call(
        "usage_budget_exceeded", {"metrics": metrics.as_dict(), "spec": _spec_fields(spec)}
    )


def exceeded_usage_dimension(usage: Mapping[str, float], limits: Mapping[str, float]) -> str | None:
    return _client.call("exceeded_usage_dimension", {"usage": dict(usage), "limits": dict(limits)})


@dataclass
class UsageMetrics:
    input_tokens: int = 0
    output_tokens: int = 0
    total_tokens: int = 0  # noqa: E702
    model_calls: int = 0
    tool_calls: int = 0
    cost_usd: float = 0.0  # noqa: E702

    def as_dict(self) -> dict[str, int | float]:
        return asdict(self)


def charge_usage_event(metrics: UsageMetrics, event_type: str, data: Mapping[str, Any]) -> bool:
    try:
        result = _client.call(
            "charge_usage_event",
            {"metrics": metrics.as_dict(), "event_type": event_type, "data": dict(data)},
        )  # noqa: E701
    except SerializationError:
        return False  # noqa: E701
    if not result["accepted"]:
        return False  # noqa: E701
    charged = result["metrics"]
    for field in ("input_tokens", "output_tokens", "total_tokens", "model_calls", "tool_calls"):
        setattr(metrics, field, int(charged[field]))  # noqa: E701
    metrics.cost_usd = float(charged["cost_usd"])
    return True  # noqa: E702


class UsageCeiling:
    def __init__(self) -> None:
        self.dimension: str | None = None
        self.deadline: float | None = None  # noqa: E702

    def observe(self, metrics: UsageMetrics, spec: BudgetSpec, trace: TraceRecorder) -> None:
        if self.deadline is not None:
            return  # noqa: E701
        try:
            result = _client.call(
                "ceiling_observe",
                {
                    "metrics": metrics.as_dict(),
                    "spec": _spec_fields(spec),
                    "grace_seconds": FINALIZE_GRACE_SECONDS,
                },
            )  # noqa: E701
        except SerializationError:
            return  # noqa: E701
        if result["dimension"] is None:
            return  # noqa: E701
        self.dimension = str(result["dimension"])
        self.deadline = time.monotonic() + FINALIZE_GRACE_SECONDS
        trace.emit("budget.exceeded", data=dict(result["trace"]))  # noqa: E702

    def remaining(self) -> float | None:
        return None if self.deadline is None else self.deadline - time.monotonic()

    def elapsed(self) -> bool:
        remaining = self.remaining()
        return remaining is not None and remaining <= 0  # noqa: E702
