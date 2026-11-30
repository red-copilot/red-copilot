"""The hypothesis blocker contract and its ACI write path."""
from __future__ import annotations

from pathlib import Path

import pytest
from pydantic import ValidationError

from harness.aci import TypedACI
from harness.progress import ProgressLedger
from harness.session import AgentEvent
from harness.world import SQLiteWorldRepository
from harness.world.models import Hypothesis


def test_hypothesis_rejects_an_unknown_blocker() -> None:
    with pytest.raises(ValidationError):
        Hypothesis(
            id="h-bad",
            statement="blocked by something unknown",
            confidence=0.4,
            blocked_by=["missing_vibes"],
        )


def test_hypothesis_rejects_duplicate_blockers() -> None:
    with pytest.raises(ValidationError, match="unique"):
        Hypothesis(
            id="h-duplicate",
            statement="blocked twice",
            confidence=0.4,
            blocked_by=["missing_credential", "missing_credential"],
        )


def test_aci_persists_blocked_by(tmp_path: Path) -> None:
    world = SQLiteWorldRepository(tmp_path / "world.db")
    TypedACI().apply(
        AgentEvent(
            type="world.hypothesis",
            data={
                "id": "h-cred",
                "statement": "admin panel needs a session",
                "confidence": 0.6,
                "status": "refuted",
                "blocked_by": ["missing_credential", "missing_session"],
            },
        ),
        world=world,
        progress=ProgressLedger(),
        actor="agent:test",
    )

    assert world.snapshot.hypotheses["h-cred"].blocked_by == [
        "missing_credential",
        "missing_session",
    ]


def test_aci_rejects_an_unknown_blocker_before_touching_world(tmp_path: Path) -> None:
    world = SQLiteWorldRepository(tmp_path / "world.db")
    with pytest.raises(ValidationError):
        TypedACI().apply(
            AgentEvent(
                type="world.hypothesis",
                data={
                    "id": "h-bad",
                    "statement": "bad blocker",
                    "blocked_by": ["missing_vibes"],
                },
            ),
            world=world,
            progress=ProgressLedger(),
            actor="agent:test",
        )

    assert world.snapshot.hypotheses == {}
