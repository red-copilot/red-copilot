"""Container Pi RPC session adapter over the TypeScript engine."""

from __future__ import annotations
import asyncio, base64, logging, os, shutil, subprocess, time  # noqa: E401
from collections.abc import AsyncIterator, Sequence
from pathlib import Path
from typing import Any  # noqa: E702
from .agent import (
    AgentError,
    AgentResult,
    AgentRunContext,
    ContainerLimits,
    build_container_command,
)
from .agent_workspace import prepare_agent_task_view
from .budget import FINALIZE_GRACE_SECONDS, UsageCeiling, UsageMetrics, charge_usage_event  # noqa: E702
from .models import AgentSpec, TaskSpec
from .pi_adapter import PiAdapter  # noqa: E702
from .secureio import open_beneath, open_regular_file, read_regular_text_prefix
from .session import (
    RPC_AGENT_CAPABILITIES,
    AgentCapabilities,
    AgentCheckpoint,
    AgentEvent,
    AgentObservation,
    SessionPhase,
    SessionPhaseTracker,
    append_control,
    append_feedback,
    control_record,
    feedback_record,
)
from .trace import TraceRecorder
from .ts_runtime import RpcClient  # noqa: E702

_logger = logging.getLogger(__name__)
_ENGINE = Path(__file__).resolve().with_name("pi_container") / "engine.mjs"
_client = RpcClient(_ENGINE, label="Pi container", errors={"AgentError": AgentError})  # noqa: E702


def _call(op: str, /, **args: Any) -> Any:
    return _client.call(op, args)  # noqa: E704


RPC_RESUME_HANDSHAKE_TIMEOUT = 15.0
RPC_FRESH_HANDSHAKE_TIMEOUT = 1.0
MAX_AGENT_EVENT_CHUNK_BYTES = 1024 * 1024
MAX_AGENT_EVENT_LINE_BYTES = 256 * 1024
MAX_SESSION_LOG_BYTES = 16 * 1024 * 1024  # noqa: E702


def _container_name(run_dir: Path) -> str:
    """Stable per-run container name derived from the resolved run directory path."""
    return str(_call("container.name", resolved_path=str(run_dir.resolve())))  # noqa: E702, E704


