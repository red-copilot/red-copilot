from __future__ import annotations
from typing import Any, Iterable
from pydantic import BaseModel, ConfigDict, Field, create_model
from .ts_runtime import RpcClient
from .world.models import (
    KIND_COLLECTIONS,
    ActionRecord,
    Artifact,
    Capability,
    Constraint,
    Entity,
    Failure,
    Goal,
    Hypothesis,
    Observation,
    Relation,
    WorldEvent,
    WorldSnapshot,
)

DEFAULT_FOCUS_CLAIM_THRESHOLD = 0.7
DEFAULT_MAX_ESTABLISHED = 8
DEFAULT_MAX_UNKNOWNS = 5
CHARS_PER_TOKEN = 4
_KIND_MODELS = {
    "entity": Entity,
    "relation": Relation,
    "observation": Observation,
    "artifact": Artifact,
    "capability": Capability,
    "hypothesis": Hypothesis,
    "goal": Goal,
    "action": ActionRecord,
    "constraint": Constraint,
    "failure": Failure,
}  # noqa: E702
_KIND_WEIGHTS: dict[str, float] = {
    "goals": 5.0,
    "constraints": 4.0,
    "capabilities": 3.5,
    "hypotheses": 3.0,
    "failures": 2.5,
    "observations": 2.0,
    "entities": 2.0,
    "actions": 1.5,
    "artifacts": 1.5,
    "relations": 1.0,
}
_DEFAULT_LIMITS: dict[str, int] = {
    "goals": 8,
    "constraints": 12,
    "capabilities": 16,
    "hypotheses": 12,
    "failures": 10,
    "observations": 24,
    "entities": 20,
    "actions": 16,
    "artifacts": 16,
    "relations": 20,
}
_CONFIG_KEYS = (
    "max_observations",
    "max_failures",
    "max_ruled_out",
    "max_relations",
    "max_chars",
    "focus_max_chars",
    "focus_claim_threshold",
    "focus_enabled",
)
_ENGINE = __file__.rsplit("/", 1)[0] + "/world/engine.mjs"  # noqa: E702


def _world_conflict(message: str) -> Exception:
    from .world.repository import WorldConflictError

    return WorldConflictError(message)  # noqa: E702


_client = RpcClient(
    _ENGINE,
    label="World core",
    errors={
        "ValueError": ValueError,
        "ValidationError": ValueError,
        "WorldConflictError": _world_conflict,
    },
)
_call = _client.call  # noqa: E702


def estimate_tokens(text: str) -> int:
    return 0 if not text else int(_call("estimate_tokens", {"text": text}))


def _frozen(name: str, **fields: Any) -> Any:
    return create_model(
        name, __base__=BaseModel, __config__=ConfigDict(frozen=True), __module__=__name__, **fields
    )


FocusRequest = _frozen(
    "FocusRequest",
    reference=(str, ""),
    subgoal=(str | None, None),
    claim_threshold=(float, Field(default=DEFAULT_FOCUS_CLAIM_THRESHOLD, ge=0.0, le=1.0)),
    max_established=(int, Field(default=DEFAULT_MAX_ESTABLISHED, ge=1)),
    max_unknowns=(int, Field(default=DEFAULT_MAX_UNKNOWNS, ge=1)),
)
FocusItem = _frozen(
    "FocusItem",
    id=(str, ...),
    kind=(str, ...),
    type=(str, ...),
    label=(str, ...),
    epistemic_status=(str, "unclassified"),
    scope=(str | None, None),
    confidence=(float | None, None),
    score=(float, 0.0),
    reason=(str, ""),
)
FocusSet = _frozen(
    "FocusSet",
    reference=(str, ""),
    subgoal=(str | None, None),
    established=(list[FocusItem], Field(default_factory=list)),
    unknowns=(list[FocusItem], Field(default_factory=list)),
    next_focus=(FocusItem | None, None),
    missing=(list[str], Field(default_factory=list)),
)


