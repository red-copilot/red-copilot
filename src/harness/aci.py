"""Typed ACI event translation backed by the TypeScript ACI engine."""

from __future__ import annotations
from pathlib import Path
from .agent_events import ActionIntentPayload, validate_typed_event  # noqa: E702
from .progress import ProgressLedger
from .session import AgentEvent
from .ts_runtime import RpcClient  # noqa: E702
from .world import (
    ActionRecord,
    Artifact,
    Capability,
    Failure,
    Hypothesis,
    Observation,
    WorldRepository,
)

ActionIntent = ActionIntentPayload
_ENGINE = Path(__file__).resolve().with_name("aci") / "engine.mjs"
_client = RpcClient(_ENGINE, label="ACI")
_MODELS = {
    "observation": Observation,
    "hypothesis": Hypothesis,
    "capability": Capability,
    "artifact": Artifact,
    "failure": Failure,
    "action": ActionRecord,
}
_WORLD_EVENTS = {
    "world.observe",
    "world.hypothesis",
    "world.capability",
    "world.artifact",
    "world.failure",
}


class TypedACI:
    def apply(
        self, event: AgentEvent, *, world: WorldRepository, progress: ProgressLedger, actor: str
    ) -> int:
        if event.type == "action.intent":
            progress.record_intent(ActionIntentPayload.model_validate(event.data))
            return 0  # noqa: E701, E702
        payload = (
            validate_typed_event(event.type, event.data).model_dump(mode="json")
            if event.type in _WORLD_EVENTS
            else None
        )
        result = _client.call(
            "plan",
            {
                "event": {"type": event.type, "data": event.data, "event_id": event.event_id},
                "payload": payload,
                "actor": actor,
                "action_intent": progress.action_intent,
            },
        )
        if not result["ok"]:
            validate_typed_event(event.type, event.data)
            raise ValueError(str(result.get("message", "invalid ACI event")))  # noqa: E701, E702
        update = result.get("progress") or {}
        if update.get("actual_observation") is not None:
            progress.actual_observation = update["actual_observation"]  # noqa: E701
        mutations = result["mutations"]
        for mutation in mutations:
            world.upsert(
                mutation["kind"],
                _MODELS[mutation["kind"]].model_validate(mutation["object"]),
                actor=mutation["actor"],
                source_event_id=event.event_id,
            )  # noqa: E701
        return len(mutations)
