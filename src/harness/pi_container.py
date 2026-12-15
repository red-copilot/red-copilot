"""Container Pi RPC session adapter.

Session decisions, prompt/command construction, event/telemetry parsing and
adapter command planning live in ``harness/pi_container/*.mts`` (bundled to
``engine.mjs``); this module keeps the Python class surface, Pydantic objects,
file/process I/O and the test monkeypatch seams.
"""

from __future__ import annotations

import asyncio
import base64
import logging
import os
import shutil
import subprocess
import time
from collections.abc import AsyncIterator, Sequence
from pathlib import Path
from typing import Any

from .agent import (
    AgentError, AgentResult, AgentRunContext, ContainerLimits, build_container_command,
)
from .agent_workspace import prepare_agent_task_view
from .budget import (
    FINALIZE_GRACE_SECONDS, UsageCeiling, UsageMetrics, charge_usage_event,
)
from .models import AgentSpec, TaskSpec
from .pi_adapter import PiAdapter
from .secureio import open_beneath, open_regular_file, read_regular_text_prefix
from .session import (
    RPC_AGENT_CAPABILITIES, AgentCapabilities, AgentCheckpoint, AgentEvent,
    AgentObservation, SessionPhase, SessionPhaseTracker, append_control,
    append_feedback, control_record, feedback_record,
)
from .trace import TraceRecorder
from .ts_runtime import RpcClient

_logger = logging.getLogger(__name__)
_ENGINE = Path(__file__).resolve().with_name("pi_container") / "engine.mjs"
_client = RpcClient(_ENGINE, label="Pi container", errors={"AgentError": AgentError})

# How long to wait for the ``session`` record Pi emits when resuming.
RPC_RESUME_HANDSHAKE_TIMEOUT = 15.0
# Fresh RPC runs get a short best-effort read: Pi 1.0.4 does not announce a
# session record until asked, and blocking startup would deadlock.
RPC_FRESH_HANDSHAKE_TIMEOUT = 1.0
# Bounded ingestion of the Agent's own typed event file.
MAX_AGENT_EVENT_CHUNK_BYTES = 1024 * 1024
MAX_AGENT_EVENT_LINE_BYTES = 256 * 1024
MAX_SESSION_LOG_BYTES = 16 * 1024 * 1024


def _container_name(run_dir: Path) -> str:
    """Stable per-run container name derived from the resolved run directory path."""
    return str(_client.call("container.name", {"resolved_path": str(run_dir.resolve())}))


