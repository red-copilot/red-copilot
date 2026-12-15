"""Single-source schemas for Agent-authored typed events (the ACI contract)."""
from __future__ import annotations
from .ts_runtime import RpcClient, SerializationError
from pathlib import Path; from typing import Any, Literal  # noqa: E702
from pydantic import BaseModel, ConfigDict, Field
_ENGINE = Path(__file__).resolve().with_name("agent_events") / "engine.mjs"
_client = RpcClient(_ENGINE, label="agent events")
class _TypedEventPayload(BaseModel):
    model_config = ConfigDict(extra="ignore")
def _new_action_id() -> str:
    return str(_client.call("new_action_id"))
class ActionIntentPayload(_TypedEventPayload):
    schema_version: Literal["harness/action-intent/v1"] = "harness/action-intent/v1"; action_id: str = Field(default_factory=_new_action_id)  # noqa: E702
    subgoal_id: str | None = None; skill_id: str | None = None; tool: str | None = None; description: str = ""  # noqa: E702
    expected_observations: list[str] = Field(default_factory=list); success_conditions: list[str] = Field(default_factory=list)  # noqa: E702
    replan_conditions: list[str] = Field(default_factory=list)  # noqa: E702
class WorldObservePayload(_TypedEventPayload):
    id: str | None = None; type: str = Field(min_length=1); content: dict[str, Any] = Field(default_factory=dict)  # noqa: E702
    confidence: float | None = Field(default=None, ge=0.0, le=1.0); summary: str | None = None; source: str | None = None  # noqa: E702
class WorldHypothesisPayload(_TypedEventPayload):
    id: str | None = None; statement: str = Field(min_length=1)  # noqa: E702
    confidence: float = Field(default=0.5, ge=0.0, le=1.0); status: Literal["open", "supported", "refuted", "superseded"] = "open"  # noqa: E702
    blocked_by: list[str] = Field(default_factory=list); attributes: dict[str, Any] = Field(default_factory=dict)  # noqa: E702
class WorldCapabilityPayload(_TypedEventPayload):
    id: str | None = None; type: str = Field(min_length=1); subject: str | None = None  # noqa: E702
    scope: str | None = None; attributes: dict[str, Any] = Field(default_factory=dict)  # noqa: E702
class WorldArtifactPayload(_TypedEventPayload):
    id: str | None = None; type: str = Field(min_length=1); uri: str | None = None  # noqa: E702
    attributes: dict[str, Any] = Field(default_factory=dict)  # noqa: E702
class WorldFailurePayload(_TypedEventPayload):
    id: str | None = None; type: str = Field(min_length=1); message: str = Field(min_length=1)  # noqa: E702
    action_id: str | None = None; recoverable: bool | None = None; attributes: dict[str, Any] = Field(default_factory=dict)  # noqa: E702
TYPED_EVENT_SCHEMAS: dict[str, type[_TypedEventPayload]] = {
    "action.intent": ActionIntentPayload, "world.observe": WorldObservePayload,
    "world.hypothesis": WorldHypothesisPayload, "world.capability": WorldCapabilityPayload,
    "world.artifact": WorldArtifactPayload, "world.failure": WorldFailurePayload}
def validate_typed_event(event_type: str, data: dict[str, Any]) -> _TypedEventPayload:
    """Validate one Agent-authored payload against its schema."""
    try:
        result = _client.call("validate_typed_event", {"event_type": event_type, "data": data})
    except SerializationError:
        # Let pydantic produce its exact ValidationError for payloads the JSON
        # engine transport cannot carry (NaN, custom objects, ...).
        schema = TYPED_EVENT_SCHEMAS.get(event_type)
        if schema is None:
            raise KeyError(f"no schema registered for typed event: {event_type}")
        return schema.model_validate(data)
    if result.get("ok"):
        return TYPED_EVENT_SCHEMAS[event_type].model_validate(result["data"])
    if result.get("kind") == "unknown_event":
        raise KeyError(str(result.get("message")))
    return TYPED_EVENT_SCHEMAS[event_type].model_validate(data)
