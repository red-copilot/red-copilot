"""Agent session contracts with phase and record logic in the TypeScript engine."""

from __future__ import annotations
from collections.abc import AsyncIterator
from dataclasses import dataclass
from enum import StrEnum  # noqa: E702
from pathlib import Path
from typing import Any, Literal, Protocol
from .agent import AgentResult  # noqa: E702
from .secureio import open_regular_file
from .ts_runtime import RpcClient  # noqa: E702

_ENGINE = Path(__file__).resolve().with_name("session") / "engine.mjs"
_client = RpcClient(_ENGINE, label="session")


@dataclass(frozen=True)
class AgentEvent:
    type: str
    data: dict[str, Any]
    event_id: str | None = None  # noqa: E701, E702


@dataclass(frozen=True)
class AgentObservation:
    type: str
    data: dict[str, Any]  # noqa: E701, E702


@dataclass(frozen=True)
class AgentCheckpoint:
    id: str
    event_offset: int
    feedback_offset: int
    session_id: str | None = None
    gateway_event_offset: int = 0  # noqa: E701, E702


class AgentSession(Protocol):
    async def events(self) -> AsyncIterator[AgentEvent]: ...
    async def observe(self, observation: AgentObservation) -> None: ...
    async def checkpoint(self) -> AgentCheckpoint: ...
    async def close(self, reason: str) -> None: ...
    async def result(self) -> AgentResult: ...


class SessionPhase(StrEnum):
    CREATED = "created"
    STARTED = "started"
    PROMPTING = "prompting"
    SETTLED = "settled"
    CRASHED = "crashed"
    CLOSED = "closed"  # noqa: E701, E702


class SessionPhaseTracker:
    def __init__(self, *, trace: Any = None, actor: str = "harness") -> None:
        self._phase = SessionPhase.CREATED
        self._trace = trace
        self._actor = actor  # noqa: E702

    @property
    def phase(self) -> SessionPhase:
        return self._phase

    def transition(self, target: SessionPhase, **context_data: Any) -> SessionPhase:
        if target is self._phase:
            return self._phase  # noqa: E701
        _client.call("transition", {"from": self._phase.value, "to": target.value})
        previous, self._phase = self._phase, target
        if self._trace is not None:
            self._trace.emit(
                "agent.session.phase",
                actor=self._actor,
                data={"from": previous.value, "to": target.value, **context_data},
            )
        return self._phase


@dataclass(frozen=True)
class AgentCapabilities:
    live_steer: bool = False
    typed_event_channel: Literal["agent_event_file", "shared_event_file", "none"] = (
        "shared_event_file"
    )
    submission_channels: tuple[str, ...] = ("world_inbox",)  # noqa: E701, E702


RPC_AGENT_CAPABILITIES = AgentCapabilities(
    live_steer=True,
    typed_event_channel="agent_event_file",
    submission_channels=("world_inbox", "submission_inbox"),
)


def feedback_record(observation: AgentObservation) -> str:
    return str(
        _client.call("feedback_record", {"type": observation.type, "data": observation.data})
    )


def control_record(reason: str) -> str:
    return str(_client.call("control_record", {"reason": reason}))


def _append_line(path: Path, line: str) -> int:
    with open_regular_file(path, "a") as handle:
        handle.write(line)
        handle.flush()
        return handle.tell()  # noqa: E701, E702


def append_feedback(path: Path, line: str) -> int:
    return _append_line(path, line)


def append_control(path: Path, line: str) -> None:
    _append_line(path, line)