class ContainerPiRpcSession:
    """Interactive Pi RPC session with Harness-controlled stdin steering."""

    _STEER_TYPES = frozenset(
        {
            "solver.verification",
            "aci.feedback",
            "benchmark.feedback",
            "solver.finalize",
            "solver.submission_due",
            "solver.context_restart",
            "solver.hint",
        }
    )

    def __init__(self, adapter: ContainerPiAdapter, *, context: AgentRunContext) -> None:
        self.adapter, self.context = adapter, context
        self.run_dir = Path(context.run_dir)
        state = _call(
            "session.initialize",
            resolved_run_dir=str(self.run_dir.resolve()),
            gateway_usage_path=str(context.gateway_usage_path)
            if context.gateway_usage_path
            else None,
            resume_gateway_event_offset=context.resume_gateway_event_offset,
            gateway_enabled=bool(context.gateway_url and context.gateway_token),
        )
        self.container_name = str(state["container_name"])
        usage_path = state["gateway_usage_path"]
        self.gateway_usage_path = None if usage_path is None else Path(str(usage_path))
        self.__dict__.update(state["fields"])  # noqa: E702
        for attr, name in state["paths"].items():
            setattr(self, f"{attr}_path", self.run_dir / name)  # noqa: E701
        self.process: asyncio.subprocess.Process | None = None
        self._stderr_task: asyncio.Task[None] | None = None
        self._stopped_logs: set[Path] = set()
        self._write_lock = asyncio.Lock()
        self._pending_observations: list[AgentObservation] = []
        self.usage, self._metrics, self._task = UsageCeiling(), UsageMetrics(), context.task
        self.phase = SessionPhaseTracker(trace=adapter.trace)  # noqa: E702

    capabilities: AgentCapabilities = property(lambda self: RPC_AGENT_CAPABILITIES)

    @classmethod
    async def start(
        cls, adapter: ContainerPiAdapter, *, context: AgentRunContext
    ) -> ContainerPiRpcSession:
        session = cls(adapter, context=context)
        try:
            await session._start()  # noqa: E701
        except BaseException:
            if session._stderr_task is not None:
                session._stderr_task.cancel()
                await asyncio.gather(session._stderr_task, return_exceptions=True)  # noqa: E701, E702
            process = session.process
            if process is not None:
                try:
                    if process.stdin is not None and not process.stdin.is_closing():
                        process.stdin.close()
                except OSError:
                    pass
                if process.returncode is None:
                    try:
                        process.terminate()
                    except ProcessLookupError:
                        pass
                    try:
                        await asyncio.wait_for(process.wait(), timeout=5)
                    except TimeoutError:
                        try:
                            process.kill()
                        except ProcessLookupError:
                            pass
                        try:
                            await asyncio.wait_for(process.wait(), timeout=5)
                        except (TimeoutError, OSError):
                            pass
                for stream in (process.stdout, process.stderr):
                    try:
                        if stream is not None:
                            stream.feed_eof()
                    except Exception:  # noqa: BLE001
                        pass
                transport = getattr(process, "_transport", None)
                try:
                    if transport is not None:
                        transport.close()
                except Exception:  # noqa: BLE001
                    pass
            await asyncio.to_thread(
                subprocess.run,
                ["docker", "rm", "-f", session.container_name],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                check=False,
            )
            raise  # noqa: E702
        return session

    async def _start(self) -> None:
        from .network_policy import enforced_network

        context, task = self.context, self.context.task
        task_dir = Path(context.task_dir)
        agent_task_dir = context.agent_task_dir or prepare_agent_task_view(
            task_dir=task_dir,
            run_root=self.run_dir.parent,
            verifier_entrypoint=task.verification.entrypoint,
        )
        await (
            self._guard_existing_resume_container(task_dir)
            if context.resume_session_id
            else self._clear_previous_container(task_dir)
        )
        gateway_enabled = bool(context.gateway_url and context.gateway_token)
        enforced = enforced_network(
            self.adapter.spec,
            environment_network=context.environment_network,
            gateway_enabled=gateway_enabled,
        )
        plan = _call(
            "session.start_plan",
            container_name=self.container_name,
            spec=self.adapter.spec.model_dump(),
            pi=self.adapter.pi.model_dump(),
            environment_network=context.environment_network,
            gateway_enabled=gateway_enabled,
            gateway_url=context.gateway_url,
            gateway_token=context.gateway_token,
            enforced_primary=None if enforced is None else enforced.primary,
            environment_project=context.environment_project,
            seed=context.seed,
            resume_session_id=context.resume_session_id,
            shared_findings_dir=None
            if context.shared_findings_dir is None
            else str(context.shared_findings_dir),
            resume_timeout=RPC_RESUME_HANDSHAKE_TIMEOUT,
            fresh_timeout=RPC_FRESH_HANDSHAKE_TIMEOUT,
        )  # noqa: E702
        for name, mode in plan["workspace_files"]:
            with open_beneath(self.run_dir, Path(str(name)), str(mode)):
                pass  # noqa: E701
        for name in plan["directories"]:
            (self.run_dir / str(name)).mkdir(parents=True, exist_ok=True)  # noqa: E701
        self.adapter._prepare_agent_dir(
            run_dir=self.run_dir,
            gateway_url=plan["gateway_url"],
            gateway_token=context.gateway_token,
        )
        create_command = self.adapter._container_command(
            task,
            task_dir=task_dir,
            run_dir=self.run_dir,
            agent_task_dir=agent_task_dir,
            **plan["container_command"],
        )
        self.adapter.trace.emit("agent.started", actor="agent", data=plan["trace_data"])
        await asyncio.to_thread(self.adapter._docker, create_command, cwd=task_dir)
        self.process = await asyncio.create_subprocess_exec(
            *plan["start_argv"],
            cwd=task_dir,
            stdin=asyncio.subprocess.PIPE,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            start_new_session=True,
            limit=64 * 1024 * 1024,
        )
        self._stderr_task = asyncio.create_task(self._drain_stderr())
        self._started = time.monotonic()
        await self._wait_for_session_identity(
            timeout=plan["handshake"]["timeout"], required=bool(plan["handshake"]["required"])
        )
        self.phase.transition(
            SessionPhase.STARTED,
            resumed=bool(context.resume_session_id),
            session_id=self._pi_session_id,
        )  # noqa: E702

    async def _wait_for_session_identity(self, *, timeout: float, required: bool) -> None:
        if self.process is None or self.process.stdout is None:
            raise RuntimeError("Pi RPC process has no stdout")  # noqa: E701
        try:
            while True:
                line = await asyncio.wait_for(self.process.stdout.readline(), timeout=timeout)
                if not line:
                    return (
                        (_ for _ in ()).throw(
                            AgentError("Pi RPC exited before reporting its session ID")
                        )
                        if required
                        else None
                    )  # noqa: E701
                self._startup_records.append(line)
                try:
                    raw = line.decode("utf-8")  # noqa: E701
                except UnicodeDecodeError:
                    continue  # noqa: E701
                if (
                    result := _call(
                        "session.identity", line=raw, requested_id=self.context.resume_session_id
                    )
                ) is not None:
                    self._pi_session_id = str(result)
                    return  # noqa: E701, E702
        except TimeoutError as exc:
            if required:
                raise AgentError("Pi RPC did not report a session ID during startup") from exc  # noqa: E701

    async def _inspect_prior_container(self, task_dir: Path, *, mode: str) -> str:
        inspect = await asyncio.to_thread(
            self.adapter._docker,
            ["docker", "inspect", "--format", "{{.State.Running}}", self.container_name],
            cwd=task_dir,
            check=False,
        )
        return str(
            _call(
                "container.inspect_decision",
                mode=mode,
                returncode=inspect.returncode,
                stdout=inspect.stdout,
                stderr=inspect.stderr,
            )
        )  # noqa: E702, E704

    async def _remove_prior_container(self, task_dir: Path) -> None:
        await asyncio.to_thread(
            self.adapter._docker,
            ["docker", "rm", "-f", self.container_name],
            cwd=task_dir,
            check=False,
        )  # noqa: E704

    async def _guard_existing_resume_container(self, task_dir: Path) -> None:
        if await self._inspect_prior_container(task_dir, mode="resume") == "remove":
            await self._remove_prior_container(task_dir)  # noqa: E701

    async def _clear_previous_container(self, task_dir: Path) -> None:
        if await self._inspect_prior_container(task_dir, mode="clear") == "remove":
            await self._remove_prior_container(task_dir)  # noqa: E701

    def _normalize_pi_record(self, raw: str) -> list[tuple[str, dict[str, Any]]]:
        return self.adapter._normalize_line(raw, account_model=not self._gateway_enabled)  # noqa: E704

    async def events(self) -> AsyncIterator[AgentEvent]:
        if self.process is None or self._events_consumed:
            raise RuntimeError(
                "session has not been started"
                if self.process is None
                else "Pi RPC event stream can only be consumed once"
            )  # noqa: E701
        prompt = _call(
            "session.initial_prompt",
            prompt=self.adapter._prompt_text(self._task),
            resume=bool(self.context.resume_session_id),
            pending=[{"type": item.type, "data": item.data} for item in self._pending_observations],
        )
        self._events_consumed = True
        self._pending_observations.clear()
        self._prompt_sent = True
        self.phase.transition(SessionPhase.PROMPTING)  # noqa: E702
        for command in _call("commands.initial", prompt=prompt):
            await self._send_command(command)  # noqa: E701
        assert self.process.stdout is not None
        startup_records, self._startup_records = list(self._startup_records), []  # noqa: E702
        while self.process.returncode is None:
            for event in self._consume_agent_events():
                yield event  # noqa: E701
            decision = _call(
                "rpc.deadline",
                wall_time=self._task.budgets.wall_time,
                grace_seconds=FINALIZE_GRACE_SECONDS,
                started=self._started,
                now=time.monotonic(),
                usage_remaining=self.usage.remaining(),
                usage_dimension=self.usage.dimension,
            )
            remaining = float(decision["remaining"])  # noqa: E702
            if remaining <= 0:
                await self._expire_budget(decision["stop"])
                break  # noqa: E701, E702
            try:
                line = (
                    startup_records.pop(0)
                    if startup_records
                    else await asyncio.wait_for(
                        self.process.stdout.readline(), timeout=min(remaining, 0.1)
                    )
                )  # noqa: E701
            except TimeoutError:
                self._consume_gateway_events()
                if not self._budget_exceeded:
                    continue  # noqa: E701
                await self._kill_container()
                break  # noqa: E702
            self._consume_gateway_events()
            if self._budget_exceeded:
                await self._kill_container()
                break  # noqa: E701, E702
            if not line:
                break  # noqa: E701
            self._rpc_line += 1
            raw = line.decode("utf-8", errors="replace")
            self._capture_log(self.raw_path, line)
            normalized = self._normalize_pi_record(raw.rstrip("\r\n"))  # noqa: E702
            line_plan = _call(
                "rpc.line_events",
                line=raw,
                normalized=[[kind, data] for kind, data in normalized],
                rpc_epoch=self._rpc_epoch,
                rpc_line=self._rpc_line,
            )
            if line_plan["session_id"] is not None:
                self._pi_session_id = str(line_plan["session_id"])  # noqa: E701
            for spec in line_plan["events"]:
                event = AgentEvent(**spec)
                self._persist_event(event)
                self._account(event)
                self.adapter.trace.emit(event.type, actor="agent", data=event.data)  # noqa: E702
                if event.type == "pi.agent_settled":
                    self._settled = True
                    self.phase.transition(SessionPhase.SETTLED)  # noqa: E701, E702
                yield event
            if self._budget_exceeded:
                await self._kill_container()
                break  # noqa: E701, E702
            if self._settled:
                break  # noqa: E701
        for event in self._consume_agent_events():
            yield event  # noqa: E701
        finish = _call(
            "rpc.finish_plan",
            settled=bool(self._settled),
            timed_out=bool(self._timed_out),
            budget_exceeded=self._budget_exceeded,
            returncode=self.process.returncode,
            rpc_epoch=self._rpc_epoch,
            rpc_line=self._rpc_line,
        )
        if finish["crashed"]:
            self.phase.transition(SessionPhase.CRASHED, returncode=self.process.returncode)
            event = AgentEvent(**finish["event"])
            self._persist_event(event)
            yield event  # noqa: E701, E702

    async def _expire_budget(self, stop: dict[str, Any]) -> None:
        self._budget_exceeded, self._timed_out = (
            (stop["dimension"], self._timed_out)
            if stop["kind"] == "usage"
            else (self._budget_exceeded, True)
        )
        stop["kind"] != "usage" and self.adapter.trace.emit(
            "budget.exceeded", data=stop["trace_data"]
        )
        await self._kill_container()  # noqa: E702

    async def observe(self, observation: AgentObservation) -> None:
        self._feedback_offset = await asyncio.to_thread(
            append_feedback, self.feedback_path, feedback_record(observation)
        )
        plan = _call(
            "commands.observe",
            observation_type=observation.type,
            data=observation.data,
            settled=bool(self._settled),
            prompt_sent=bool(self._prompt_sent),
            closed=bool(self._closed),
            steer_types=sorted(self._STEER_TYPES),
        )
        action = plan["action"]  # noqa: E702
        if action == "pending":
            self._pending_observations.append(observation)
            return  # noqa: E701, E702
        if action == "ignore":
            return  # noqa: E701
        try:
            await self._send_command(plan["command"])  # noqa: E701
        except (BrokenPipeError, ConnectionResetError, RuntimeError) as exc:
            self.adapter.trace.emit(
                "agent.rpc.steer_failed",
                actor="harness",
                data={"observation_type": observation.type, "error_type": type(exc).__name__},
            )
            return  # noqa: E701, E702
        if action == "steer_prompt":
            self._settled = False
            self.phase.transition(SessionPhase.PROMPTING, cause="steer_prompt")  # noqa: E701, E702

    async def checkpoint(self) -> AgentCheckpoint:
        return AgentCheckpoint(
            **_call(
                "checkpoint.plan",
                container_name=self.container_name,
                rpc_line=self._rpc_line,
                event_offset=self._event_offset,
                feedback_offset=self._feedback_offset,
                session_id=self._pi_session_id,
                gateway_event_offset=self._gateway_event_offset,
            )
        )  # noqa: E704

    usage_metrics = property(lambda self: self._metrics.as_dict())

    async def close(self, reason: str) -> None:
        if self._closed:
            return  # noqa: E701
        self._closed = True
        self.phase.transition(SessionPhase.CLOSED, reason=reason)
        await asyncio.to_thread(append_control, self.control_path, control_record(reason))
        await self._kill_container()  # noqa: E702

    async def result(self) -> AgentResult:
        if self.process is None:
            raise RuntimeError("session has not been started")  # noqa: E701
        if self.process.returncode is None and not self._closed:
            await self._kill_container()
            self._closed = True
            self.phase.transition(SessionPhase.CLOSED, reason="result_drain")  # noqa: E701, E702
        if self.process.stdin is not None and not self.process.stdin.is_closing():
            self.process.stdin.close()  # noqa: E701
        drain_task = asyncio.create_task(self._drain_stdout())
        try:
            returncode = await asyncio.wait_for(self.process.wait(), timeout=15)  # noqa: E701
        except TimeoutError:
            await self._kill_container()
            try:
                returncode = await asyncio.wait_for(self.process.wait(), timeout=5)  # noqa: E701
            except TimeoutError:
                returncode = -1  # noqa: E701
        drains = [drain_task] + ([self._stderr_task] if self._stderr_task is not None else [])
        try:
            await asyncio.wait_for(asyncio.gather(*drains), timeout=5)  # noqa: E701
        except TimeoutError:
            self.adapter.trace.emit("agent.log_drain_timeout")  # noqa: E701
        await asyncio.to_thread(
            subprocess.run,
            ["docker", "rm", "-f", self.container_name],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            check=False,
        )
        result = AgentResult(
            returncode,
            self._timed_out,
            self._budget_exceeded,
            self._read_log(self.raw_path),
            self._read_log(self.stderr_path),
            self._metrics,
        )
        self.adapter.trace.emit(
            "agent.finished",
            actor="agent",
            data=_call(
                "result.trace_data",
                returncode=result.returncode,
                timed_out=result.timed_out,
                budget_exceeded=result.budget_exceeded,
                metrics=result.metrics.as_dict(),
            ),
        )
        return result  # noqa: E702

    def _persist_event(self, event: AgentEvent) -> None:
        with open_regular_file(self.event_path, "a") as handle:
            encoded = _call(
                "json.encode_line",
                value={"type": event.type, "data": event.data, "event_id": event.event_id},
            )
            handle.write(encoded)
            handle.flush()
            self._event_offset = handle.tell()  # noqa: E701, E702

    def _consume_agent_events(self) -> list[AgentEvent]:
        try:
            size = self.agent_event_path.stat().st_size  # noqa: E701
        except OSError:
            return []  # noqa: E701
        if size < self._agent_event_offset:
            self._agent_event_offset, self._agent_event_remainder = 0, ""
            self.adapter.trace.emit(
                "agent.events.reset", actor="harness", data={"reason": "file_truncated_or_replaced"}
            )  # noqa: E701, E702
        try:
            with open_regular_file(self.agent_event_path, "r", errors="replace") as handle:
                handle.seek(self._agent_event_offset)
                chunk = handle.read(MAX_AGENT_EVENT_CHUNK_BYTES)
                self._agent_event_offset = handle.tell()  # noqa: E701, E702
        except OSError:
            return []  # noqa: E701
        if not chunk:
            return []  # noqa: E701
        result = _call(
            "agent_events.process",
            chunk=chunk,
            remainder=self._agent_event_remainder,
            line_number=self._agent_event_line,
            max_line_bytes=MAX_AGENT_EVENT_LINE_BYTES,
        )
        self._agent_event_remainder, self._agent_event_line = (
            str(result["remainder"]),
            int(result["line_number"]),
        )
        events: list[AgentEvent] = []  # noqa: E702
        for item in result["events"]:
            event = AgentEvent(**item)
            self._persist_event(event)
            events.append(event)  # noqa: E701, E702
        return events

    async def _send_command(self, command: dict[str, Any]) -> None:
        if (
            stdin := None if self.process is None else self.process.stdin
        ) is None or stdin.is_closing():
            return  # noqa: E701
        async with self._write_lock:
            stdin.write(_call("json.encode_line", value=command).encode("utf-8"))
            await stdin.drain()  # noqa: E701, E702

    def _account(self, event: AgentEvent) -> None:
        if charge_usage_event(self._metrics, event.type, event.data):
            self.usage.observe(self._metrics, self._task.budgets, self.adapter.trace)
            return  # noqa: E701, E702
        self._telemetry_invalid = str(_call("account.telemetry_reason", event_type=event.type))
        _logger.warning("agent telemetry error reason=%s", self._telemetry_invalid)
        self.adapter.trace.emit("agent.telemetry_error", data={"message": self._telemetry_invalid})  # noqa: E702

    def _consume_gateway_events(self) -> None:
        if self.gateway_usage_path is None:
            return  # noqa: E701
        try:
            with open_regular_file(self.gateway_usage_path, "rb") as handle:
                if self._gateway_event_offset > handle.seek(0, os.SEEK_END):
                    self._invalid_gateway_telemetry("gateway usage cursor is ahead of its log")
                    return  # noqa: E701, E702
                handle.seek(self._gateway_event_offset)
                while line := handle.readline(8 * 1024 * 1024 + 1):
                    if len(line) > 8 * 1024 * 1024:
                        self._invalid_gateway_telemetry("gateway usage record exceeded size limit")
                        return  # noqa: E701, E702
                    if not line.endswith(b"\n"):
                        return  # noqa: E701
                    self._gateway_event_offset = handle.tell()
                    self._consume_gateway_event_line(line)  # noqa: E702
                    if self._budget_exceeded:
                        return  # noqa: E701
        except FileNotFoundError:
            self._gateway_event_offset and self._invalid_gateway_telemetry(
                "gateway usage log is missing at the saved cursor"
            )  # noqa: E701
        except OSError:
            self._invalid_gateway_telemetry("gateway usage log is not a readable regular file")

    def _consume_gateway_event_line(self, line: bytes) -> None:
        plan = _call(
            "gateway.consume_line",
            line_b64=base64.b64encode(line).decode("ascii"),
            offset=getattr(self, "_gateway_event_offset", 0),
        )
        for item in plan["events"]:
            event = AgentEvent(**item)
            self._account(event)
            self.adapter.trace.emit(event.type, actor="gateway", data=event.data)  # noqa: E701, E702
        plan["usage_missing"] and self.adapter.trace.emit("model.usage_missing", actor="gateway")
        plan["reason"] is not None and self._invalid_gateway_telemetry(plan["reason"])  # noqa: E702

    def _invalid_gateway_telemetry(self, reason: str) -> None:
        self._telemetry_invalid = reason
        _logger.warning("gateway telemetry error reason=%s", reason)
        self.adapter.trace.emit("agent.telemetry_error", data={"message": reason})  # noqa: E704, E702

    async def _kill_container(self) -> None:
        await asyncio.to_thread(
            subprocess.run,
            ["docker", "kill", self.container_name],
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            check=False,
        )  # noqa: E704

    async def _drain_stdout(self) -> None:
        if self.process is None or self.process.stdout is None:
            return  # noqa: E701
        while line := await self.process.stdout.readline():
            self._capture_log(self.raw_path, line)  # noqa: E701

    async def _drain_stderr(self) -> None:
        assert self.process is not None
        while self.process.stderr is not None and (
            chunk := await self.process.stderr.read(64 * 1024)
        ):
            self._capture_log(self.stderr_path, chunk)  # noqa: E701

    def _capture_log(self, path: Path, chunk: bytes) -> None:
        if path in self._stopped_logs:
            return  # noqa: E701
        try:
            with open_regular_file(path, "ab") as output:
                plan = _call(
                    "log.capture_plan",
                    file_size=output.tell(),
                    chunk_length=len(chunk),
                    max_bytes=MAX_SESSION_LOG_BYTES,
                )
                output.write(chunk[: plan["write_bytes"]])  # noqa: E701, E702
        except OSError:
            self.adapter.trace.emit("agent.log_unavailable", data={"file": path.name})
            self._stopped_logs.add(path)
            return  # noqa: E701, E702
        if plan["truncated"]:
            self.adapter.trace.emit(
                "agent.log_truncated",
                data={"file": path.name, "limit_bytes": MAX_SESSION_LOG_BYTES},
            )
            self._stopped_logs.add(path)  # noqa: E701, E702

    @staticmethod
    def _read_log(path: Path) -> str:
        try:
            return read_regular_text_prefix(path, max_bytes=MAX_SESSION_LOG_BYTES)  # noqa: E701
        except OSError:
            return ""  # noqa: E701


