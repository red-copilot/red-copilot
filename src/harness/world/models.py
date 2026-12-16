from __future__ import annotations
import uuid
from datetime import UTC, datetime
from typing import Any, Literal, Self
from pydantic import BaseModel, Field, create_model, field_validator, model_validator


def _id(prefix: str) -> str:
    return f"{prefix}_{uuid.uuid4().hex}"


WorldObjectKind = Literal[
    "entity",
    "relation",
    "observation",
    "artifact",
    "capability",
    "hypothesis",
    "goal",
    "action",
    "constraint",
    "failure",
]
KIND_COLLECTIONS: dict[str, str] = {
    "entity": "entities",
    "relation": "relations",
    "observation": "observations",
    "artifact": "artifacts",
    "capability": "capabilities",
    "hypothesis": "hypotheses",
    "goal": "goals",
    "action": "actions",
    "constraint": "constraints",
    "failure": "failures",
}


class Provenance(BaseModel):
    actor: str | None = None
    source: str | None = None
    event_id: str | None = None
    source_event_id: str | None = None
    epistemic_status: Literal["claim", "evidence", "verified", "unclassified"] = "unclassified"  # noqa: E701, E702


TRUST_RANK: dict[str, int] = {"unclassified": 1, "claim": 1, "evidence": 2, "verified": 3}
BOOKKEEPING_OBSERVATION_TYPES = frozenset({"tool.execution"})  # noqa: E702


def is_bookkeeping_record(record: object) -> bool:
    return getattr(record, "type", None) in BOOKKEEPING_OBSERVATION_TYPES


_RECORD_FIELDS: dict[type, frozenset[str]] = {}


def optional_field(record: object, name: str) -> Any:
    kind = type(record)
    fields = _RECORD_FIELDS.get(kind)
    _RECORD_FIELDS[kind] = fields = (
        frozenset(getattr(kind, "model_fields", ())) if fields is None else fields
    )
    return getattr(record, name, None) if name in fields else None  # noqa: E702


def agent_actor(agent_id: str) -> str:
    return f"agent:{agent_id}"


def is_agent_actor(actor: str | None) -> bool:
    return actor == "agent" or str(actor or "").startswith("agent:")


class WorldRecord(BaseModel):
    provenance: Provenance = Field(default_factory=Provenance)
    observed_at: datetime | None = None
    valid_from: datetime | None = None
    expires_at: datetime | None = None
    supersedes: list[str] = Field(default_factory=list)
    contradicts: list[str] = Field(default_factory=list)  # noqa: E701, E702

    @model_validator(mode="after")
    def validate_temporal_window(self) -> Self:
        if (
            bad := next(
                (
                    name
                    for name in ("observed_at", "valid_from", "expires_at")
                    if (value := getattr(self, name)) is not None
                    and (value.tzinfo is None or value.utcoffset() is None)
                ),
                None,
            )
        ) is not None:
            raise ValueError(f"{bad} must be timezone-aware")  # noqa: E701
        if (
            self.valid_from is not None
            and self.expires_at is not None
            and self.expires_at < self.valid_from
        ):
            raise ValueError("expires_at must be greater than or equal to valid_from")  # noqa: E701
        if (
            bad := next(
                (
                    name
                    for name in ("supersedes", "contradicts")
                    if (links := getattr(self, name))
                    and (any(not link for link in links) or len(set(links)) != len(links))
                ),
                None,
            )
        ) is not None:
            raise ValueError(f"{bad} must contain unique non-empty IDs")  # noqa: E701
        return self

    def is_valid_at(self, at: datetime | None = None) -> bool:
        if (moment := at or datetime.now(UTC)).tzinfo is None or moment.utcoffset() is None:
            raise ValueError("validity check time must be timezone-aware")  # noqa: E701
        if self.valid_from is not None and moment < self.valid_from:
            return False  # noqa: E701
        return self.expires_at is None or moment <= self.expires_at


def _f(**kwargs: Any) -> Any:
    return Field(**kwargs)


def _model(name: str, **fields: Any) -> Any:
    return create_model(name, __base__=WorldRecord, __module__=__name__, **fields)


