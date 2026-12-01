"""Translate Pi agent events into the core event vocabulary.

The Agent stream is untrusted. Every event the core sees is still recorded as a
claim first (``CoreLoop`` does that), so this mapping never promotes Agent text:
it only decides whether an event also drives an *effect* the Harness enforces -
admission and reservation for a tool call, settlement for its result, a charge
for reported usage, a refusal count for a provider refusal.

Only the vocabulary differs between the two sides; the trust rule does not.
"""

from __future__ import annotations

from dataclasses import dataclass
from typing import Any, Mapping

from ..core import intent_digest

TOOL_EFFECT = "tool"

# Pi event types that make the Harness admit and reserve before the action.
TURN_BOUNDARY = "agent.settled"


@dataclass(frozen=True, slots=True)
class CoreEvent:
    """The subset of an Agent event the core reads."""

    type: str
    data: dict[str, Any]
    event_id: str | None = None


def tool_payload(tool_call_id: str, tool: str | None) -> dict[str, Any]:
    """The admitted payload; its digest is the action identity."""
    return {"tool": tool or "unknown", "tool_call_id": tool_call_id}


def tool_action_id(tool_call_id: str, tool: str | None) -> str:
    """The action id ``Effects.admit`` will assign to this tool call.

    ``Effects`` derives it from the intent digest, so the result event can be
    settled without the caller threading the admission result through the
    Agent event stream.
    """
    return f"act_{intent_digest(TOOL_EFFECT, tool_payload(tool_call_id, tool))[:20]}"


def _usage(data: Mapping[str, Any]) -> dict[str, Any]:
    """Map Pi usage counters onto the core's four budget dimensions."""
    tokens = data.get("total_tokens")
    if not isinstance(tokens, (int, float)) or isinstance(tokens, bool) or tokens < 0:
        tokens = 0
    cost = data.get("cost_usd")
    if not isinstance(cost, (int, float)) or isinstance(cost, bool) or cost < 0:
        cost = 0.0
    return {"tokens": float(tokens), "model_calls": 1.0, "cost_usd": float(cost)}


def translate(event: Any) -> CoreEvent | None:
    """Map one Pi/Agent event; ``None`` means "record the claim, enforce nothing".

    Unknown types pass through unchanged. ``CoreLoop`` still records them as
    claims, and only the mapped types below can touch the effect authority.
    """
    event_type = str(getattr(event, "type", ""))
    data = getattr(event, "data", None)
    if not event_type or not isinstance(data, Mapping):
        return None
    event_id = getattr(event, "event_id", None)
    payload = dict(data)

    if event_type == "tool.call":
        tool_call_id = payload.get("tool_call_id")
        if not isinstance(tool_call_id, str) or not tool_call_id:
            return None
        return CoreEvent(
            "action.intent",
            {
                "effect": TOOL_EFFECT,
                "payload": tool_payload(tool_call_id, payload.get("tool")),
                "requested": {"tool_calls": 1},
            },
            event_id,
        )

    if event_type == "tool.result":
        tool_call_id = payload.get("tool_call_id")
        if not isinstance(tool_call_id, str) or not tool_call_id:
            return None
        result: dict[str, Any] = {
            "action_id": tool_action_id(tool_call_id, payload.get("tool")),
            "actual": {"tool_calls": 1},
        }
        if payload.get("timed_out") or payload.get("unknown"):
            # No completion was observed: the side effect is unknown, not a
            # clean failure. Severity stays benign unless the adapter says so.
            result["error"] = str(payload.get("failure_class") or "no_result")
            if payload.get("severity") in {"benign", "unsafe"}:
                result["severity"] = payload["severity"]
        return CoreEvent("tool.result", result, event_id)

    if event_type == "model.usage":
        return CoreEvent("model.usage", _usage(payload), event_id)

    if event_type == "model.response" and payload.get("refusal") is True:
        return CoreEvent("provider.refusal", {"reason": payload.get("refusal_reason")}, event_id)

    if event_type in {"pi.agent_settled", "agent.settled"}:
        return CoreEvent(TURN_BOUNDARY, {}, event_id)

    return CoreEvent(event_type, payload, event_id)


def core_limits(budgets: Any) -> dict[str, float]:
    """Map a ``BudgetSpec`` onto core budget dimensions (unset stays absent)."""
    limits: dict[str, float] = {}
    mapping = (
        ("max_tokens", "tokens"),
        ("max_model_calls", "model_calls"),
        ("max_tool_calls", "tool_calls"),
        ("max_cost_usd", "cost_usd"),
    )
    for field, dimension in mapping:
        value = getattr(budgets, field, None)
        if value is not None:
            limits[dimension] = float(value)
    return limits
