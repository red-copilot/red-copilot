from __future__ import annotations

import json
from pathlib import Path

from ..secureio import JsonlCursor
from .base import Submission

# One poll reads a bounded chunk of the Agent-writable inbox; the cursor
# drains the rest on later polls.
MAX_POLL_CHUNK_BYTES = 1024 * 1024


class SubmissionInbox(JsonlCursor):
    """Incrementally read Agent-proposed benchmark submissions from JSONL."""

    def __init__(self, path: Path) -> None:
        super().__init__(path)
        self.seen: set[tuple[str, str]] = set()

    def poll(self) -> list[Submission]:
        submissions: list[Submission] = []
        for line in self._lines(MAX_POLL_CHUNK_BYTES):
            try:
                payload = json.loads(line)
                submission = Submission.model_validate(payload)
            except (json.JSONDecodeError, ValueError):
                continue
            key = (submission.type, submission.value)
            if key in self.seen:
                continue
            self.seen.add(key)
            submissions.append(submission)
        return submissions