_STR, _MIN, _DCT = (str, ...), (str, _f(min_length=1)), (dict[str, Any], _f(default_factory=dict))
Entity = _model("Entity", id=_STR, type=_MIN, attributes=_DCT)
Relation = _model("Relation", id=_STR, source=_STR, target=_STR, type=_MIN, attributes=_DCT)  # noqa: E702
Observation = _model(
    "Observation",
    id=_STR,
    type=_MIN,
    content=_DCT,
    confidence=(float | None, _f(default=None, ge=0.0, le=1.0)),
    source=(str | None, None),
)
Artifact = _model("Artifact", id=_STR, type=_MIN, uri=(str | None, None), attributes=_DCT)  # noqa: E702
Capability = _model(
    "Capability",
    id=_STR,
    type=_MIN,
    subject=(str | None, None),
    scope=(str | None, None),
    attributes=_DCT,
)
BlockedByCondition = Literal[
    "missing_credential", "missing_session", "missing_privilege", "target_scope"
]  # noqa: E702


def _validate_blocked_by(cls: Any, value: list[str]) -> list[str]:
    return (
        value
        if len(set(value)) == len(value)
        else (_ for _ in ()).throw(ValueError("blocked_by must contain unique conditions"))
    )


Hypothesis = _model(
    "Hypothesis",
    id=_STR,
    statement=(str, _f(min_length=1)),
    confidence=(float, _f(ge=0.0, le=1.0)),
    status=(Literal["open", "supported", "refuted", "superseded"], "open"),
    blocked_by=(list[BlockedByCondition], _f(default_factory=list)),
    attributes=_DCT,
    __validators__={
        "validate_blocked_by": field_validator("blocked_by")(classmethod(_validate_blocked_by))
    },
)
Goal = _model(
    "Goal",
    id=_STR,
    description=(str, _f(min_length=1)),
    status=(Literal["pending", "active", "completed", "failed", "abandoned"], "pending"),
    priority=(float, _f(default=0.5, ge=0.0, le=1.0)),
    parent_id=(str | None, None),
    attributes=_DCT,
)
ActionRecord = _model(
    "ActionRecord",
    id=_STR,
    type=_MIN,
    status=(Literal["planned", "running", "succeeded", "failed", "unknown"], "unknown"),
    target=(str | None, None),
    attributes=_DCT,
)


def _skill_id(self: Any) -> str | None:
    value = (self.attributes or {}).get("skill_id")
    return value if isinstance(value, str) and value else None  # noqa: E702


ActionRecord.skill_id = property(_skill_id)
Constraint = _model(
    "Constraint",
    id=_STR,
    type=_MIN,
    description=(str, _f(min_length=1)),
    status=(Literal["active", "satisfied", "violated", "expired"], "active"),
    scope=(str | None, None),
    attributes=_DCT,
)
Failure = _model(
    "Failure",
    id=_STR,
    type=_MIN,
    message=(str, _f(min_length=1)),
    action_id=(str | None, None),
    recoverable=(bool | None, None),
    attributes=_DCT,
)
WorldObject = (
    Entity
    | Relation
    | Observation
    | Artifact
    | Capability
    | Hypothesis
    | Goal
    | ActionRecord
    | Constraint
    | Failure
)
WorldEvent = create_model(
    "WorldEvent",
    __base__=BaseModel,
    __module__=__name__,
    schema_version=(Literal["harness/world/v1"], "harness/world/v1"),
    id=(str, Field(default_factory=lambda: _id("wevt"))),
    ts=(datetime, Field(default_factory=lambda: datetime.now(UTC))),
    kind=(WorldObjectKind, ...),
    op=(Literal["upsert", "remove"], "upsert"),
    object=(dict[str, Any], ...),
    actor=(str, "harness"),
    source_event_id=(str | None, None),
)
WorldSnapshot = create_model(
    "WorldSnapshot",
    __base__=BaseModel,
    __module__=__name__,
    schema_version=(Literal["harness/world/v1"], "harness/world/v1"),
    revision=(int, 0),
    **{
        name: (dict[str, model], Field(default_factory=dict))
        for name, model in (
            ("entities", Entity),
            ("relations", Relation),
            ("observations", Observation),
            ("artifacts", Artifact),
            ("capabilities", Capability),
            ("hypotheses", Hypothesis),
            ("goals", Goal),
            ("actions", ActionRecord),
            ("constraints", Constraint),
            ("failures", Failure),
        )
    },
)