class WorldReducer:
    def apply(self, snapshot: WorldSnapshot, event: WorldEvent) -> WorldSnapshot:
        result = _call("reduce", {"event": event.model_dump(mode="json")})
        kind, op, payload = str(result["kind"]), str(result["op"]), dict(result["object"])
        object_id = payload.get("id")  # noqa: E702
        if not isinstance(object_id, str) or not object_id:
            raise ValueError("world events require object.id")  # noqa: E701
        collection = getattr(snapshot, KIND_COLLECTIONS[kind])
        collection.pop(object_id, None) if op == "remove" else collection.__setitem__(
            object_id, _KIND_MODELS[kind].model_validate(payload)
        )
        snapshot.revision += 1
        return snapshot  # noqa: E702

    def replay(self, events: Iterable[WorldEvent]) -> WorldSnapshot:
        snapshot = WorldSnapshot()
        [self.apply(snapshot, event) for event in events]
        return snapshot  # noqa: E702


class WorldRetriever:
    KIND_WEIGHTS = _KIND_WEIGHTS
    DEFAULT_LIMITS = _DEFAULT_LIMITS  # noqa: E702

    def __init__(self, *, limits: dict[str, int] | None = None) -> None:
        self.limits = {**self.DEFAULT_LIMITS, **(limits or {})}

    def retrieve(
        self, snapshot: WorldSnapshot, *, query: str | None = None
    ) -> dict[str, list[Any]]:
        ids = _call(
            "retrieve",
            {"snapshot": snapshot.model_dump(mode="json"), "query": query, "limits": self.limits},
        )
        return {
            kind: [getattr(snapshot, kind)[i] for i in kind_ids if i in getattr(snapshot, kind)]
            for kind, kind_ids in ids.items()
        }  # noqa: E702


class FocusBuilder:
    def build(self, snapshot: WorldSnapshot, request: FocusRequest) -> FocusSet:
        data = _call(
            "focus",
            {
                "snapshot": snapshot.model_dump(mode="json"),
                "request": request.model_dump(mode="json"),
            },
        )
        return FocusSet.model_validate(
            {
                "reference": request.reference,
                "subgoal": request.subgoal,
                **data,
                "missing": list(data.get("missing", [])),
            }
        )  # noqa: E702


class WorldContextBuilder:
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
        config = _call(
            "context.configure",
            {
                "config": {
                    "max_observations": max_observations,
                    "max_failures": max_failures,
                    "max_ruled_out": max_ruled_out,
                    "max_relations": max_relations,
                    "max_chars": max_chars,
                    "focus_max_chars": focus_max_chars,
                    "focus_claim_threshold": focus_claim_threshold,
                    "focus_enabled": focus_enabled,
                    "token_budget": token_budget,
                    "retriever_limits": _DEFAULT_LIMITS,
                }
            },
        )
        [setattr(self, key, config[key]) for key in _CONFIG_KEYS]
        self.focus_builder = focus_builder or FocusBuilder()
        self.retriever = retriever or WorldRetriever(
            limits={
                "observations": max_observations,
                "failures": max_failures,
                "relations": max_relations,
            }
        )  # noqa: E702

    def build_focus(
        self, snapshot: WorldSnapshot, *, reference: str, subgoal: str | None = None
    ) -> FocusSet:
        return self.focus_builder.build(
            snapshot,
            FocusRequest(
                reference=reference, subgoal=subgoal, claim_threshold=self.focus_claim_threshold
            ),
        )

    def render(
        self,
        snapshot: WorldSnapshot,
        *,
        query: str | None = None,
        focus: FocusSet | None = None,
        budget: Iterable[str] | None = None,
        telemetry: Iterable[str] | None = None,
    ) -> str:
        config = {key: getattr(self, key) for key in _CONFIG_KEYS}
        config["retriever_limits"] = self.retriever.limits
        options: dict[str, Any] = {
            "focus": None if focus is None else focus.model_dump(mode="json"),
            "budget": None if budget is None else list(budget),
            "telemetry": None if telemetry is None else list(telemetry),
        }
        return str(
            _call(
                "render",
                {
                    "snapshot": snapshot.model_dump(mode="json"),
                    "config": config,
                    "options": options,
                },
            )
        )  # noqa: E702
