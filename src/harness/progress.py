"""Progress ledger schemas and thin adapter over the progress TypeScript engine."""

from __future__ import annotations
import json
import math
import os
import tempfile  # noqa: E702
from datetime import UTC, datetime
from pathlib import Path
from typing import Any  # noqa: E702
from pydantic import BaseModel, Field, field_validator
from .agent_events import ActionIntentPayload
from .secureio import fsync_directory
from .session import AgentEvent  # noqa: E702
from .ts_runtime import RpcClient
from .verification import ActionVerdict, AuthorizedObjectiveVerdict, VerifierRegistry  # noqa: E702

CONTEXT_RESTART_TOOL_CALLS = 300
CONTEXT_RESTART_BUDGET_FRACTION = 0.6
CONTEXT_RESTART_TOKENS = 150_000  # noqa: E702
CONTEXT_COMPACTION_FRACTION = 0.40
CONTEXT_RESTART_LOAD_FRACTION = 0.70
MAX_CONTEXT_RESTARTS = 2
SLOW_TOOL_CALLS = 5  # noqa: E702
STEER_BUCKETS: dict[str, str] = {
    "solver.hint": "hint",
    "solver.finalize": "finalize",
    "solver.submission_due": "submission",
    "solver.verification": "verification",
    "benchmark.feedback": "verification",
}
STEER_BUCKET_NAMES: tuple[str, ...] = ("hint", "finalize", "submission", "verification")
_ENGINE = Path(__file__).resolve().with_name("progress") / "engine.mjs"


def _jsonable(value: Any) -> Any:
    if isinstance(value, float) and not math.isfinite(value):
        return {"$float": "nan" if math.isnan(value) else "inf" if value > 0 else "-inf"}  # noqa: E701
    if isinstance(value, dict):
        return {str(k): _jsonable(v) for k, v in value.items()}  # noqa: E701
    return [_jsonable(v) for v in value] if isinstance(value, (list, tuple)) else value


_client = RpcClient(_ENGINE, label="progress", transform=lambda args: _jsonable(dict(args)))


def empty_steer_counts() -> dict[str, int]:
    return dict.fromkeys(STEER_BUCKET_NAMES, 0)


def _format_seconds(seconds: float) -> str:
    return str(_client.call("format_seconds", {"seconds": seconds}))


class ProgressHypothesis(BaseModel):
    id: str
    statement: str | None = None
    status: str = "open"
    confidence: float | None = None
    evidence_for: list[str] = Field(default_factory=list)
    evidence_against: list[str] = Field(default_factory=list)  # noqa: E701, E702


