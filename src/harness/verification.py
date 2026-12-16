"""Verification contract models and verifier authority backed by TypeScript."""

from __future__ import annotations
from dataclasses import dataclass, field
from datetime import UTC, datetime
from pathlib import Path
from typing import Literal, Self  # noqa: E702
from pydantic import BaseModel, ConfigDict, Field, model_validator
from .ts_runtime import RpcClient, SerializationError  # noqa: E702

EvidenceProducer = Literal["tool_adapter", "task_verifier", "benchmark_evaluator"]
ObservationProducer = Literal["harness_probe", "benchmark_evaluator"]
VerdictProducer = Literal[
    "tool_adapter", "task_verifier", "benchmark_evaluator", "harness_verifier"
]  # noqa: E702
ActionStatus = Literal["verified", "contradicted", "pending", "unavailable"]
ExecutionStatus = Literal["succeeded", "failed", "unknown"]
ObjectiveStatus = Literal["verified", "contradicted", "inconclusive", "unavailable"]  # noqa: E702
_ENGINE = Path(__file__).resolve().with_name("verification") / "engine.mjs"
_client = RpcClient(_ENGINE, label="verification")  # noqa: E702


class EvidenceRef(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")
    schema_version: Literal["harness/evidence-ref/v1"] = "harness/evidence-ref/v1"
    evidence_id: str = Field(min_length=1, max_length=256)
    run_id: str = Field(min_length=1, max_length=256)
    action_id: str = Field(min_length=1, max_length=256)
    producer: EvidenceProducer
    captured_at: datetime
    world_revision: int = Field(ge=0)  # noqa: E702
    artifact_ref: str | None = Field(default=None, min_length=1, max_length=2048)
    artifact_hash: str | None = Field(default=None, pattern=r"^[a-fA-F0-9]{64}$")  # noqa: E702

    @model_validator(mode="after")
    def validate_provenance(self) -> Self:
        _client.call("validate_evidence_ref", {"payload": self.model_dump(mode="json")})
        return self  # noqa: E702


class ObservationRecord(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")
    schema_version: Literal["harness/observation/v1"] = "harness/observation/v1"
    observation_id: str = Field(min_length=1, max_length=256)
    run_id: str = Field(min_length=1, max_length=256)
    producer: ObservationProducer
    captured_at: datetime
    world_revision: int = Field(ge=0)
    kind: str = Field(min_length=1, max_length=128)
    summary: str = Field(min_length=1, max_length=4096)  # noqa: E702
    artifact_hash: str | None = Field(default=None, pattern=r"^[a-fA-F0-9]{64}$")  # noqa: E702

    @model_validator(mode="after")
    def validate_observation(self) -> Self:
        _client.call("validate_observation", {"payload": self.model_dump(mode="json")})
        return self  # noqa: E702


class ActionVerdict(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")
    schema_version: Literal["harness/action-verdict/v1"] = "harness/action-verdict/v1"
    run_id: str = Field(min_length=1, max_length=256)
    action_id: str = Field(min_length=1, max_length=256)
    producer: VerdictProducer
    captured_at: datetime
    world_revision: int = Field(ge=0)
    execution_status: ExecutionStatus
    status: ActionStatus  # noqa: E702
    expected_observation: str | None = None
    actual_observation: str | None = None
    observation: ObservationRecord | None = None
    evidence: tuple[EvidenceRef, ...] = ()
    replan_required: bool = False
    replan_reasons: tuple[str, ...] = ()  # noqa: E702

    @property
    def effect_status(self) -> ActionStatus:
        return self.status

    @model_validator(mode="after")
    def validate_verdict(self) -> Self:
        _client.call("validate_action_verdict", {"payload": self.model_dump(mode="json")})
        return self  # noqa: E702


class ObjectiveVerdict(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")
    schema_version: Literal["harness/objective-verdict/v1"] = "harness/objective-verdict/v1"
    run_id: str = Field(min_length=1, max_length=256)
    producer: Literal["task_verifier", "benchmark_evaluator"]
    captured_at: datetime
    world_revision: int = Field(ge=0)
    status: ObjectiveStatus
    evidence: tuple[EvidenceRef, ...] = ()  # noqa: E702

    @model_validator(mode="after")
    def validate_verdict(self) -> Self:
        _client.call("validate_objective_verdict", {"payload": self.model_dump(mode="json")})
        return self  # noqa: E702


@dataclass(frozen=True, slots=True)
class VerifierAuthority:
    producer: EvidenceProducer
    _registry_nonce: object = field(repr=False, compare=False)
    _capability: object = field(repr=False, compare=False)  # noqa: E701, E702


@dataclass(frozen=True, slots=True)
class AuthorizedActionVerdict:
    verdict: ActionVerdict
    _registry_nonce: object = field(repr=False, compare=False)
    _capability: object = field(repr=False, compare=False)  # noqa: E701, E702


@dataclass(frozen=True, slots=True)
class AuthorizedObjectiveVerdict:
    verdict: ObjectiveVerdict
    _registry_nonce: object = field(repr=False, compare=False)
    _capability: object = field(repr=False, compare=False)  # noqa: E701, E702


class VerifierRegistry:
    def __init__(self) -> None:
        self._nonce: object = _client.call("new_token")
        self._capabilities: dict[EvidenceProducer, object] = {}  # noqa: E702

    def register(self, producer: EvidenceProducer) -> VerifierAuthority:
        if producer in self._capabilities:
            raise ValueError(f"verifier producer is already registered: {producer}")  # noqa: E701
        capability = _client.call("new_token")
        self._capabilities[producer] = capability  # noqa: E702
        return VerifierAuthority(producer, self._nonce, capability)

    def authorize_action(
        self, authority: VerifierAuthority, verdict: ActionVerdict
    ) -> AuthorizedActionVerdict:
        self._validate_authority(authority, verdict.producer)
        return AuthorizedActionVerdict(verdict, self._nonce, authority._capability)  # noqa: E702

    def authorize_objective(
        self, authority: VerifierAuthority, verdict: ObjectiveVerdict
    ) -> AuthorizedObjectiveVerdict:
        self._validate_authority(authority, verdict.producer)
        return AuthorizedObjectiveVerdict(verdict, self._nonce, authority._capability)  # noqa: E702

    def is_authorized_action(self, authorized: object) -> bool:
        return self._is_authorized(authorized, AuthorizedActionVerdict)

    def is_authorized_objective(self, authorized: object) -> bool:
        return self._is_authorized(authorized, AuthorizedObjectiveVerdict)

    def _payload(self, *, nonce: object, capability: object, producer: object) -> dict[str, object]:
        return {
            "nonce": nonce,
            "capability": capability,
            "producer": producer,
            "registry_nonce": self._nonce,
            "capabilities": dict(self._capabilities),
        }

    def _validate_authority(self, authority: VerifierAuthority, producer: EvidenceProducer) -> None:
        if type(authority) is not VerifierAuthority:
            raise ValueError("verifier authority is invalid for this producer")  # noqa: E701
        payload = {
            "authority": {
                "producer": authority.producer,
                "nonce": authority._registry_nonce,
                "capability": authority._capability,
            },
            "registry_nonce": self._nonce,
            "capabilities": dict(self._capabilities),
            "expected_producer": producer,
        }
        try:
            _client.call("validate_authority", payload)  # noqa: E701
        except SerializationError:
            raise ValueError("verifier authority is invalid for this producer") from None  # noqa: E701

    def _is_authorized(self, authorized: object, expected_type: type) -> bool:
        if type(authorized) is not expected_type:
            return False  # noqa: E701
        authority = authorized
        payload = self._payload(
            nonce=authority._registry_nonce,
            capability=authority._capability,
            producer=authority.verdict.producer,
        )
        try:
            return bool(_client.call("is_authorized", payload))  # noqa: E701
        except SerializationError:
            return False  # noqa: E701


def now_utc() -> datetime:
    return datetime.now(UTC)
