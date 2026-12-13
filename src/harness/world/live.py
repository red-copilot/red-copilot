from __future__ import annotations

import json
from pathlib import Path

from pydantic import ValidationError

from ..secureio import JsonlCursor
from .protocol import IngestError, IngestReport, WorldSubmission
from .repository import WorldRepository

# One poll reads a bounded chunk of the Agent-writable inbox: an unbounded
# read is a memory lever, and the cursor drains the rest on later polls.
MAX_POLL_CHUNK_BYTES = 1024 * 1024


class WorldInboxCursor(JsonlCursor):
    """Incrementally validate and apply untrusted world-state JSONL submissions."""

    def __init__(
        self,
        path: Path,
        store: WorldRepository,
        *,
        actor: str = "agent",
    ) -> None:
        super().__init__(path)
        self.store = store
        self.actor = actor
        self.line_number = 0

    def poll(self) -> IngestReport:
        report = IngestReport()
        for line in self._lines(MAX_POLL_CHUNK_BYTES):
            self.line_number += 1
            raw = line.strip()
            if not raw:
                continue

            try:
                submission = WorldSubmission.model_validate_json(raw)
                self._apply(submission)
                report.accepted += 1
            except (ValidationError, ValueError, TypeError, json.JSONDecodeError) as exc:
                report.rejected += 1
                report.errors.append(IngestError(line=self.line_number, message=str(exc)))

        return report

    def _apply(self, submission: WorldSubmission) -> None:
        if submission.op == "remove":
            object_id = submission.object.get("id")
            if not isinstance(object_id, str) or not object_id:
                raise ValueError("remove submissions require object.id")
            self.store.remove(
                submission.kind,
                object_id,
                actor=self.actor,
            )
            return

        self.store.upsert(
            submission.kind,
            submission.object,
            actor=self.actor,
            source_event_id=submission.source_event_id,
        )

