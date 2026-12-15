"""Operator hints inbox: line validation and repair decisions live in TS.

Parsing, validation, bounding, ids and newline-repair decisions live in
``harness/hints/*.mts`` bundled to ``harness/hints/engine.mjs``. This module
keeps the Python file I/O, ``JsonlCursor`` truncation behavior and frozen
``HintRecord`` shape.
"""
from __future__ import annotations
import json
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from .secureio import JsonlCursor, open_regular_file
from .ts_runtime import RpcClient
HINTS_FILE = "hints.jsonl"
MAX_HINT_TEXT_CHARS = 16_000
MAX_HINT_LINE_BYTES = 256 * 1024
# One poll reads a bounded chunk; the cursor drains the rest on later polls.
MAX_POLL_CHUNK_BYTES = 1024 * 1024
_ENGINE = Path(__file__).resolve().with_name("hints") / "engine.mjs"
_client = RpcClient(_ENGINE, label="hints")
_call = _client.call
@dataclass(frozen=True)
class HintRecord:
    id: str
    text: str
    created_at: str
def _record(item: dict) -> HintRecord:
    return HintRecord(
        id=str(item["id"]), text=str(item["text"]), created_at=str(item["created_at"])
    )
def append_hint(run_dir: Path, text: str) -> HintRecord:
    """Operator-side append of a human hint to a run's hint inbox."""
    path = run_dir / HINTS_FILE
    line_count = 0
    needs_leading_newline = False
    if path.exists():
        with open_regular_file(path, "r", errors="replace") as handle:
            for line in handle:
                if not line.endswith("\n"):
                    needs_leading_newline = True
                line_count += 1
    plan = _call(
        "append_plan",
        {
            "line_count": line_count,
            "missing_trailing_newline": needs_leading_newline,
            "text": text,
            "created_at": datetime.now(UTC).isoformat(),
        },
    )
    record = _record(plan["record"])
    with open_regular_file(path, "a") as handle:
        if plan.get("leading_newline"):
            handle.write("\n")
        handle.write(
            json.dumps(record.__dict__, ensure_ascii=False, separators=(",", ":")) + "\n"
        )
        handle.flush()
    return record
class HintCursor(JsonlCursor):
    """Incrementally read operator-authored hints (trusted input, bounded reads)."""
    def __init__(self, path: Path) -> None:
        super().__init__(path)
        self.line_number = 0
    def poll(self) -> list[HintRecord]:
        parsed = _call(
            "parse_lines",
            {
                "lines": list(self._lines(MAX_POLL_CHUNK_BYTES, MAX_HINT_LINE_BYTES)),
                "start_line": self.line_number,
            },
        )
        self.line_number = int(parsed["line_number"])
        return [_record(item) for item in parsed["records"]]
