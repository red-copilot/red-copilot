"""Conservative action verifier backed by the TypeScript verification engine."""

from __future__ import annotations
from collections.abc import Sequence
from pathlib import Path
from .progress import ProgressLedger  # noqa: E702
from .ts_runtime import RpcClient
from .verification import (
    ActionVerdict,
    AuthorizedActionVerdict,
    ObservationRecord,
    VerifierRegistry,
    now_utc,
)  # noqa: E702

ActionVerification = ActionVerdict
_ENGINE = Path(__file__).resolve().with_name("action_verifier") / "engine.mjs"
_client = RpcClient(_ENGINE, label="action verifier")


class ActionVerifier:
    def __init__(self, registry: VerifierRegistry | None = None) -> None:
        self.registry = registry or VerifierRegistry()

    def verify(
        self,
        progress: ProgressLedger,
        *,
        run_id: str,
        planned_world_revision: int | None = None,
        current_world_revision: int | None = None,
        evidence_world_revision: int | None = None,
        trusted_verdict: AuthorizedActionVerdict | None = None,
        observations: Sequence[ObservationRecord] = (),
    ) -> ActionVerdict | None:
        verdict = (
            trusted_verdict.verdict if self.registry.is_authorized_action(trusted_verdict) else None
        )
        result = _client.call(
            "verify",
            {
                "expected_observation": progress.expected_observation,
                "actual_observation": progress.actual_observation,
                "last_action": progress.last_action or {},
                "run_id": run_id,
                "planned_world_revision": planned_world_revision,
                "current_world_revision": current_world_revision,
                "evidence_world_revision": evidence_world_revision,
                "trusted_verdict": None if verdict is None else verdict.model_dump(mode="json"),
                "observations": [item.model_dump(mode="json") for item in observations],
                "captured_at": now_utc().isoformat(),
            },
        )
        return None if result is None else ActionVerdict.model_validate(result)
