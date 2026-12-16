from __future__ import annotations
from pathlib import Path
from typing import Literal
from pydantic import BaseModel, Field
from .models import WorldObjectKind


class WorldSubmission(BaseModel):
    schema_version: Literal["harness/world-submission/v1"] = "harness/world-submission/v1"
    kind: WorldObjectKind
    op: Literal["upsert", "remove"] = "upsert"
    object: dict
    source_event_id: str | None = None  # noqa: E701, E702


class IngestError(BaseModel):
    line: int
    message: str  # noqa: E701, E702


class IngestReport(BaseModel):
    accepted: int = 0
    rejected: int = 0
    errors: list[IngestError] = Field(default_factory=list)  # noqa: E701, E702


def write_submission(path: Path, submission: WorldSubmission) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    with path.open("a", encoding="utf-8") as handle:
        handle.write(submission.model_dump_json() + "\n")
        handle.flush()  # noqa: E701, E702