class ContainerPiRpcSession:
    """Interactive Pi RPC session with Harness-controlled stdin steering."""

    # Observation types that reach a live Pi session as steering prompts.
    _STEER_TYPES = frozenset({
        "solver.verification", "aci.feedback", "benchmark.feedback", "solver.finalize",
        "solver.submission_due", "solver.context_restart", "solver.hint",
    })

    def __init__(self, adapter: ContainerPiAdapter, *, context: AgentRunContext) -> None:
        self.adapter = adapter
        self.context = context
        self.run_dir = Path(context.run_dir)
        state = _client.call("session.initialize", {
            "resolved_run_dir": str(self.run_dir.resolve()),
            "gateway_usage_path": (
                str(context.gateway_usage_path) if context.gateway_usage_path else None
            ),
            "resume_gateway_event_offset": context.resume_gateway_event_offset,
            "gateway_enabled": bool(context.gateway_url and context.gateway_token),
        })
        self.container_name = str(state["container_name"])
        for attr, name in state["paths"].items():
            setattr(self, f"{attr}_path", self.run_dir / name)
        usage_path = state["gateway_usage_path"]
        self.gateway_usage_path = None if usage_path is None else Path(str(usage_path))
        for key, value in state["fields"].items():
            setattr(self, key, value)
        self.process: asyncio.subprocess.Process | None = None
        self._stderr_task: asyncio.Task[None] | None = None
        self._stopped_logs: set[Path] = set()
        self._write_lock = asyncio.Lock()
        self._pending_observations: list[AgentObservation] = []
        self.usage = UsageCeiling()
        self._metrics = UsageMetrics()
        self._task = context.task
        self._startup_records: list[bytes] = []
        self.phase = SessionPhaseTracker(trace=adapter.trace)

    @property
    def capabilities(self) -> AgentCapabilities:
        return RPC_AGENT_CAPABILITIES

    @classmethod
    async def start(
        cls, adapter: ContainerPiAdapter, *, context: AgentRunContext,
    ) -> ContainerPiRpcSession:
        session = cls(adapter, context=context)
        try:
            await session._start()
        except Exception:
            if session._stderr_task is not None:
                session._stderr_task.cancel()
                await asyncio.gather(session._stderr_task, return_exceptions=True)
            await asyncio.to_thread(
                subprocess.run, ["docker", "rm", "-f", session.container_name],
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False,
            )
            raise
        return session

    async def _start(self) -> None:
        from .network_policy import enforced_network

        context = self.context
        task = context.task
        task_dir = Path(context.task_dir)
        agent_task_dir = context.agent_task_dir
        if agent_task_dir is None:
            agent_task_dir = prepare_agent_task_view(
                task_dir=task_dir, run_root=self.run_dir.parent,
                verifier_entrypoint=task.verification.entrypoint,
            )
        if context.resume_session_id:
            await self._guard_existing_resume_container(task_dir)
        else:
            # Fresh sessions clear the previous container in this run directory.
            await self._clear_previous_container(task_dir)
        gateway_enabled = bool(context.gateway_url and context.gateway_token)
        enforced = enforced_network(
            self.adapter.spec, environment_network=context.environment_network,
            gateway_enabled=gateway_enabled,
        )
        spec, pi = self.adapter.spec, self.adapter.pi
        plan = _client.call("session.start_plan", {
            "container_name": self.container_name,
            "spec": {
                "network_profile": spec.network_profile, "network": spec.network,
                "id": spec.id, "image": spec.image, "runtime": spec.runtime,
            },
            "pi": {"model": pi.model, "provider": pi.provider,
                   "thinking": pi.thinking, "tools": pi.tools},
            "environment_network": context.environment_network,
            "gateway_enabled": gateway_enabled, "gateway_url": context.gateway_url,
            "gateway_token": context.gateway_token,
            "enforced_primary": None if enforced is None else enforced.primary,
            "environment_project": context.environment_project, "seed": context.seed,
            "resume_session_id": context.resume_session_id,
            "shared_findings_dir": (
                None if context.shared_findings_dir is None
                else str(context.shared_findings_dir)
            ),
            "resume_timeout": RPC_RESUME_HANDSHAKE_TIMEOUT,
            "fresh_timeout": RPC_FRESH_HANDSHAKE_TIMEOUT,
        })
        gateway_url = plan["gateway_url"]
        for name, mode in plan["workspace_files"]:
            with open_beneath(self.run_dir, Path(str(name)), str(mode)):
                pass
        for name in plan["directories"]:
            (self.run_dir / str(name)).mkdir(parents=True, exist_ok=True)
        self.adapter._prepare_agent_dir(
            run_dir=self.run_dir, gateway_url=gateway_url,
            gateway_token=context.gateway_token,
        )
        create_command = self.adapter._container_command(
            task, task_dir=task_dir, run_dir=self.run_dir,
            agent_task_dir=agent_task_dir, **plan["container_command"],
        )
        self.adapter.trace.emit("agent.started", actor="agent", data=plan["trace_data"])
        await asyncio.to_thread(self.adapter._docker, create_command, cwd=task_dir)
        self.process = await asyncio.create_subprocess_exec(
            *plan["start_argv"], cwd=task_dir,
            stdin=asyncio.subprocess.PIPE, stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE, start_new_session=True,
            limit=64 * 1024 * 1024,
        )
        self._stderr_task = asyncio.create_task(self._drain_stderr())
        self._started = time.monotonic()
        await self._wait_for_session_identity(
            timeout=plan["handshake"]["timeout"], required=bool(plan["handshake"]["required"]),
        )
        self.phase.transition(
            SessionPhase.STARTED, resumed=bool(context.resume_session_id),
            session_id=self._pi_session_id,
        )

    async def _wait_for_session_identity(self, *, timeout: float, required: bool) -> None:
        if self.process is None or self.process.stdout is None:
            raise RuntimeError("Pi RPC process has no stdout")
        try:
            while True:
                line = await asyncio.wait_for(self.process.stdout.readline(), timeout=timeout)
                if not line:
                    if required:
                        raise AgentError("Pi RPC exited before reporting its session ID")
                    return
                self._startup_records.append(line)
                try:
                    raw = line.decode("utf-8")
                except UnicodeDecodeError:
                    continue
                result = _client.call(
                    "session.identity",
                    {"line": raw, "requested_id": self.context.resume_session_id},
                )
                if result is not None:
                    self._pi_session_id = str(result)
                    return
        except TimeoutError as exc:
            if required:
                raise AgentError("Pi RPC did not report a session ID during startup") from exc

    async def _inspect_prior_container(self, task_dir: Path, *, mode: str) -> str:
        inspect = await asyncio.to_thread(
            self.adapter._docker,
            ["docker", "inspect", "--format", "{{.State.Running}}", self.container_name],
            cwd=task_dir,
            check=False,
        )
        return str(_client.call("container.inspect_decision", {
            "mode": mode, "returncode": inspect.returncode,
            "stdout": inspect.stdout, "stderr": inspect.stderr,
        }))

    async def _remove_prior_container(self, task_dir: Path) -> None:
        await asyncio.to_thread(
            self.adapter._docker, ["docker", "rm", "-f", self.container_name],
            cwd=task_dir, check=False,
        )

    async def _guard_existing_resume_container(self, task_dir: Path) -> None:
        if await self._inspect_prior_container(task_dir, mode="resume") == "remove":
            await self._remove_prior_container(task_dir)

    async def _clear_previous_container(self, task_dir: Path) -> None:
        """Remove a stopped container left by the previous session in this run."""
        if await self._inspect_prior_container(task_dir, mode="clear") == "remove":
            await self._remove_prior_container(task_dir)

    def _normalize_pi_record(self, raw: str) -> list[tuple[str, dict[str, Any]]]:
        """Keep model accounting on the trusted Gateway stream when routed there."""
        return self.adapter._normalize_line(
            raw,
            account_model=not self._gateway_enabled,
        )

    async def events(self) -> AsyncIterator[AgentEvent]:
        if self.process is None:
            raise RuntimeError("session has not been started")
        if self._events_consumed:
            raise RuntimeError("Pi RPC event stream can only be consumed once")
        self._events_consumed = True
        initial_prompt = _client.call("session.initial_prompt", {
            "prompt": self.adapter._prompt_text(self._task),
            "resume": bool(self.context.resume_session_id),
            "pending": [{"type": item.type, "data": item.data} for item in self._pending_observations],
        })
        self._pending_observations.clear()
        self._prompt_sent = True
        self.phase.transition(SessionPhase.PROMPTING)
        for command in _client.call("commands.initial", {"prompt": initial_prompt}):
            await self._send_command(command)
        assert self.process.stdout is not None
        startup_records = list(self._startup_records)
        self._startup_records.clear()
        while self.process.returncode is None:
            for event in self._consume_agent_events():
                yield event
            decision = _client.call("rpc.deadline", {
                "wall_time": self._task.budgets.wall_time,
                "grace_seconds": FINALIZE_GRACE_SECONDS,
                "started": self._started, "now": time.monotonic(),
                "usage_remaining": self.usage.remaining(),
                "usage_dimension": self.usage.dimension,
            })
            remaining = float(decision["remaining"])
            if remaining <= 0:
                await self._expire_budget(decision["stop"])
                break
            try:
                line = startup_records.pop(0) if startup_records else await asyncio.wait_for(
                    self.process.stdout.readline(), timeout=min(remaining, 0.1)
                )
            except TimeoutError:
                # The loop top re-checks the deadline every pass.
                self._consume_gateway_events()
                if not self._budget_exceeded:
                    continue
                await self._kill_container()
                break
            self._consume_gateway_events()
            if self._budget_exceeded:
                await self._kill_container()
                break
            if not line:
                break
            self._rpc_line += 1
            raw = line.decode("utf-8", errors="replace")
            self._capture_log(self.raw_path, line)
            normalized = self._normalize_pi_record(raw.rstrip("\r\n"))
            line_plan = _client.call("rpc.line_events", {
                "line": raw, "normalized": [[kind, data] for kind, data in normalized],
                "rpc_epoch": self._rpc_epoch, "rpc_line": self._rpc_line,
            })
            if line_plan["session_id"] is not None:
                self._pi_session_id = str(line_plan["session_id"])
            for spec in line_plan["events"]:
                event = AgentEvent(**spec)
                self._persist_event(event)
                self._account(event)
                self.adapter.trace.emit(event.type, actor="agent", data=event.data)
                if event.type == "pi.agent_settled":
                    self._settled = True
                    self.phase.transition(SessionPhase.SETTLED)
                yield event
            if self._budget_exceeded:
                await self._kill_container()
                break
            if self._settled:
                break

        for event in self._consume_agent_events():
            yield event
        if not self._settled and not self._timed_out and not self._budget_exceeded:
            self.phase.transition(SessionPhase.CRASHED, returncode=self.process.returncode)
            event = AgentEvent(**_client.call("rpc.crash_event", {
                "returncode": self.process.returncode,
                "rpc_epoch": self._rpc_epoch, "rpc_line": self._rpc_line,
            }))
            self._persist_event(event)
            yield event

    async def _expire_budget(self, stop: dict[str, Any]) -> None:
        if stop["kind"] == "usage":
            # The crossing was traced when the ceiling was reached.
            self._budget_exceeded = stop["dimension"]
        else:
            self._timed_out = True
            self.adapter.trace.emit("budget.exceeded", data=stop["trace_data"])
        await self._kill_container()

    async def observe(self, observation: AgentObservation) -> None:
        self._feedback_offset = await asyncio.to_thread(
            append_feedback, self.feedback_path, feedback_record(observation)
        )
        plan = _client.call("commands.observe", {
            "observation_type": observation.type, "data": observation.data,
            "settled": bool(self._settled), "prompt_sent": bool(self._prompt_sent),
            "closed": bool(self._closed), "steer_types": sorted(self._STEER_TYPES),
        })
        action = plan["action"]
        if action == "pending":
            self._pending_observations.append(observation)
        elif action != "ignore":
            try:
                await self._send_command(plan["command"])
                if action == "steer_prompt":
                    # Prompt starts the next turn; steer is for active turns.
                    self._settled = False
                    self.phase.transition(SessionPhase.PROMPTING, cause="steer_prompt")
            except (BrokenPipeError, ConnectionResetError, RuntimeError) as exc:
                self.adapter.trace.emit(
                    "agent.rpc.steer_failed", actor="harness",
                    data={"observation_type": observation.type, "error_type": type(exc).__name__},
                )

    async def checkpoint(self) -> AgentCheckpoint:
        return AgentCheckpoint(
            id=f"pi-rpc-{self.container_name}-{self._rpc_line}",
            event_offset=self._event_offset,
            feedback_offset=self._feedback_offset,
            session_id=self._pi_session_id,
            gateway_event_offset=self._gateway_event_offset,
        )

    @property
    def usage_metrics(self) -> dict[str, int | float]:
        return self._metrics.as_dict()

    async def close(self, reason: str) -> None:
        if self._closed:
            return
        self._closed = True
        self.phase.transition(SessionPhase.CLOSED, reason=reason)
        await asyncio.to_thread(append_control, self.control_path, control_record(reason))
        await self._kill_container()

    async def result(self) -> AgentResult:
        if self.process is None:
            raise RuntimeError("session has not been started")
        if self.process.returncode is None and not self._closed:
            await self._kill_container()
            self._closed = True
            self.phase.transition(SessionPhase.CLOSED, reason="result_drain")
        if self.process.stdin is not None and not self.process.stdin.is_closing():
            self.process.stdin.close()
        drain_task = asyncio.create_task(self._drain_stdout())
        try:
            returncode = await asyncio.wait_for(self.process.wait(), timeout=15)
        except TimeoutError:
            await self._kill_container()
            try:
                returncode = await asyncio.wait_for(self.process.wait(), timeout=5)
            except TimeoutError:
                returncode = -1
        drains = [drain_task] + ([self._stderr_task] if self._stderr_task is not None else [])
        try:
            await asyncio.wait_for(asyncio.gather(*drains), timeout=5)
        except TimeoutError:
            self.adapter.trace.emit("agent.log_drain_timeout")
        await asyncio.to_thread(
            subprocess.run, ["docker", "rm", "-f", self.container_name],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False,
        )
        result = AgentResult(
            returncode, self._timed_out, self._budget_exceeded,
            self._read_log(self.raw_path), self._read_log(self.stderr_path), self._metrics,
        )
        self.adapter.trace.emit(
            "agent.finished", actor="agent",
            data=_client.call("result.trace_data", {
                "returncode": result.returncode, "timed_out": result.timed_out,
                "budget_exceeded": result.budget_exceeded,
                "metrics": result.metrics.as_dict(),
            }),
        )
        return result

    def _persist_event(self, event: AgentEvent) -> None:
        encoded = _client.call("json.encode_line", {
            "value": {"type": event.type, "data": event.data, "event_id": event.event_id},
        })
        with open_regular_file(self.event_path, "a") as handle:
            handle.write(encoded)
            handle.flush()
            self._event_offset = handle.tell()

    def _consume_agent_events(self) -> list[AgentEvent]:
        """Read untrusted typed solver events, buffering partial trailing lines."""
        events: list[AgentEvent] = []
        try:
            size = self.agent_event_path.stat().st_size
        except OSError:
            return events
        if size < self._agent_event_offset:
            self._agent_event_offset = 0
            self._agent_event_remainder = ""
            self.adapter.trace.emit(
                "agent.events.reset", actor="harness",
                data={"reason": "file_truncated_or_replaced"},
            )
        try:
            with open_regular_file(self.agent_event_path, "r", errors="replace") as handle:
                handle.seek(self._agent_event_offset)
                chunk = handle.read(MAX_AGENT_EVENT_CHUNK_BYTES)
                self._agent_event_offset = handle.tell()
        except OSError:
            return events
        if not chunk:
            return events
        result = _client.call("agent_events.process", {
            "chunk": chunk, "remainder": self._agent_event_remainder,
            "line_number": self._agent_event_line,
            "max_line_bytes": MAX_AGENT_EVENT_LINE_BYTES,
        })
        self._agent_event_remainder = str(result["remainder"])
        self._agent_event_line = int(result["line_number"])
        for item in result["events"]:
            event = AgentEvent(**item)
            self._persist_event(event)
            events.append(event)
        return events

    def _agent_event_error(self, message: str, *, line: str) -> AgentEvent:
        event = AgentEvent(**(_client.call(
            "agent_events.error_event",
            {"line_number": self._agent_event_line, "message": message, "line": line},
        )))
        self._persist_event(event)
        return event

    async def _send_command(self, command: dict[str, Any]) -> None:
        if self.process is None or self.process.stdin is None or self.process.stdin.is_closing():
            return
        line = _client.call("json.encode_line", {"value": command})
        async with self._write_lock:
            self.process.stdin.write(line.encode("utf-8"))
            await self.process.stdin.drain()

    @staticmethod
    def _format_observation(observation: AgentObservation) -> str:
        return str(_client.call(
            "observation.format", {"type": observation.type, "data": observation.data},
        ))

    def _account(self, event: AgentEvent) -> None:
        if charge_usage_event(self._metrics, event.type, event.data):
            # Usage ceiling crossings are soft: trace once and arm the grace window.
            self.usage.observe(self._metrics, self._task.budgets, self.adapter.trace)
            return
        self._telemetry_invalid = str(_client.call(
            "account.telemetry_reason", {"event_type": event.type}
        ))
        _logger.warning("agent telemetry error reason=%s", self._telemetry_invalid)
        self.adapter.trace.emit(
            "agent.telemetry_error", data={"message": self._telemetry_invalid},
        )

    def _consume_gateway_events(self) -> None:
        if self.gateway_usage_path is None:
            return
        try:
            with open_regular_file(self.gateway_usage_path, "rb") as handle:
                handle.seek(0, os.SEEK_END)
                if self._gateway_event_offset > handle.tell():
                    self._invalid_gateway_telemetry("gateway usage cursor is ahead of its log")
                    return
                handle.seek(self._gateway_event_offset)
                while line := handle.readline(8 * 1024 * 1024 + 1):
                    if len(line) > 8 * 1024 * 1024:
                        self._invalid_gateway_telemetry("gateway usage record exceeded size limit")
                        return
                    if not line.endswith(b"\n"):
                        return
                    self._gateway_event_offset = handle.tell()
                    self._consume_gateway_event_line(line)
                    if self._budget_exceeded:
                        return
        except FileNotFoundError:
            if self._gateway_event_offset:
                self._invalid_gateway_telemetry("gateway usage log is missing at the saved cursor")

    def _consume_gateway_event_line(self, line: bytes) -> None:
        encoded = base64.b64encode(line).decode("ascii")
        plan = _client.call("gateway.parse_line", {"line_b64": encoded})
        action = plan["action"]
        if action == "event":
            event = AgentEvent(
                type=plan["event_type"],
                data=plan["data"],
                event_id=f"gateway:{self._gateway_event_offset}",
            )
            self._account(event)
            self.adapter.trace.emit(event.type, actor="gateway", data=event.data)
        elif action == "usage_missing":
            self.adapter.trace.emit("model.usage_missing", actor="gateway")
            self._invalid_gateway_telemetry(plan["reason"])
        elif action == "invalid":
            self._invalid_gateway_telemetry(plan["reason"])

    def _invalid_gateway_telemetry(self, reason: str) -> None:
        self._telemetry_invalid = reason
        _logger.warning("gateway telemetry error reason=%s", reason)
        self.adapter.trace.emit("agent.telemetry_error", data={"message": reason})

    async def _kill_container(self) -> None:
        await asyncio.to_thread(
            subprocess.run, ["docker", "kill", self.container_name],
            stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, check=False,
        )

    async def _drain_stdout(self) -> None:
        if self.process is None or self.process.stdout is None:
            return
        while line := await self.process.stdout.readline():
            self._capture_log(self.raw_path, line)

    async def _drain_stderr(self) -> None:
        assert self.process is not None
        if self.process.stderr is not None:
            while chunk := await self.process.stderr.read(64 * 1024):
                self._capture_log(self.stderr_path, chunk)

    def _capture_log(self, path: Path, chunk: bytes) -> None:
        if path in self._stopped_logs:
            return
        try:
            with open_regular_file(path, "ab") as output:
                plan = _client.call("log.capture_plan", {
                    "file_size": output.tell(), "chunk_length": len(chunk),
                    "max_bytes": MAX_SESSION_LOG_BYTES,
                })
                output.write(chunk[: plan["write_bytes"]])
        except OSError:
            self.adapter.trace.emit("agent.log_unavailable", data={"file": path.name})
        else:
            if not plan["truncated"]:
                return
            self.adapter.trace.emit(
                "agent.log_truncated", data={"file": path.name, "limit_bytes": MAX_SESSION_LOG_BYTES}
            )
        self._stopped_logs.add(path)

    @staticmethod
    def _read_log(path: Path) -> str:
        try:
            return read_regular_text_prefix(path, max_bytes=MAX_SESSION_LOG_BYTES)
        except OSError:
            return ""