class ContainerPiAdapter(PiAdapter):
    """Run Pi inside a restricted Docker container while reusing Pi JSON parsing."""

    def __init__(
        self,
        spec: AgentSpec,
        *,
        trace: TraceRecorder,
        include_solver_protocol: bool = True,
        extra_mounts: Sequence[tuple[Path, str]] = (),
        workdir: str = "/run/harness",
    ) -> None:
        shutil.which("docker") is None and (_ for _ in ()).throw(
            AgentError("docker executable was not found")
        )
        _call("adapter.validate_spec", has_pi=spec.pi is not None, has_image=bool(spec.image))
        self.spec, self.pi, self.trace = spec, spec.pi, trace
        self.include_solver_protocol, self.extra_mounts, self.workdir = (
            include_solver_protocol,
            tuple(extra_mounts),
            workdir,
        )
        self._tool_started: dict[str, float] = {}  # noqa: E701, E702, E704

    @staticmethod
    def _docker(
        command: list[str], *, cwd: Path, check: bool = True
    ) -> subprocess.CompletedProcess[str]:
        result = subprocess.run(
            command, cwd=cwd, capture_output=True, text=True, timeout=30, check=False
        )
        return (
            result
            if not (check and result.returncode != 0)
            else (_ for _ in ()).throw(
                AgentError(f"{' '.join(command[:3])} failed: {result.stderr.strip()}")
            )
        )

    def _container_command(
        self,
        task: TaskSpec,
        *,
        task_dir: Path,
        run_dir: Path,
        container_name: str,
        network: str,
        environment_project: str | None,
        seed: int,
        gateway_url: str | None,
        gateway_token: str | None,
        host_gateway: bool,
        agent_session_id: str | None = None,
        agent_task_dir: Path | None = None,
        shared_findings_dir: Path | None = None,
    ) -> list[str]:
        command = self._command(
            task, gateway_enabled=bool(gateway_url and gateway_token), session_id=agent_session_id
        )
        plan = _call(
            "adapter.container_plan",
            offline=bool(self.pi.offline),
            network_profile=self.spec.network_profile,
            env_keys=list(self.spec.env),
            env_passthrough=list(self.pi.env_passthrough),
            cap_add=list(self.pi.cap_add),
            image=str(self.spec.image),
            command=command,
        )
        plan.update(
            spec=self.spec,
            task=task,
            task_dir=task_dir,
            run_dir=run_dir,
            container_name=container_name,
            network=network,
            seed=seed,
            environment_project=environment_project,
            gateway_url=gateway_url,
            gateway_token=gateway_token,
            host_gateway=host_gateway,
            agent_task_dir=agent_task_dir,
            shared_findings_dir=shared_findings_dir,
            extra_mounts=self.extra_mounts,
            workdir=self.workdir,
            limits=ContainerLimits(**plan["limits"]),
            reserved_env_names=frozenset(plan["reserved_env_names"]),
        )
        return build_container_command(**plan)  # noqa: E702, E704

    capabilities: AgentCapabilities = property(lambda self: RPC_AGENT_CAPABILITIES)

    async def start_session(self, context: AgentRunContext) -> ContainerPiRpcSession:
        return await ContainerPiRpcSession.start(self, context=context)  # noqa: E704
