"""Domain-neutral interfaces for explicitly registered Gateway tools."""

from __future__ import annotations
import asyncio
import threading
from collections.abc import Mapping
from dataclasses import dataclass, field  # noqa: E702
from pathlib import Path
from typing import Any, Literal, Protocol
from pydantic import BaseModel, ConfigDict, Field  # noqa: E702
from .secureio import read_regular_text
from .ts_runtime import RpcClient  # noqa: E702

_ENGINE = Path(__file__).resolve().with_name("tool_adapter") / "engine.mjs"
_client = RpcClient(_ENGINE, label="tool adapter")


class ToolEvidenceRef(BaseModel):
    model_config = ConfigDict(frozen=True, extra="forbid")
    evidence_id: str = Field(min_length=1, max_length=256)
    sha256: str = Field(pattern=r"^[a-f0-9]{64}$")
    media_type: str = Field(default="application/json", min_length=1, max_length=128)
    trust: Literal["untrusted"] = "untrusted"  # noqa: E701, E702


@dataclass(frozen=True)
class ToolExecutionContext:
    call_id: str
    workspace: Path
    task_dir: Path
    cancelled: asyncio.Event
    metadata: Mapping[str, str] = field(default_factory=dict)  # noqa: E701, E702


@dataclass(frozen=True)
class ToolExecutionResult:
    output: Any
    evidence_refs: tuple[ToolEvidenceRef, ...] = ()
    metadata: Mapping[str, Any] = field(default_factory=dict)  # noqa: E701, E702


class ToolCallRegistry:
    def __init__(self, event_file: Path) -> None:
        self._lock = threading.Lock()
        self._seen: set[str] = set()  # noqa: E702
        if event_file.exists():
            self._seen.update(
                _client.call("parse_event_log", {"text": read_regular_text(event_file)})
            )  # noqa: E701

    def claim(self, call_id: str) -> bool:
        with self._lock:
            if call_id in self._seen:
                return False  # noqa: E701
            self._seen.add(call_id)
            return True  # noqa: E702


class ToolAdapter(Protocol):
    tool_name: str

    async def execute(
        self, arguments: Mapping[str, Any], context: ToolExecutionContext
    ) -> ToolExecutionResult: ...


async def execute_tool_adapter(
    adapter: ToolAdapter,
    arguments: Mapping[str, Any],
    context: ToolExecutionContext,
    *,
    cancellation_grace_seconds: float = 1.0,
) -> ToolExecutionResult:
    task = asyncio.create_task(adapter.execute(arguments, context))
    try:
        result = await asyncio.shield(task)  # noqa: E701
    except asyncio.CancelledError:
        context.cancelled.set()
        try:
            _, pending = await asyncio.wait({task}, timeout=cancellation_grace_seconds)  # noqa: E701
        except asyncio.CancelledError:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)
            raise  # noqa: E701, E702
        if pending:
            task.cancel()
            await asyncio.gather(task, return_exceptions=True)  # noqa: E701, E702
        raise
    if not isinstance(result, ToolExecutionResult):
        raise TypeError("tool adapter must return ToolExecutionResult")  # noqa: E701
    return result