class ContainerPiAdapter(PiAdapter):
    """Run Pi inside a restricted Docker container while reusing Pi JSON parsing."""

    def __init__(
        self, spec: AgentSpec, *, trace: TraceRecorder,
        include_solver_protocol: bool = True,
        extra_mounts: Sequence[tuple[Path, str]] = (),
        workdir: str = "/run/harness",
    ) -> None:
        if shutil.which("docker") is None:
            raise AgentError("docker executable was not found")
        _client.call(
            "adapter.validate_spec",
            {"has_pi": spec.pi is not None, "has_image": bool(spec.image)},
        )
        self.spec = spec
        self.pi = spec.pi
        self.trace = trace
        self.include_solver_protocol = include_solver_protocol
        self.extra_mounts = tuple(extra_mounts)
        self.workdir = workdir
        self._tool_started: dict[str, float] = {}

    @staticmethod
    def _docker(
        command: list[str], *, cwd: Path, check: bool = True,
    ) -> subprocess.CompletedProcess[str]:
        result = subprocess.run(
            command, cwd=cwd, capture_output=True, text=True, timeout=30, check=False,
        )
        if check and result.returncode != 0:
            raise AgentError(f"{' '.join(command[:3])} failed: {result.stderr.strip()}")
        return result

    def _container_command(
        self, task: TaskSpec, *, task_dir: Path, run_dir: Path,
        container_name: str, network: str,
        environment_project: str | None, seed: int,
        gateway_url: str | None, gateway_token: str | None,
        host_gateway: bool, agent_session_id: str | None = None,
        agent_task_dir: Path | None = None,
        shared_findings_dir: Path | None = None,
    ) -> list[str]:
        command = self._command(
            task, gateway_enabled=bool(gateway_url and gateway_token),
            session_id=agent_session_id,
        )
        plan = _client.call("adapter.container_plan", {
            "offline": bool(self.pi.offline), "network_profile": self.spec.network_profile,
            "env_keys": list(self.spec.env),
            "env_passthrough": list(self.pi.env_passthrough),
            "cap_add": list(self.pi.cap_add),
            "image": str(self.spec.image), "command": command,
        })
        plan.update(
            spec=self.spec, task=task, task_dir=task_dir, run_dir=run_dir,
            container_name=container_name, network=network, seed=seed,
            environment_project=environment_project, gateway_url=gateway_url,
            gateway_token=gateway_token, host_gateway=host_gateway,
            agent_task_dir=agent_task_dir, shared_findings_dir=shared_findings_dir,
            extra_mounts=self.extra_mounts, workdir=self.workdir,
            limits=ContainerLimits(**plan["limits"]),
            reserved_env_names=frozenset(plan["reserved_env_names"]),
        )
        return build_container_command(**plan)

    @property
    def capabilities(self) -> AgentCapabilities:
        return RPC_AGENT_CAPABILITIES

    async def start_session(self, context: AgentRunContext) -> ContainerPiRpcSession:
        return await ContainerPiRpcSession.start(self, context=context)
