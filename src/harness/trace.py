"""Trace recorder shell; redaction, clipping and event building live in TypeScript."""

from __future__ import annotations
import threading
from datetime import UTC, datetime
from pathlib import Path
from typing import Any
from .ts_runtime import RpcClient  # noqa: E702

MAX_TRACE_EVENT_BYTES = 256 * 1024
MAX_TRACE_STRING_CHARS = 16 * 1024  # noqa: E702
_ENGINE = Path(__file__).resolve().with_name("trace") / "engine.mjs"
_client = RpcClient(_ENGINE, label="trace", default=lambda value: str(value))  # noqa: E702


def head_tail_clip(value: str, limit: int) -> str:
    return str(_client.call("head_tail_clip", {"value": value, "limit": limit}))


def sanitize_observability_data(data: dict[str, Any]) -> dict[str, Any]:
    return dict(
        _client.call("sanitize", {"data": data, "max_string_chars": MAX_TRACE_STRING_CHARS})
    )


class TraceRecorder:
    def __init__(self, path: Path, run_id: str, task_id: str) -> None:
        self.path = path
        max_chars = MAX_TRACE_STRING_CHARS  # noqa: E702
        self.run_id = str(_client.call("redact", {"value": run_id, "max_string_chars": max_chars}))
        self.task_id = str(
            _client.call("redact", {"value": task_id, "max_string_chars": max_chars})
        )
        self._lock = threading.Lock()
        self.path.parent.mkdir(parents=True, exist_ok=True)  # noqa: E702

    def emit(
        self,
        event_type: str,
        *,
        actor: str = "harness",
        data: dict[str, Any] | None = None,
        event_id: str | None = None,
        parent_event_id: str | None = None,
        plan_id: str | None = None,
        subgoal_id: str | None = None,
        action_id: str | None = None,
        hypothesis_id: str | None = None,
    ) -> str:
        result = _client.call(
            "serialize_event",
            {
                "event_type": event_type,
                "actor": actor,
                "data": data or {},
                "event_id": event_id,
                "parent_event_id": parent_event_id,
                "plan_id": plan_id,
                "subgoal_id": subgoal_id,
                "action_id": action_id,
                "hypothesis_id": hypothesis_id,
                "run_id": self.run_id,
                "task_id": self.task_id,
                "ts": datetime.now(UTC).isoformat(),
                "max_string_chars": MAX_TRACE_STRING_CHARS,
            },
        )
        with self._lock, self.path.open("a", encoding="utf-8") as handle:
            handle.write(str(result["line"]))
        return str(result["event_id"])
