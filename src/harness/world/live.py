from __future__ import annotations
import json
from pathlib import Path
from pydantic import ValidationError
from ..secureio import JsonlCursor
from .protocol import IngestError, IngestReport, WorldSubmission
from .repository import WorldRepository

MAX_POLL_CHUNK_BYTES = 1024 * 1024


class WorldInboxCursor(JsonlCursor):
    def __init__(self, path: Path, store: WorldRepository, *, actor: str = "agent") -> None:
        super().__init__(path)
        self.store, self.actor, self.line_number = store, actor, 0  # noqa: E702

    def poll(self) -> IngestReport:
        report = IngestReport()
        for line in self._lines(MAX_POLL_CHUNK_BYTES):
            self.line_number += 1
            raw = line.strip()  # noqa: E702
            if not raw:
                continue  # noqa: E701
            try:
                self._apply(WorldSubmission.model_validate_json(raw))
                report.accepted += 1  # noqa: E701, E702
            except (ValidationError, ValueError, TypeError, json.JSONDecodeError) as exc:
                report.rejected += 1
                report.errors.append(IngestError(line=self.line_number, message=str(exc)))  # noqa: E701, E702
        return report

    def _apply(self, submission: WorldSubmission) -> None:
        if submission.op == "remove":
            if not isinstance((object_id := submission.object.get("id")), str) or not object_id:
                raise ValueError("remove submissions require object.id")  # noqa: E701
            self.store.remove(submission.kind, object_id, actor=self.actor)
            return  # noqa: E702
        self.store.upsert(
            submission.kind,
            submission.object,
            actor=self.actor,
            source_event_id=submission.source_event_id,
        )