class ProgressLedger(BaseModel):
    schema_version: str = "harness/progress/v4"
    started_at: datetime = Field(default_factory=lambda: datetime.now(UTC))
    active_goal: str | None = None
    completed_subgoals: list[str] = Field(default_factory=list)
    claimed_completed_subgoals: list[str] = Field(default_factory=list)
    completion_claims: list[str] = Field(default_factory=list)  # noqa: E702
    blocked_subgoals: list[str] = Field(default_factory=list)
    claims: list[str] = Field(default_factory=list)
    confirmed_facts: list[str] = Field(default_factory=list)
    current_subgoal: str | None = None
    hypotheses: dict[str, ProgressHypothesis] = Field(default_factory=dict)
    action_intent: dict[str, Any] | None = None
    expected_observation: str | None = None
    actual_observation: str | None = None  # noqa: E702
    last_verification: dict[str, Any] | None = None
    verified_actions: int = 0
    execution_succeeded: int = 0
    evidence_confirmed: int = 0
    capability_acquired: int = 0
    goal_advanced: int = 0
    contradicted_actions: int = 0
    pending_actions: int = 0
    unavailable_actions: int = 0
    skipped_verifications: int = 0  # noqa: E702
    last_action: dict[str, Any] | None = None
    active_actions: dict[str, dict[str, Any]] = Field(default_factory=dict)
    failure_count: int = 0
    no_progress_count: int = 0
    unconfirmed_progress: int = 0
    failed_skill_counts: dict[str, int] = Field(default_factory=dict)
    reconciled_actions: dict[str, str] = Field(default_factory=dict)  # noqa: E702
    context_restarts: int = 0
    tool_calls_at_last_restart: int = 0
    context_tokens_final: int = 0
    context_tokens_at_restart: int = 0
    context_window_tokens: int = Field(default=0, ge=0)
    consecutive_tool_failures: int = 0
    last_failed_tool: str | None = None  # noqa: E702
    refusal_count: int = 0
    consecutive_refusals: int = 0
    last_refusal_reason: str | None = None
    max_consecutive_refusals: int = Field(default=0, ge=0)
    tool_event_correlations: dict[str, str] = Field(default_factory=dict)
    budget_limits: dict[str, float] = Field(default_factory=dict)
    budget_used: dict[str, float] = Field(default_factory=dict)  # noqa: E702
    wall_time_grace_seconds: float = Field(default=0.0, ge=0.0)
    budget_exceeded_at: datetime | None = None
    tool_calls: int = 0
    model_calls: int = 0
    accepted_submissions: int = 0
    rejected_submissions: int = 0
    submissions_attempted: int = 0
    objective_completed: bool = False
    objective_verdict: dict[str, Any] | None = None
    last_event_type: str | None = None
    last_event_id: str | None = None
    event_count: int = 0  # noqa: E702

    @field_validator("started_at")
    @classmethod
    def validate_started_at(cls, value: datetime) -> datetime:
        if value.tzinfo is None or value.utcoffset() is None:
            raise ValueError("started_at must be timezone-aware")  # noqa: E701
        return value

    def _load_state(self, state: dict[str, Any]) -> None:
        validated = ProgressLedger.model_validate(state)
        for name in ProgressLedger.model_fields:
            setattr(self, name, getattr(validated, name))  # noqa: E701

    def _state_call(self, op: str, **extra: Any) -> Any:
        return _client.call(op, {"state": self.model_dump(mode="json"), **extra})

    def _apply_state(self, op: str, **args: Any) -> None:
        self._load_state(self._state_call(op, **args))

    @staticmethod
    def _constants() -> dict[str, float]:
        names = (
            "CONTEXT_RESTART_TOOL_CALLS",
            "CONTEXT_RESTART_BUDGET_FRACTION",
            "CONTEXT_RESTART_TOKENS",
            "CONTEXT_COMPACTION_FRACTION",
            "CONTEXT_RESTART_LOAD_FRACTION",
            "MAX_CONTEXT_RESTARTS",
        )
        return {name: globals()[name] for name in names}

    def _budget_args(self) -> dict[str, Any]:
        return {
            "state": self.model_dump(mode="json"),
            "now": datetime.now(UTC).timestamp(),
            "started_at": self.started_at.timestamp(),
            "budget_exceeded_at": None
            if self.budget_exceeded_at is None
            else self.budget_exceeded_at.timestamp(),
        }

    def _budget_call(self, op: str) -> Any:
        return _client.call(op, self._budget_args())

    def record_event(self, event: AgentEvent) -> None:
        self._apply_state(
            "record_event",
            event={"type": event.type, "data": event.data, "event_id": event.event_id},
        )

    @property
    def context_load_fraction(self) -> float:
        return float(self._state_call("context_load_fraction"))

    def context_restart_due(self) -> str | None:
        return self._state_call("context_restart_due", constants=self._constants())

    def context_compaction_due(self) -> bool:
        return bool(self._state_call("context_compaction_due", constants=self._constants()))

    def agent_telemetry_lines(self) -> list[str]:
        return list(self._state_call("agent_telemetry_lines", constants=self._constants()))

    def record_context_restart(self) -> None:
        self._apply_state("record_context_restart")

    def record_intent(self, intent: ActionIntentPayload) -> None:
        self._apply_state("record_intent", intent=intent.model_dump(mode="json"))

    def record_verification(self, verification: ActionVerdict) -> None:
        self._apply_state("record_verification", verification=verification.model_dump(mode="json"))

    def record_submission(self, *, accepted: bool, completed: bool) -> None:
        del completed
        self._apply_state("record_submission", accepted=accepted)  # noqa: E702

    def record_trusted_progress(self, kind: str) -> None:
        self._apply_state("record_trusted_progress", kind=kind)

    def record_objective_verdict(
        self, authorized: AuthorizedObjectiveVerdict, registry: VerifierRegistry
    ) -> None:
        if not registry.is_authorized_objective(authorized):
            raise ValueError("objective verdict was not authorized by the run verifier registry")  # noqa: E701
        self._apply_state(
            "record_objective_verdict", verdict=authorized.verdict.model_dump(mode="json")
        )

    @property
    def remaining_budget_fraction(self) -> float:
        return float(self._budget_call("remaining_budget_fraction"))

    @property
    def wall_time_expired(self) -> bool:
        return bool(self._budget_call("wall_time_expired"))

    @property
    def usage_snapshot(self) -> dict[str, float]:
        return {str(key): float(value) for key, value in self._state_call("usage_snapshot").items()}

    def _budget_used(self, dimension: str) -> float | None:
        value = self._state_call("budget_used", dimension=dimension)
        return None if value is None else float(value)  # noqa: E702

    @property
    def budget_exceeded_dimension(self) -> str | None:
        return self._budget_call("budget_exceeded_dimension")

    @property
    def budget_grace_elapsed(self) -> bool:
        return bool(self._budget_call("budget_grace_elapsed"))

    def agent_budget_lines(self) -> list[str]:
        return list(self._budget_call("agent_budget_lines"))

    def budget_fractions(self) -> dict[str, float]:
        return {
            str(key): float(value) for key, value in self._budget_call("budget_fractions").items()
        }

    def write(self, path: Path) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        payload = json.dumps(self.model_dump(mode="json"), ensure_ascii=False, indent=2) + "\n"
        descriptor, temporary_name = tempfile.mkstemp(
            dir=path.parent, prefix=f".{path.name}.", suffix=".tmp"
        )
        try:
            with os.fdopen(descriptor, "w", encoding="utf-8") as stream:
                stream.write(payload)
                stream.flush()
                os.fsync(stream.fileno())  # noqa: E702
            os.replace(temporary_name, path)
            fsync_directory(path.parent)  # noqa: E702
        finally:
            if os.path.exists(temporary_name):
                os.unlink(temporary_name)  # noqa: E701
