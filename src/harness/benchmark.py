"""Benchmark compatibility adapter over the TypeScript benchmark core.

Temporary compatibility module for the not-yet-migrated async orchestration,
external HTTP/SDK clients and legacy test monkeypatch seams. Decisions and
pure rules move to src/harness/benchmark/*.mts.
"""
from __future__ import annotations

from .ts_runtime import node_executable

import atexit
import subprocess
import threading
from dataclasses import dataclass, field
from typing import Any, Protocol
from pydantic import BaseModel, Field
from .models import ObjectiveSpec
import json
from pathlib import Path
from .secureio import JsonlCursor
from typing import Mapping
import asyncio
import os
import time
import httpx
import base64
import logging
import hashlib
import contextlib
import math
import shutil
import uuid
from collections.abc import Awaitable, Callable, Sequence
from datetime import UTC, datetime
from pydantic import ValidationError
from .agent import AgentResult, AgentRunContext, build_agent_adapter
from .models import AgentSpec, BudgetSpec, TaskSpec
from .secureio import open_beneath
from .session import AgentObservation, AgentSession
from .solver_loop import missing_summary_sections
from .trace import TraceRecorder, sanitize_observability_data
from .verification import ObservationRecord
from .budget import FINALIZE_GRACE_SECONDS, UsageMetrics, enforced_budget_limits
from .progress import ProgressLedger
from .runtime import SolverRuntime, bootstrap_solver
from .runtime.executors import ExecutorSessionPlan, FindingsArchive, fold_session_progress, plan_executor_sessions, prepare_executor_directories, prepare_shared_findings
from .agent_workspace import seed_notes_from_attempt, sync_agent_workspace
from .runtime.checkpoint import persist_control_state, run_action_owner, save_session_checkpoint
from .runtime.evidence import persist_objective_verdict
from .runtime.lifecycle import RunLifecycle, resolve_run_status, settle_with_trace, transition_with_trace
from .runtime.projections import finalize_world_goal, network_result, run_summary, world_result
from .runtime.results import persist_run_result, submission_fraction
from .world import Entity, Failure, Goal, Observation, SQLiteWorldRepository, WorldRepository
import tempfile
from dataclasses import asdict
from .core import CoreLoop, Effects, EventLog, SolverAction, VerdictAuthority
import re
import typing
import typer
from contextlib import asynccontextmanager

_BENCHMARK_ENGINE = Path(__file__).resolve().with_name("benchmark") / "engine.mjs"


class _EngineError(RuntimeError):
    pass


class _Rpc:
    def __init__(self) -> None:
        self._lock = threading.RLock()
        self._process: subprocess.Popen[str] | None = None
        self._next = 0

    def _start(self) -> subprocess.Popen[str]:
        if self._process is not None and self._process.poll() is None:
            return self._process
        node = node_executable()
        if node is None:
            raise _EngineError("Node.js is required for the benchmark core")
        if not _BENCHMARK_ENGINE.is_file():
            raise _EngineError("benchmark engine bundle is missing; run npm run build")
        self._process = subprocess.Popen(
            [node, "--disable-warning=ExperimentalWarning", str(_BENCHMARK_ENGINE)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
            bufsize=1,
        )
        return self._process

    def call(self, op: str, args: dict[str, Any] | None = None) -> Any:
        with self._lock:
            process = self._start()
            assert process.stdin is not None and process.stdout is not None
            self._next += 1
            request = {"id": self._next, "op": op, "args": args or {}}
            try:
                payload = json.dumps(
                    request, ensure_ascii=False, separators=(",", ":"), allow_nan=False
                )
                process.stdin.write(payload + "\n")
                process.stdin.flush()
            except (BrokenPipeError, OSError, ValueError) as exc:
                raise _EngineError("benchmark engine unavailable") from exc
            line = process.stdout.readline()
            if not line:
                raise _EngineError("benchmark engine exited")
            response = json.loads(line)
            if not response.get("ok"):
                error = response.get("error") or {}
                name = str(error.get("name", ""))
                message = str(error.get("message", "benchmark error"))
                if name == "ValueError":
                    raise ValueError(message)
                if name == "RuntimeError":
                    raise RuntimeError(message)
                if name == "FileNotFoundError":
                    raise FileNotFoundError(message)
                if name == "OSError":
                    raise OSError(message)
                raise _EngineError(message)
            return response.get("result")

    def close(self) -> None:
        with self._lock:
            process, self._process = self._process, None
        if process is None:
            return
        try:
            if process.stdin is not None:
                process.stdin.close()
            process.wait(timeout=2)
        except (OSError, subprocess.TimeoutExpired):
            process.kill()


_client = _Rpc()
atexit.register(_client.close)


# --- base.py ---





class BenchmarkCase(BaseModel):
    id: str = Field(min_length=1)
    benchmark: str = Field(min_length=1)
    domain: str = "general"
    difficulty: str | None = None
    metadata: dict[str, Any] = Field(default_factory=dict)


class BenchmarkTarget(BaseModel):
    id: str = Field(min_length=1)
    address: str = Field(min_length=1)
    metadata: dict[str, Any] = Field(default_factory=dict)


class BenchmarkSession(BaseModel):
    id: str = Field(min_length=1)
    benchmark: str = Field(min_length=1)
    case_id: str = Field(min_length=1)
    objective: ObjectiveSpec
    targets: list[BenchmarkTarget] = Field(default_factory=list)
    metadata: dict[str, Any] = Field(default_factory=dict)


class Submission(BaseModel):
    type: str = Field(min_length=1)
    value: str = Field(min_length=1)
    metadata: dict[str, Any] = Field(default_factory=dict)


class SubmissionResult(BaseModel):
    accepted: bool
    score_delta: float = 0.0
    completed: bool = False
    metadata: dict[str, Any] = Field(default_factory=dict)


class EvaluationResult(BaseModel):
    success: bool
    score: float = 0.0
    message: str | None = None
    milestones: dict[str, bool] = Field(default_factory=dict)
    metadata: dict[str, Any] = Field(default_factory=dict)


@dataclass
class AdapterSessionState:
    """Per-session bookkeeping shared by benchmark adapters.

    Adapters keep the provisioned case, every submission result seen so far
    (``evaluate`` aggregates them) and a closed flag so teardown stays
    idempotent. Adapter-specific state (gateway session ids, hint flags) lives
    in ``extras``.
    """

    case: BenchmarkCase
    submissions: list[SubmissionResult] = field(default_factory=list)
    closed: bool = False
    extras: dict[str, Any] = field(default_factory=dict)


class BenchmarkAdapter(Protocol):
    async def discover(self) -> list[BenchmarkCase]: ...

    async def provision(self, case: BenchmarkCase) -> BenchmarkSession: ...

    async def submit(
        self,
        session: BenchmarkSession,
        submission: Submission,
    ) -> SubmissionResult: ...

    async def evaluate(self, session: BenchmarkSession) -> EvaluationResult: ...

    async def teardown(self, session: BenchmarkSession) -> None: ...

# --- protocol.py ---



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

# --- core_session.py ---




TOOL_EFFECT = "tool"
TURN_BOUNDARY = "agent.settled"


@dataclass(frozen=True, slots=True)
class CoreEvent:
    """The subset of an Agent event the core reads."""

    type: str
    data: dict[str, Any]
    event_id: str | None = None


def tool_payload(tool_call_id: str, tool: str | None) -> dict[str, Any]:
    return _client.call(
        "core_session.tool_payload", {"tool_call_id": tool_call_id, "tool": tool}
    )


def tool_action_id(tool_call_id: str, tool: str | None) -> str:
    return _client.call(
        "core_session.tool_action_id", {"tool_call_id": tool_call_id, "tool": tool}
    )


def translate(event: Any) -> CoreEvent | None:
    event_type = str(getattr(event, "type", ""))
    data = getattr(event, "data", None)
    if not event_type or not isinstance(data, Mapping):
        return None
    event_id = getattr(event, "event_id", None)
    result = _client.call(
        "core_session.translate",
        {
            "type": event_type,
            "data": dict(data),
            "event_id": event_id if isinstance(event_id, str) else None,
        },
    )
    if result is None:
        return None
    return CoreEvent(
        str(result["type"]),
        dict(result["data"]),
        result.get("event_id"),
    )


def core_limits(budgets: Any) -> dict[str, float]:
    data = budgets.model_dump() if hasattr(budgets, "model_dump") else dict(budgets or {})
    limits = _client.call("core_session.core_limits", {"budgets": data})
    return {str(key): float(value) for key, value in limits.items()}


# --- arena_client.py ---




ARENA_DEFAULT_BASE_URL = "https://cyber-arena.chaitin.cn"
PRODUCT_PREFIX = "/v1"
SOLVER_PREFIX = "/openapi/v1"
ARENA_SOURCE_HEADER = {"X-Arena-Source": "api"}
DEFAULT_TIMEOUT_SECONDS = 30.0
RATE_LIMIT_RETRY_DELAY_SECONDS = 1.0

# Platform-wide failure kinds: a blind retry cannot clear them.
PLATFORM_FAILURE_AUTH = "auth_failed"
PLATFORM_FAILURE_FORBIDDEN = "forbidden"
PLATFORM_FAILURE_UNREACHABLE = "platform_unreachable"

# Case-local failure kinds the caller acts on.
FAILURE_STATEMENT_HIDDEN = "statement_hidden"
FAILURE_ENVIRONMENT_LIMIT = "environment_limit"
FAILURE_DUPLICATE = "duplicate"
FAILURE_ATTEMPT_CLOSED = "attempt_closed"
FAILURE_RATE_LIMITED = "rate_limited"

_ARENA_TRANSPORT_ERROR_NAMES = frozenset(
    {
        "ConnectError",
        "ConnectTimeout",
        "ReadTimeout",
        "WriteTimeout",
        "PoolTimeout",
        "ReadError",
        "WriteError",
        "RemoteProtocolError",
        "TimeoutException",
        "TransportError",
        "ConnectError",
    }
)


class ArenaError(RuntimeError):
    """Base class for Arena client failures."""


class ArenaPlatformError(ArenaError):
    """A platform-wide failure a blind retry cannot clear."""

    def __init__(self, *, kind: str, detail: str | None = None) -> None:
        self.kind = kind
        self.detail = detail
        super().__init__(f"{kind}: {detail}" if detail else kind)


class ArenaRequestError(ArenaError):
    """A single request failed with a classified, token-free reason."""

    def __init__(
        self,
        *,
        status: int | None,
        kind: str,
        detail: str,
        body: Any = None,
    ) -> None:
        self.status = status
        self.kind = kind
        self.detail = detail
        self.body = body
        super().__init__(f"{kind} ({status}): {detail}")


def _arena_classify_platform_failure(exc: BaseException) -> str | None:
    return _client.call(
        "arena.classify_failure",
        {
            "platform_kind": exc.kind if isinstance(exc, ArenaPlatformError) else None,
            "error_name": type(exc).__name__,
            "timeout_or_connection": isinstance(exc, (TimeoutError, ConnectionError)),
        },
    )


def _body_text(body: Any) -> str:
    return _client.call("arena.body_text", {"body": body})


def _error_kind(status: int, body: Any) -> str:
    return _client.call("arena.error_kind", {"status": status, "body": body})


@dataclass(frozen=True)
class ArenaConfig:
    base_url: str
    token: str
    timeout: float = DEFAULT_TIMEOUT_SECONDS
    source: str = "api"

    def solver_base_url(self) -> str:
        return self.base_url.rstrip("/") + SOLVER_PREFIX


def load_arena_config(
    *,
    token_env: str = "ARENA_TOKEN",
    base_url_env: str = "ARENA_API_URL",
) -> ArenaConfig:
    token = os.environ.get(token_env, "").strip()
    if not token:
        raise ArenaError(f"missing {token_env}")
    base_url = os.environ.get(base_url_env, "").strip() or ARENA_DEFAULT_BASE_URL
    validated = _client.call("arena.validate_base_url", {"base_url": base_url})
    if validated is None:
        raise ArenaError(f"{base_url_env} must be an http(s) URL")
    return ArenaConfig(base_url=str(validated), token=token)


@dataclass
class _SolverAuth:
    """Attempt-scoped credential for the solver API."""

    base_url: str
    token: str = field(repr=False)
    attempt_id: str | None = None


class ArenaClient:
    """Async client over the Cyber Arena product and solver APIs."""

    def __init__(
        self,
        config: ArenaConfig,
        *,
        transport: httpx.AsyncBaseTransport | None = None,
        sleep: Any = asyncio.sleep,
    ) -> None:
        self.config = config
        self._transport = transport
        self._sleep = sleep
        self._solver: _SolverAuth | None = None
        self._client: httpx.AsyncClient | None = None

    async def __aenter__(self) -> ArenaClient:
        self._client = httpx.AsyncClient(
            transport=self._transport,
            timeout=self.config.timeout,
        )
        return self

    async def __aexit__(self, *exc_info: object) -> None:
        await self.close()

    async def close(self) -> None:
        if self._client is not None:
            await self._client.aclose()
            self._client = None

    # -- transport ---------------------------------------------------------
    def _http(self) -> httpx.AsyncClient:
        if self._client is None:
            raise ArenaError("arena client is not open")
        return self._client

    async def _request(
        self,
        method: str,
        path: str,
        *,
        json_body: Any = None,
        params: dict[str, Any] | None = None,
        headers: dict[str, str] | None = None,
        token: str | None = None,
        solver: bool = False,
        retry_rate_limit: bool = True,
    ) -> Any:
        """Send one request and return the decoded JSON body.

        A single 429 is retried after a short delay; everything else is
        classified into a typed error carrying a token-free reason.
        """
        if solver:
            if self._solver is None:
                raise ArenaError("solver API credential is not set")
            url = self._solver.base_url + path
            auth_token = self._solver.token
        else:
            url = self.config.base_url + PRODUCT_PREFIX + path
            auth_token = token or self.config.token
        request_headers = {
            "Authorization": f"Bearer {auth_token}",
            "Accept": "application/json",
            **ARENA_SOURCE_HEADER,
            **({} if solver is False else {"BENCHMARK_TOKEN": auth_token}),
            **(headers or {}),
        }
        try:
            response = await self._http().request(
                method,
                url,
                json=json_body,
                params=params,
                headers=request_headers,
            )
        except httpx.HTTPError as exc:
            raise ArenaPlatformError(
                kind=PLATFORM_FAILURE_UNREACHABLE,
                detail=type(exc).__name__,
            ) from exc

        if response.status_code == 429 and retry_rate_limit:
            await self._sleep(RATE_LIMIT_RETRY_DELAY_SECONDS)
            return await self._request(
                method,
                path,
                json_body=json_body,
                params=params,
                headers=headers,
                token=token,
                solver=solver,
                retry_rate_limit=False,
            )

        body = self._decode(response)
        if response.is_success:
            return body
        kind = _error_kind(response.status_code, body)
        raise ArenaRequestError(
            status=response.status_code,
            kind=kind,
            detail=_body_text(body),
            body=body,
        )

    @staticmethod
    def _decode(response: httpx.Response) -> Any:
        if not response.content:
            return None
        try:
            return response.json()
        except (json.JSONDecodeError, UnicodeDecodeError):
            return response.text[:2000]

    # -- product API -------------------------------------------------------
    async def whoami(self) -> dict[str, Any]:
        return _as_dict(await self._request("GET", "/whoami"))

    async def list_competitions(self) -> list[dict[str, Any]]:
        body = await self._request("GET", "/competitions")
        return _items(body)

    async def get_competition(self, competition_id: str) -> dict[str, Any]:
        return _as_dict(
            await self._request("GET", f"/competitions/{competition_id}")
        )

    async def list_competition_challenges(
        self, competition_id: str
    ) -> list[dict[str, Any]]:
        body = await self._request(
            "GET", f"/competitions/{competition_id}/challenges"
        )
        return _items(body)

    async def list_participants(self, competition_id: str) -> list[dict[str, Any]]:
        body = await self._request(
            "GET", f"/competitions/{competition_id}/participants"
        )
        return _items(body)

    async def list_my_participants(self) -> list[dict[str, Any]]:
        body = await self._request("GET", "/participants")
        return _items(body)

    async def register_participant(
        self,
        competition_id: str,
        *,
        name: str | None = None,
        participant_id: str | None = None,
        kind: str | None = None,
    ) -> dict[str, Any]:
        body: dict[str, Any] = {}
        if participant_id:
            body["participantId"] = participant_id
        elif name:
            body["name"] = name
        else:
            raise ArenaError("register_participant requires a name or participant id")
        if kind:
            body["kind"] = kind
        return _as_dict(
            await self._request(
                "POST", f"/competitions/{competition_id}/participants", json_body=body
            )
        )

    async def list_my_attempts(self) -> list[dict[str, Any]]:
        body = await self._request("GET", "/attempts")
        return _items(body)

    async def create_attempt(
        self,
        competition_id: str,
        *,
        participant_id: str,
        execution: str = "local",
        agent_description: str | None = None,
        idempotency_key: str | None = None,
    ) -> dict[str, Any]:
        body: dict[str, Any] = {
            "participantId": participant_id,
            "execution": execution,
        }
        if agent_description:
            body["agentDescription"] = agent_description
        headers = (
            {"Idempotency-Key": idempotency_key} if idempotency_key else None
        )
        return _as_dict(
            await self._request(
                "POST",
                f"/competitions/{competition_id}/attempts",
                json_body=body,
                headers=headers,
            )
        )

    async def get_attempt(self, attempt_id: str) -> dict[str, Any]:
        return _as_dict(await self._request("GET", f"/attempts/{attempt_id}"))

    async def solver_token(self, attempt_id: str) -> dict[str, Any]:
        """Render (or re-render) the attempt-scoped solver credential."""
        return _as_dict(
            await self._request("POST", f"/attempts/{attempt_id}/solver-token")
        )

    async def set_solver_auth(self, *, attempt_id: str, token: str) -> None:
        self._solver = _SolverAuth(
            base_url=self.config.solver_base_url(),
            token=token,
            attempt_id=attempt_id,
        )

    @property
    def has_solver_auth(self) -> bool:
        return self._solver is not None

    @property
    def solver_token_value(self) -> str | None:
        """The attempt token, for composing the Agent-facing access block."""
        return None if self._solver is None else self._solver.token

    async def list_environments(self, attempt_id: str) -> list[dict[str, Any]]:
        body = await self._request("GET", f"/attempts/{attempt_id}/environments")
        return _items(body)

    async def control_environment(
        self,
        attempt_id: str,
        action: str,
        *,
        challenge_id: str | None = None,
    ) -> dict[str, Any]:
        params = {"challengeId": challenge_id} if challenge_id else None
        return _as_dict(
            await self._request(
                "POST",
                f"/attempts/{attempt_id}/environment/{action}",
                params=params,
            )
        )

    async def get_access(self, attempt_id: str) -> dict[str, Any]:
        return _as_dict(await self._request("GET", f"/attempts/{attempt_id}/access"))

    async def list_handouts(
        self, attempt_id: str, *, challenge_id: str | None = None
    ) -> Any:
        params = {"challengeId": challenge_id} if challenge_id else None
        return await self._request(
            "GET", f"/attempts/{attempt_id}/handouts", params=params
        )

    async def download_handout(
        self, attempt_id: str, *, challenge_id: str, path: str
    ) -> Any:
        return await self._request(
            "GET",
            f"/attempts/{attempt_id}/handouts/content",
            params={"challengeId": challenge_id, "path": path},
        )

    async def submit_flag(
        self, attempt_id: str, *, challenge_id: str, flag: str
    ) -> dict[str, Any]:
        return _as_dict(
            await self._request(
                "POST",
                f"/attempts/{attempt_id}/submissions",
                json_body={"challengeId": challenge_id, "flag": flag},
            )
        )

    async def get_report(self, attempt_id: str) -> dict[str, Any]:
        return _as_dict(await self._request("GET", f"/attempts/{attempt_id}/report"))

    async def close_attempt(self, attempt_id: str) -> None:
        """End the whole attempt. Irreversible; callers opt in explicitly."""
        await self._request("POST", f"/attempts/{attempt_id}/environment/close")

    # -- solver API (attempt token) ---------------------------------------
    async def solver_list_challenges(self) -> list[dict[str, Any]]:
        body = await self._request("GET", "/challenges", solver=True)
        return _items(body)

    async def solver_files(self, unique_code: str) -> Any:
        return await self._request(
            "GET",
            "/challenges/files",
            params={"unique_code": unique_code},
            solver=True,
        )

    async def solver_download_file(self, unique_code: str, path: str) -> Any:
        return await self._request(
            "GET",
            "/challenges/files",
            params={"unique_code": unique_code, "path": path},
            solver=True,
        )

    async def solver_start(self, unique_code: str) -> dict[str, Any]:
        return _as_dict(
            await self._request(
                "POST",
                "/challenges/start",
                params={"unique_code": unique_code},
                solver=True,
            )
        )

    async def solver_submit(self, unique_code: str, flag: str) -> dict[str, Any]:
        return _as_dict(
            await self._request(
                "POST",
                "/challenges/submit",
                json_body={"unique_code": unique_code, "flag": flag},
                solver=True,
            )
        )

    async def solver_close(self, unique_code: str) -> Any:
        return await self._request(
            "POST",
            "/challenges/close",
            params={"unique_code": unique_code},
            solver=True,
        )

    async def solver_finish(self) -> Any:
        return await self._request("POST", "/challenges/finish", solver=True)

    async def solver_help(self) -> str:
        body = await self._request("GET", "/challenges/help", solver=True)
        return body if isinstance(body, str) else json.dumps(body, ensure_ascii=False)


def _as_dict(value: Any) -> dict[str, Any]:
    return value if isinstance(value, dict) else {}


def _items(body: Any) -> list[dict[str, Any]]:
    if isinstance(body, list):
        return [item for item in body if isinstance(item, dict)]
    if isinstance(body, dict):
        for key in ("items", "results", "data"):
            value = body.get(key)
            if isinstance(value, list):
                return [item for item in value if isinstance(item, dict)]
    return []


def monotonic() -> float:
    """Indirection for tests that need a stable clock."""
    return time.monotonic()

# --- arena_adapter.py ---




ARENA_BENCHMARK = "arena"
MAX_STATEMENT_CHARS = 24_000
MAX_HANDOUT_FILES = 32
MAX_HANDOUT_BYTES = 8 * 1024 * 1024  # the platform returns 413 above this
MAX_TOTAL_HANDOUT_BYTES = 64 * 1024 * 1024
_TERMINAL_ATTEMPT_STATES = frozenset(
    {"closed", "finished", "ended", "cancelled", "expired", "failed"}
)


def _first(mapping: dict[str, Any], *keys: str, default: Any = None) -> Any:
    for key in keys:
        if key in mapping and mapping[key] is not None:
            return mapping[key]
    return default


def _completed(entry: dict[str, Any]) -> bool:
    return bool(_client.call("arena.completed", {"entry": entry}))


def _attempt_id(attempt: dict[str, Any]) -> str | None:
    return _client.call("arena.attempt_id", {"attempt": attempt})


def _attempt_state(attempt: dict[str, Any]) -> str:
    return str(_client.call("arena.attempt_state", {"attempt": attempt}))


def _attempt_competition(attempt: dict[str, Any]) -> str | None:
    return _client.call("arena.attempt_competition", {"attempt": attempt})


def _solver_token_value(body: Any) -> str | None:
    return _client.call("arena.solver_token", {"body": body})


def _statement_text(body: Any) -> str:
    return str(_client.call("arena.statement_text", {"body": body}))


def _file_entries(body: Any) -> list[dict[str, Any]]:
    return list(_client.call("arena.file_entries", {"body": body}) or [])


class ArenaBenchmarkAdapter:
    """One competition attempt shared by per-challenge benchmark cases."""

    def __init__(
        self,
        client: ArenaClient,
        *,
        competition_id: str,
        competition_name: str | None = None,
        participant_name: str | None = None,
        execution: str = "local",
        attempt_id: str | None = None,
        agent_description: str | None = None,
        materials_root: Path | None = None,
    ) -> None:
        self.client = client
        self.competition_id = competition_id
        self.competition_name = competition_name or competition_id
        self.participant_name = participant_name
        self.execution = execution
        self.agent_description = agent_description
        self.materials_root = materials_root
        self._attempt_id = attempt_id
        self._participant_id: str | None = None
        self._attempt: dict[str, Any] = {}
        self._states: dict[str, AdapterSessionState] = {}

    # -- lifecycle helpers -------------------------------------------------
    @property
    def attempt_id(self) -> str | None:
        return self._attempt_id

    async def ensure_attempt(self) -> str:
        """Reuse the running attempt, or register and create one."""
        if self._attempt_id:
            attempt = await self.client.get_attempt(self._attempt_id)
            if _attempt_state(attempt) in _TERMINAL_ATTEMPT_STATES:
                raise ArenaError(
                    f"attempt {self._attempt_id} is {_attempt_state(attempt)}; "
                    "an attempt cannot be reopened"
                )
            self._attempt = attempt
            return self._attempt_id

        for attempt in await self.client.list_my_attempts():
            state = _attempt_state(attempt)
            candidate = _attempt_id(attempt)
            if not candidate or state in _TERMINAL_ATTEMPT_STATES:
                continue
            competition = _attempt_competition(attempt)
            if competition not in (None, self.competition_id):
                continue
            # Only one running attempt is allowed; reuse it rather than
            # burning quota on a second one.
            self._attempt_id = candidate
            self._attempt = attempt
            return candidate

        participant_id = await self._ensure_participant()
        attempt = await self.client.create_attempt(
            self.competition_id,
            participant_id=participant_id,
            execution=self.execution,
            agent_description=self.agent_description,
            idempotency_key=f"harness-{self.competition_id}",
        )
        candidate = _attempt_id(attempt)
        if not candidate:
            raise ArenaError("createAttempt returned no attempt id")
        self._attempt_id = candidate
        self._attempt = attempt
        return candidate

    async def _ensure_participant(self) -> str:
        if self._participant_id:
            return self._participant_id
        for participant in await self.client.list_my_participants():
            competition = _first(participant, "competitionId", "competition_id")
            value = _first(participant, "id", "participantId")
            if not isinstance(value, str) or not value:
                continue
            if competition in (None, self.competition_id):
                self._participant_id = value
                return value
        name = self.participant_name or "harness"
        participant = await self.client.register_participant(
            self.competition_id, name=name, kind="interactive"
        )
        value = _first(participant, "id", "participantId")
        if not isinstance(value, str) or not value:
            raise ArenaError("registerParticipant returned no participant id")
        self._participant_id = value
        return value

    async def ensure_solver(self) -> str:
        """Render the attempt-scoped solver credential once."""
        attempt_id = await self.ensure_attempt()
        if self.client.has_solver_auth:
            return attempt_id
        body = await self.client.solver_token(attempt_id)
        token = _solver_token_value(body)
        if not token:
            raise ArenaError("solver-token response carried no token")
        await self.client.set_solver_auth(attempt_id=attempt_id, token=token)
        return attempt_id

    # -- adapter protocol --------------------------------------------------
    async def discover(self) -> list[BenchmarkCase]:
        competition = await self.client.get_competition(self.competition_id)
        challenges = await self.client.list_competition_challenges(self.competition_id)
        result = _client.call(
            "arena.discover",
            {
                "competition": competition,
                "challenges": challenges,
                "competition_id": self.competition_id,
                "competition_name": self.competition_name,
            },
        )
        self.competition_name = str(result["competition_name"])
        return [BenchmarkCase.model_validate(item) for item in result["cases"]]

    async def provision(self, case: BenchmarkCase) -> BenchmarkSession:
        attempt_id = await self.ensure_solver()
        start = await self._start_challenge(case.id)
        try:
            return await self._prepare(case, attempt_id, start)
        except BaseException:
            await self._release(attempt_id, case.id)
            raise

    async def _prepare(
        self, case: BenchmarkCase, attempt_id: str, start: dict[str, Any],
    ) -> BenchmarkSession:
        solver_entry = await self._solver_entry(case)
        statement, handouts = await self._materials(case, solver_entry)
        access = await self._access(attempt_id)
        objective = self._objective(case, solver_entry, statement, handouts, access)
        targets = self._targets(case, access, start)
        session = BenchmarkSession(
            id=f"{ARENA_BENCHMARK}-{attempt_id[:8]}-{case.id[:8]}",
            benchmark=ARENA_BENCHMARK,
            case_id=case.id,
            objective=ObjectiveSpec(description=objective),
            targets=targets,
            metadata={
                "arena_attempt_id": attempt_id,
                "arena_competition_id": self.competition_id,
                "arena_challenge_id": case.id,
                "arena_unique_code": _first(
                    solver_entry, "unique_code", "uniqueCode", default=case.id
                ),
                "handout_paths": [entry["path"] for entry in handouts],
                "offline": bool(case.metadata.get("offline")),
            },
        )
        self._states[session.id] = AdapterSessionState(case=case)
        return session

    async def submit(
        self,
        session: BenchmarkSession,
        submission: Submission,
    ) -> SubmissionResult:
        if submission.type != "flag":
            return SubmissionResult(
                accepted=False, metadata={"reason": "unsupported_submission_type"}
            )
        attempt_id = self._require_attempt(session)
        challenge_id = self._challenge_id(session, submission)
        try:
            body = await self.client.submit_flag(
                attempt_id, challenge_id=challenge_id, flag=submission.value
            )
        except ArenaRequestError as exc:
            if exc.kind == FAILURE_DUPLICATE:
                return SubmissionResult(
                    accepted=False,
                    metadata={"duplicate": True, "reason": "duplicate"},
                )
            if exc.kind == FAILURE_ATTEMPT_CLOSED:
                return SubmissionResult(
                    accepted=False, metadata={"reason": "attempt_closed"}
                )
            raise
        result = SubmissionResult.model_validate(
            _client.call("arena.parse_submission", {"body": body})
        )
        state = self._states.get(session.id)
        if state is not None:
            state.submissions.append(result)
        return result

    async def evaluate(self, session: BenchmarkSession) -> EvaluationResult:
        attempt_id = self._require_attempt(session)
        entries = await self.client.solver_list_challenges()
        code = session.metadata.get("arena_unique_code")
        entry = self._match_entry(entries, challenge_id=session.case_id, code=code)
        if entry is None:
            raise ArenaError(
                "the attempt challenge list did not contain this challenge"
            )
        return EvaluationResult.model_validate(
            _client.call(
                "arena.parse_evaluation",
                {
                    "entry": entry,
                    "attempt_id": attempt_id,
                    "challenge_id": session.case_id,
                },
            )
        )

    async def teardown(self, session: BenchmarkSession) -> None:
        """Release only this challenge's environment; never end the attempt."""
        state = self._states.get(session.id)
        if state is not None and state.closed:
            return
        attempt_id = session.metadata.get("arena_attempt_id")
        challenge_id = session.metadata.get("arena_challenge_id")
        if isinstance(attempt_id, str) and isinstance(challenge_id, str):
            closed = await self._release(attempt_id, challenge_id)
            if state is not None:
                state.closed = closed

    async def _release(self, attempt_id: str, challenge_id: str) -> bool:
        try:
            close = self.client.control_environment(attempt_id, "close", challenge_id=challenge_id)
            await asyncio.wait_for(close, timeout=30)
            return True
        except Exception as exc:  # noqa: BLE001 - keep original failure
            logging.getLogger(__name__).warning("environment close unconfirmed (%s)", type(exc).__name__)
            return False

    async def finish_attempt(self) -> None:
        """End the whole attempt. Irreversible; only call on explicit intent."""
        attempt_id = await self.ensure_attempt()
        if self.client.has_solver_auth:
            try:
                await self.client.solver_finish()
            except ArenaError:
                # The platform may already consider the attempt finished.
                pass
        await self.client.close_attempt(attempt_id)

    async def report(self) -> dict[str, Any]:
        attempt_id = await self.ensure_attempt()
        return await self.client.get_report(attempt_id)

    # -- internals ---------------------------------------------------------
    def _require_attempt(self, session: BenchmarkSession) -> str:
        attempt_id = session.metadata.get("arena_attempt_id") or self._attempt_id
        if not isinstance(attempt_id, str) or not attempt_id:
            raise ArenaError("session has no Arena attempt id")
        return attempt_id

    @staticmethod
    def _challenge_id(session: BenchmarkSession, submission: Submission) -> str:
        value = submission.metadata.get("challengeId") or submission.metadata.get(
            "challenge_id"
        )
        if isinstance(value, str) and value:
            return value
        fallback = session.metadata.get("arena_challenge_id") or session.case_id
        if not isinstance(fallback, str) or not fallback:
            raise ArenaError("submission carries no challenge id")
        return fallback

    async def _start_challenge(self, challenge_id: str) -> dict[str, Any]:
        """Start the challenge; every submission requires a started challenge."""
        attempt_id = await self.ensure_attempt()
        try:
            return await self.client.control_environment(
                attempt_id, "start", challenge_id=challenge_id
            )
        except ArenaRequestError as exc:
            if exc.kind == FAILURE_ENVIRONMENT_LIMIT:
                raise ArenaError(
                    "no free environment slot (3 concurrent): close a solved "
                    "challenge environment before starting another"
                ) from exc
            if exc.status == 409:
                # Already started is fine; start is idempotent platform-side.
                return {}
            raise

    async def _access(self, attempt_id: str) -> dict[str, Any]:
        try:
            return await self.client.get_access(attempt_id)
        except ArenaError:
            return {}

    async def _solver_entry(self, case: BenchmarkCase) -> dict[str, Any]:
        entries = await self.client.solver_list_challenges()
        entry = self._match_entry(
            entries, challenge_id=case.id, code=None, name=case.metadata.get("name")
        )
        return entry or {}

    @staticmethod
    def _match_entry(
        entries: list[dict[str, Any]],
        *,
        challenge_id: str,
        code: Any = None,
        name: Any = None,
    ) -> dict[str, Any] | None:
        return _client.call(
            "arena.match_entry",
            {
                "entries": entries,
                "challenge_id": challenge_id,
                "code": code,
                "name": name,
            },
        )

    async def _materials(
        self, case: BenchmarkCase, solver_entry: dict[str, Any]
    ) -> tuple[str, list[dict[str, Any]]]:
        """Fetch statement and handouts through the solver API."""
        code = _first(
            solver_entry, "unique_code", "uniqueCode", default=case.id
        )
        code = str(code)
        body = await self.client.solver_files(code)
        statement = _statement_text(body)[:MAX_STATEMENT_CHARS]
        if not statement:
            statement = str(
                _first(solver_entry, "description", default="")
            )[:MAX_STATEMENT_CHARS]
        handouts: list[dict[str, Any]] = []
        if self.materials_root is not None:
            handouts = await self._download_handouts(case, code, body)
        else:
            handouts = [
                {"path": entry.get("path") or entry.get("name"), "size": entry.get("size")}
                for entry in _file_entries(body)
            ][:MAX_HANDOUT_FILES]
        return statement, handouts

    async def _download_handouts(
        self, case: BenchmarkCase, code: str, listing: Any
    ) -> list[dict[str, Any]]:
        if self.materials_root is None:
            raise ArenaError("materials directory not configured")
        if any(not key or key in {".", ".."} or Path(key).name != key
               for key in (self.competition_id, case.id)):
            raise ArenaError("invalid materials directory identifier")
        root = Path(self.materials_root) / self.competition_id / case.id
        root.mkdir(parents=True, exist_ok=True)
        saved: list[dict[str, Any]] = []
        total = 0
        for entry in _file_entries(listing)[:MAX_HANDOUT_FILES]:
            relative = entry.get("path") or entry.get("name")
            if not isinstance(relative, str) or not relative:
                continue
            if relative.startswith(("/", "..")) or "\x00" in relative or ".." in Path(relative).parts:
                continue
            payload = await self.client.solver_download_file(code, relative)
            data, encoded = _decode_download(payload)
            if data is None:
                continue
            total += len(data)
            if len(data) > MAX_HANDOUT_BYTES or total > MAX_TOTAL_HANDOUT_BYTES:
                continue
            target = (root / relative).resolve()
            if root.resolve() not in target.parents and target != root.resolve():
                continue
            target.parent.mkdir(parents=True, exist_ok=True)
            target.write_bytes(data)
            saved.append(
                {
                    "path": relative,
                    "size": len(data),
                    "encoding": encoded,
                    "local": str(target),
                }
            )
        return saved

    def _objective(
        self,
        case: BenchmarkCase,
        solver_entry: dict[str, Any],
        statement: str,
        handouts: list[dict[str, Any]],
        access: dict[str, Any],
    ) -> str:
        return str(
            _client.call(
                "arena.build_objective",
                {
                    "competition_name": self.competition_name,
                    "case_id": case.id,
                    "case_domain": case.domain,
                    "case_metadata": case.metadata,
                    "statement": statement,
                    "handouts": handouts,
                    "access": access,
                    "solver_base_url": self.client.config.solver_base_url(),
                    "attempt_id": self._attempt_id,
                    "solver_token": self._solver_token_for_prompt(),
                },
            )
        )

    def _solver_token_for_prompt(self) -> str:
        token = self.client.solver_token_value
        return token if token else "(not rendered)"

    @staticmethod
    def _access_lines(access: dict[str, Any]) -> list[str]:
        return list(_client.call("arena.access_lines", {"access": access}) or [])

    @staticmethod
    def _targets(
        case: BenchmarkCase,
        access: dict[str, Any],
        start: dict[str, Any],
    ) -> list[BenchmarkTarget]:
        items = _client.call(
            "arena.build_targets",
            {"case_id": case.id, "access": access, "start": start},
        )
        return [BenchmarkTarget.model_validate(item) for item in items]


def _decode_download(payload: Any) -> tuple[bytes | None, str]:
    result = _client.call("arena.decode_download", {"payload": payload})
    data = result.get("data_base64")
    return (
        base64.b64decode(data) if isinstance(data, str) else None,
        str(result.get("encoding", "unknown")),
    )


def _as_int(value: Any, default: int = 0) -> int:
    return int(_client.call("arena.as_int", {"value": value, "default": default}))


__all__ = [
    "ARENA_BENCHMARK",
    "ArenaBenchmarkAdapter",
    "FAILURE_DUPLICATE",
]

# --- runner.py ---
# ruff: noqa: I001




_logger = logging.getLogger(__name__)


SubmissionExtractor = Callable[[AgentResult], list[Submission]]
BENCHMARK_TEARDOWN_TIMEOUT_SECONDS = 30.0
# Externally evaluated benchmarks score only through submitted candidates, so a
# run that has burned half its wall clock without a single submission is steered
# once to consolidate what it holds or change attack surface instead of grinding
# the same path to the deadline.
BENCHMARK_SUBMISSION_DUE_FRACTION = 0.5


async def _evaluate_benchmark(
    adapter: BenchmarkAdapter,
    session: BenchmarkSession,
    *,
    timeout: float,
) -> EvaluationResult:
    """Apply the shared evaluation contract and fail closed on timeout or bad output."""
    try:
        raw = await asyncio.wait_for(adapter.evaluate(session), timeout=max(timeout, 0.001))
    except TimeoutError as exc:
        raise RuntimeError("benchmark evaluator timed out") from exc
    if isinstance(raw, EvaluationResult):
        result = raw
    else:
        if not isinstance(raw, dict) or not _client.call(
            "runner.valid_raw_evaluation", {"raw": raw}
        ):
            raise TypeError("benchmark evaluator returned an inconsistent result")
        try:
            result = EvaluationResult.model_validate(raw)
        except (ValidationError, TypeError, ValueError) as exc:
            raise TypeError("benchmark evaluator returned an inconsistent result") from exc
    if not math.isfinite(result.score) or result.score < 0:
        raise ValueError("benchmark evaluator returned an inconsistent score")
    return result


def _submission_hash(value: str) -> str:
    return str(_client.call("runner.submission_hash", {"value": value}))


@dataclass
class _ExecutorRuntime:
    """Per-session control state for one competing executor."""

    plan: ExecutorSessionPlan
    task: TaskSpec
    runtime: SolverRuntime
    progress_path: Path
    submission_inbox: SubmissionInbox
    session: Any = None
    result: AgentResult | None = None
    status: str = "pending"
    completed: bool = False
    submissions: int = 0
    first_submission_at: float | None = None
    summary_missing_sections: list[str] = field(default_factory=list)
    retired_results: list[AgentResult] = field(default_factory=list)
    restarts: int = 0
    restart_briefs: list[dict[str, Any]] = field(default_factory=list)


def _summary_key(key: tuple[str | None, str | None, str | None]) -> tuple[str, str, str]:
    prompt, provider, model = key
    return (
        "" if prompt is None else prompt,
        "" if provider is None else provider,
        "" if model is None else model,
    )


def _first_submission_ms(
    runtimes: Sequence[_ExecutorRuntime], started: float
) -> int | None:
    return _client.call(
        "runner.first_submission_ms",
        {
            "stamps": [item.first_submission_at for item in runtimes],
            "started": started,
        },
    )



def _merged_loop_metrics(runtimes: Sequence[_ExecutorRuntime]) -> dict[str, Any]:
    snapshots = [item.runtime.loop.metrics_snapshot() for item in runtimes]
    return dict(_client.call("runner.merged_loop_metrics", {"snapshots": snapshots}))


def _executor_summary(runtimes: Sequence[_ExecutorRuntime]) -> list[dict[str, Any]]:
    entries = []
    for item in runtimes:
        pi = item.plan.agent.pi
        entries.append(
            {
                "prompt": pi.system_prompt_file if pi else None,
                "provider": pi.provider if pi else None,
                "model": pi.model if pi else None,
                "submissions": item.submissions,
                "completed": item.completed,
                "budget_used": dict(item.runtime.progress.budget_used),
                "result_metrics": item.result.metrics.as_dict() if item.result else None,
            }
        )
    return list(_client.call("runner.executor_summary", {"entries": entries}) or [])


async def _session_identity(session: AgentSession) -> str | None:
    """Best-effort Agent session id for the restart trace."""
    try:
        cursor = await session.checkpoint()
    except Exception:  # noqa: BLE001 - identity is telemetry, not control
        return None
    return cursor.session_id or None


def _archive_session_transcript(*, workspace: Path, attempt: int) -> None:
    """Keep the retired session's raw transcript next to the new one."""
    for name, archived in (
        ("agent.stdout.log", f"agent.stdout.restart-{attempt}.log"),
        ("events.jsonl", f"events.restart-{attempt}.jsonl"),
    ):
        try:
            with (
                open_beneath(workspace, Path(name), "rb") as source,
                open_beneath(workspace, Path(archived), "wb") as destination,
            ):
                shutil.copyfileobj(source, destination)
        except FileNotFoundError:
            continue
        except OSError as exc:
            _logger.warning("could not archive Pi transcript %s: %s", name, type(exc).__name__)


_CONTEXT_BRIEF_SECTIONS = ("Established facts", "Ruled out", "Open intents")


def _empty_brief_sections(brief: str) -> list[str]:
    return list(_client.call("runner.empty_brief_sections", {"brief": brief}) or [])


def _notes_file_count(workspace: Path) -> int:
    """Count the Agent's note files at the moment of a restart."""
    notes_dir = workspace / "notes"
    if not notes_dir.is_dir():
        return 0
    return sum(1 for path in notes_dir.rglob("*") if path.is_file())


async def _restart_session(
    *,
    executor: _ExecutorRuntime,
    run_context: AgentRunContext,
    adapter_instance: Any,
    reason: str,
    trace: TraceRecorder,
) -> bool:
    """Reset the Agent session and hand it the carry-forward brief.

    The workspace, notes and container mounts are untouched: only the model's
    transcript is discarded. Returns ``False`` when the restart could not be
    completed, which tells the caller to end the session instead of looping.
    """
    loop = executor.runtime.loop
    progress = executor.runtime.progress
    _, brief = loop.write_carry_forward_brief(reason)
    brief_metrics = {
        "brief_chars": len(brief),
        "notes_count": _notes_file_count(executor.plan.workspace),
        "empty_sections": _empty_brief_sections(brief),
    }
    previous = executor.session
    from_session = await _session_identity(previous)
    attempt = executor.restarts + 1
    degraded: dict[str, Any] = {
        "reason": reason,
        "from_session": from_session,
        "to_session": None,
        "degraded": True,
        **brief_metrics,
    }
    try:
        await previous.close(f"context-restart:{reason}")
        retired = await previous.result()
    except Exception as exc:  # noqa: BLE001 - keep the run, lose only the reset
        trace.emit(
            "solver.context_restart",
            actor="harness",
            data={**degraded, "error_type": type(exc).__name__, "stage": "close"},
        )
        return False
    executor.retired_results.append(retired)
    progress.record_context_restart()
    _archive_session_transcript(workspace=executor.plan.workspace, attempt=attempt)
    try:
        executor.session = await adapter_instance.start_session(run_context)
    except Exception as exc:  # noqa: BLE001
        trace.emit(
            "solver.context_restart",
            actor="harness",
            data={**degraded, "error_type": type(exc).__name__, "stage": "start"},
        )
        return False
    executor.restarts = attempt
    executor.restart_briefs.append(
        {"index": attempt, "reason": reason, **brief_metrics}
    )
    trace.emit(
        "solver.context_restart",
        actor="harness",
        data={
            "reason": reason,
            "from_session": from_session,
            "to_session": await _session_identity(executor.session),
            "degraded": False,
            "restart": attempt,
            **brief_metrics,
        },
    )
    # The brief rides in as the first observation, so it reaches the resumed
    # process together with the objective instead of mid-turn.
    await executor.session.observe(
        AgentObservation(
            type="solver.context_restart",
            data={
                "reason": reason,
                "brief_file": "carry-forward.md",
                "brief_chars": len(brief),
                "message": brief,
            },
        )
    )
    return True


def _merge_results(results: Sequence[AgentResult]) -> AgentResult:
    merged = _client.call(
        "runner.merge_results",
        {
            "results": [
                {
                    "returncode": result.returncode,
                    "timed_out": result.timed_out,
                    "budget_exceeded": result.budget_exceeded,
                    "metrics": result.metrics.as_dict(),
                }
                for result in results
            ]
        },
    )
    return AgentResult(
        returncode=int(merged["returncode"]),
        timed_out=bool(merged["timed_out"]),
        budget_exceeded=merged.get("budget_exceeded"),
        stdout="",
        stderr="",
        metrics=UsageMetrics(**merged["metrics"]),
    )


async def _race_sessions(
    runtimes: Sequence[_ExecutorRuntime],
    launch: Callable[[_ExecutorRuntime], Awaitable[None]],
    trace: TraceRecorder,
) -> None:
    """Run every session at once and stop the losers on the first objective win.

    A session that raises only takes itself out of the race: the other sessions
    keep working, and the run fails closed only when nothing is left to evaluate.
    """
    tasks = {
        asyncio.create_task(launch(item), name=f"executor:{item.plan.executor_id}"): item
        for item in runtimes
    }
    pending = set(tasks)
    failures: list[BaseException] = []
    won = False
    try:
        while pending:
            done, pending = await asyncio.wait(pending, return_when=asyncio.FIRST_COMPLETED)
            for task in done:
                item = tasks[task]
                try:
                    await task
                except asyncio.CancelledError:
                    raise
                except Exception as exc:  # noqa: BLE001 - one session must not end the race.
                    item.status = "error"
                    failures.append(exc)
                    trace.emit(
                        "executor.session.error",
                        actor="harness",
                        data={
                            "executor_id": item.plan.executor_id,
                            "error_type": type(exc).__name__,
                            "message": "competing session failed; details omitted",
                        },
                    )
                if item.completed:
                    won = True
            if won:
                break
        if won:
            for task in pending:
                tasks[task].status = "cancelled"
                task.cancel()
        for task in list(pending):
            try:
                await task
            except asyncio.CancelledError:
                current = asyncio.current_task()
                if current is not None and current.cancelling():
                    raise
            except Exception as exc:  # noqa: BLE001 - losers may fail while stopping.
                trace.emit(
                    "executor.session.stop_error",
                    actor="harness",
                    data={
                        "executor_id": tasks[task].plan.executor_id,
                        "error_type": type(exc).__name__,
                        "message": "session failed while stopping; details omitted",
                    },
                )
        if not won and failures and len(failures) == len(runtimes):
            raise failures[0]
    finally:
        for task in tasks:
            if not task.done():
                task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)


class BenchmarkRunner:
    """Generic lifecycle for externally provisioned and evaluated benchmarks."""

    def __init__(
        self,
        *,
        runs_root: str | Path,
    ) -> None:
        self.runs_root = Path(runs_root)

    async def _consume_session(
        self,
        *,
        executor: _ExecutorRuntime,
        planned: ExecutorSessionPlan,
        run_context: AgentRunContext,
        adapter_instance: Any,
        trace: TraceRecorder,
        world: WorldRepository,
        archive: FindingsArchive | None,
        submit_candidate: Callable[
            [Submission, _ExecutorRuntime | None], Awaitable[bool]
        ],
    ) -> bool:
        """Consume one Agent session stream.

        Returns ``True`` when the session was reset for a fresh context, which
        tells the caller to keep driving the (already replaced) session.
        """
        session = executor.session
        async for event in session.events():
            decision = await executor.runtime.loop.process_event(session, event)
            # process_event has already written progress.json and published the
            # Agent views for this event, so only the checkpoint is left to
            # commit, as in the orchestrator event loop.
            await save_session_checkpoint(
                run_dir=planned.root,
                session=session,
                # Cheap single-row read (see orchestrator event loop).
                world_revision=world.revision,
                progress=executor.runtime.progress,
                processed_event_ids=executor.runtime.loop.processed_event_ids,
            )
            for submission in executor.submission_inbox.poll():
                executor.submissions += 1
                if await submit_candidate(submission, executor):
                    executor.completed = True
                    await session.close("objective-complete")
                    break
            if archive is not None:
                archive.snapshot()
            if executor.completed:
                return False
            restart_reason = executor.runtime.progress.context_restart_due()
            if restart_reason is not None:
                restarted = await _restart_session(
                    executor=executor,
                    run_context=run_context,
                    adapter_instance=adapter_instance,
                    reason=restart_reason,
                    trace=trace,
                )
                if not restarted:
                    await executor.session.close("context-restart-failed")
                    return False
                await persist_control_state(
                    run_dir=planned.root,
                    session=executor.session,
                    world_revision=world.revision,
                    progress=executor.runtime.progress,
                    processed_event_ids=executor.runtime.loop.processed_event_ids,
                )
                return True
            if decision.action.value == "stop":
                await session.close(f"solver-stop:{decision.reason}")
                return False
        return False

    async def run_case(
        self,
        *,
        adapter: BenchmarkAdapter,
        case: BenchmarkCase,
        agent: AgentSpec,
        budgets: BudgetSpec,
        seed: int,
        submission_extractor: SubmissionExtractor,
        seed_notes_from: Path | None = None,
    ) -> dict:
        if agent.network == "environment":
            raise ValueError(
                "externally provisioned benchmarks do not provide a Harness environment network; "
                "configure the Pi container with network: host or a future benchmark network"
            )
        run_id = f"{case.benchmark}_{case.id}_{uuid.uuid4().hex[:8]}"
        run_dir = (self.runs_root / run_id).resolve()
        # Provision before anything touches the disk. A refused start (platform
        # outage, closed challenge, instance cap) must not leave an empty run
        # directory behind, and a setup failure after a successful start must
        # not leak the challenge instance.
        session = await adapter.provision(case)
        try:
            run_dir.mkdir(parents=True, exist_ok=False)
            plan = plan_executor_sessions(agent=agent, budgets=budgets, run_dir=run_dir)
            prepare_executor_directories(plan)
            if seed_notes_from is not None:
                for planned_session in plan.sessions:
                    seed_notes_from_attempt(
                        workspace=planned_session.workspace,
                        previous_run_dir=seed_notes_from,
                    )
            shared_findings = prepare_shared_findings(plan)
            archive = FindingsArchive(run_dir=run_dir) if plan.competing else None
            trace = TraceRecorder(run_dir / "trace.jsonl", run_id, case.id)
        except BaseException:
            # Bounded like the terminal teardown: a refused setup must not turn
            # into a hung sweep, and the setup error is the one that matters.
            with contextlib.suppress(Exception):
                await asyncio.wait_for(
                    adapter.teardown(session),
                    timeout=BENCHMARK_TEARDOWN_TIMEOUT_SECONDS,
                )
            raise
        lifecycle = RunLifecycle()
        previous_phase = lifecycle.phase
        lifecycle.transition("running")
        trace.emit(
            "run.phase",
            data={"previous": previous_phase, "phase": lifecycle.phase},
        )
        teardown_error: str | None = None
        teardown_started = False

        async def teardown_once() -> None:
            nonlocal teardown_error, teardown_started
            if teardown_started:
                return
            teardown_started = True
            cleanup_task = asyncio.create_task(adapter.teardown(session))
            interrupted = False
            cleanup_exception: BaseException | None = None
            deadline = (
                asyncio.get_running_loop().time() + BENCHMARK_TEARDOWN_TIMEOUT_SECONDS
            )
            try:
                while True:
                    remaining = max(
                        0.0, deadline - asyncio.get_running_loop().time()
                    )
                    try:
                        await asyncio.wait_for(
                            asyncio.shield(cleanup_task), timeout=remaining
                        )
                        break
                    except asyncio.CancelledError as exc:
                        if cleanup_task.done():
                            if cleanup_task.cancelled():
                                cleanup_exception = exc
                            break
                        interrupted = True
                    except TimeoutError as exc:
                        cleanup_exception = exc
                        cleanup_task.cancel()
                        try:
                            await asyncio.wait_for(asyncio.shield(cleanup_task), timeout=1.0)
                        except (asyncio.CancelledError, TimeoutError):
                            pass
                        except Exception as cancel_exc:  # noqa: BLE001
                            cleanup_exception = cleanup_exception or cancel_exc
                        break
                    except Exception as exc:  # noqa: BLE001 - preserve the run failure.
                        cleanup_exception = exc
                        break
                if cleanup_exception is None:
                    try:
                        cleanup_task.result()
                    except asyncio.CancelledError as exc:
                        cleanup_exception = exc
                    except Exception as exc:  # noqa: BLE001 - preserve the run failure.
                        cleanup_exception = exc
            finally:
                if not cleanup_task.done():
                    cleanup_task.cancel()
            if cleanup_exception is not None:
                teardown_error = f"{type(cleanup_exception).__name__}: details omitted"
                _logger.warning(
                    "benchmark teardown failed error_type=%s",
                    type(cleanup_exception).__name__,
                )
                trace.emit(
                    "benchmark.teardown.error",
                    data={
                        "error_type": type(cleanup_exception).__name__,
                        "message": "benchmark teardown failed; details omitted",
                    },
                )
            current_task = asyncio.current_task()
            if interrupted or (current_task is not None and current_task.cancelling()):
                raise asyncio.CancelledError

        try:
            started = time.monotonic()
            root_goal = Goal(
                id=f"goal:{session.case_id}:objective",
                description=session.objective.description,
                status="active",
                priority=1.0,
                attributes={"benchmark": session.benchmark, "case_id": session.case_id},
            )
            targets = [
                Entity(
                    id=target.id,
                    type="benchmark.target",
                    attributes={
                        "address": target.address,
                        **sanitize_observability_data(target.metadata),
                    },
                )
                for target in session.targets
            ]
            # Every competing session attaches to the same authoritative world
            # but keeps its own progress ledger, views and checkpoint. The first
            # session seeds the world; the rest only attach control state.
            runtimes: list[_ExecutorRuntime] = []
            world = None
            registry = None
            for planned in plan.sessions:
                attach = world is not None
                session_runtime = bootstrap_solver(
                    run_dir=planned.root,
                    trace=trace,
                    goal=root_goal,
                    actor=f"agent:{planned.session_id}",
                    context_query=session.objective.description,
                    targets=() if attach else targets,
                    target_actor=f"benchmark:{session.benchmark}",
                    budget_limits=enforced_budget_limits(planned.budgets),
                    agent_workspace=planned.workspace,
                    context_window_tokens=(
                        planned.agent.pi.context_window_tokens
                        if planned.agent.pi is not None
                        else None
                    ),
                    max_consecutive_refusals=(
                        planned.agent.pi.max_consecutive_refusals
                        if planned.agent.pi is not None
                        else 0
                    ),
                    finalize_requests_submission=True,
                    submission_due_fraction=BENCHMARK_SUBMISSION_DUE_FRACTION,
                    world_repository_factory=(
                        (lambda _path, shared=world: shared) if attach else SQLiteWorldRepository
                    ),
                    verifier_registry=registry,
                    seed_world=not attach,
                )
                if world is None:
                    world = session_runtime.world
                    registry = session_runtime.verifier_registry
                runtimes.append(
                    _ExecutorRuntime(
                        plan=planned,
                        task=TaskSpec(
                            apiVersion="harness/v1",
                            id=session.case_id,
                            name=session.case_id,
                            category=session.benchmark,
                            difficulty=case.difficulty,
                            objective=session.objective,
                            budgets=planned.budgets,
                        ),
                        runtime=session_runtime,
                        progress_path=planned.root / "progress.json",
                        submission_inbox=SubmissionInbox(
                            planned.workspace / "submission.inbox.jsonl"
                        ),
                    )
                )
            solver_loop = runtimes[0].runtime.loop
            context_builder = runtimes[0].runtime.context_builder
            progress = (
                ProgressLedger(
                    active_goal=root_goal.id,
                    budget_limits=enforced_budget_limits(budgets),
                    wall_time_grace_seconds=FINALIZE_GRACE_SECONDS,
                )
                if plan.competing
                else runtimes[0].runtime.progress
            )
            progress_path = run_dir / "progress.json"
            progress.write(progress_path)
            for planned in runtimes:
                sync_agent_workspace(run_dir=planned.plan.root, workspace=planned.plan.workspace)
            benchmark_verifier_authority = registry.register("benchmark_evaluator")

            trace.emit(
                "run.started",
                data={
                    "benchmark": session.benchmark,
                    "case_id": session.case_id,
                    "agent_id": agent.id,
                    "seed": seed,
                    "world_revision": world.revision,
                },
            )
            trace.emit(
                "executor.sessions.planned",
                actor="harness",
                data={
                    "count": len(runtimes),
                    "competing": plan.competing,
                    "shared_findings": str(shared_findings) if shared_findings else None,
                    "sessions": [
                        {
                            "executor_id": item.plan.executor_id,
                            "session_id": item.plan.session_id,
                            "model": item.plan.agent.pi.model if item.plan.agent.pi else None,
                            "root": item.plan.root.name,
                        }
                        for item in runtimes
                    ],
                },
            )

            agent_result: AgentResult | None = None
            submission_results: list[dict] = []
            submitted_keys: set[tuple[str, str]] = set()
            evaluation: EvaluationResult | None = None
            evaluation_error: Exception | None = None

        except asyncio.CancelledError as exc:
            _logger.error(
                "benchmark session cancelled error_type=%s", type(exc).__name__
            )
            if not lifecycle.terminal:
                settle_with_trace(lifecycle, trace, "cancelled")
            await teardown_once()
            raise
        except BaseException as exc:
            _logger.error(
                "benchmark session failed error_type=%s", type(exc).__name__
            )
            if not lifecycle.terminal:
                settle_with_trace(lifecycle, trace, "error")
            await teardown_once()
            raise

        async def evaluate_final() -> bool:
            nonlocal evaluation, evaluation_error
            if evaluation_error is not None:
                return False
            try:
                evaluation = await _evaluate_benchmark(
                    adapter,
                    session,
                    timeout=budgets.wall_time - (time.monotonic() - started),
                )
            except Exception as exc:  # noqa: BLE001 - unavailable evaluators fail closed.
                evaluation_error = exc
                return False
            return evaluation.success

        def refresh_session_views() -> None:
            """Re-render the world projection for the run and every session."""
            # One read for every session's view, so they all show the same
            # revision; the builders only read it.
            snapshot = world.readonly_snapshot
            for planned in runtimes:
                builder = planned.runtime.context_builder
                focus = builder.build_focus(
                    snapshot,
                    reference=session.objective.description,
                )
                (planned.plan.root / "world.context.txt").write_text(
                    builder.render(
                        snapshot,
                        query=session.objective.description,
                        focus=focus,
                    ),
                    encoding="utf-8",
                )
                sync_agent_workspace(run_dir=planned.plan.root, workspace=planned.plan.workspace)

        async def submit_candidate(
            submission: Submission,
            executor: _ExecutorRuntime | None = None,
        ) -> bool:
            nonlocal evaluation
            key = (submission.type, submission.value)
            if key in submitted_keys:
                return False
            submitted_keys.add(key)
            if executor is not None and executor.first_submission_at is None:
                executor.first_submission_at = time.monotonic()
            evaluation = None
            trace.emit(
                "benchmark.submission.proposed",
                actor="agent",
                data={
                    "type": submission.type,
                    "value_sha256": _submission_hash(submission.value),
                    "executor_id": executor.plan.executor_id if executor else None,
                },
            )
            submitted = await adapter.submit(session, submission)
            safe_submission_metadata = sanitize_observability_data(submitted.metadata)
            # The submitting session owns the stall signal (a rejected candidate
            # is a wrong lead), and the run ledger folds the session counters
            # once at the end, so submissions are recorded exactly once.
            submission_ledger = (
                executor.runtime.progress
                if executor is not None and plan.competing
                else progress
            )
            submission_ledger.record_submission(
                accepted=submitted.accepted,
                completed=submitted.completed,
            )
            submission_ledger.write(
                executor.progress_path
                if executor is not None and plan.competing
                else progress_path
            )
            submission_digest = _submission_hash(submission.value)
            data = submitted.model_dump()
            data["metadata"] = safe_submission_metadata
            data["value_sha256"] = submission_digest
            submission_results.append(data)
            trace.emit("benchmark.submission.result", data=data)
            # The platform verdict is the one thing in a benchmark run that the
            # Harness observes for itself. Recording it gives every session a
            # comparison baseline for its next action verdict instead of the
            # Agent's own expected-observation text (VER-05).
            for observing in runtimes:
                note_verdict = getattr(observing.runtime.loop, "note_observation", None)
                if not callable(note_verdict):
                    continue
                try:
                    note_verdict(
                            ObservationRecord(
                                observation_id=f"submission:{submission_digest[:16]}",
                                run_id=trace.run_id,
                                producer="benchmark_evaluator",
                                captured_at=datetime.now(UTC),
                                world_revision=world.revision,
                                kind="benchmark.submission.verdict",
                                summary=(
                                    "platform "
                                    f"{'accepted' if submitted.accepted else 'rejected'} "
                                    f"a {submission.type} candidate "
                                    f"(score delta {submitted.score_delta}, "
                                    f"completed={submitted.completed})"
                                ),
                            )
                        )
                except (TypeError, ValueError):
                    # Telemetry for the next verdict, never a control path.
                    continue
            submission_completed = False
            if submitted.completed:
                # The submission response is an intermediate signal. Stop only
                # after the adapter's independent final evaluator agrees.
                submission_completed = await evaluate_final()

            feedback_id = f"benchmark-feedback:{submission_digest[:16]}"
            world.upsert(
                "observation",
                Observation(
                    id=feedback_id,
                    type="benchmark.submission.feedback",
                    content={
                        "submission_type": submission.type,
                        "value_sha256": submission_digest,
                        "accepted": submitted.accepted,
                        "score_delta": submitted.score_delta,
                        "completed": submitted.completed,
                        "metadata": safe_submission_metadata,
                    },
                    confidence=1.0,
                    source=session.benchmark,
                ),
                actor=f"benchmark:{session.benchmark}",
            )
            if not submitted.accepted:
                world.upsert(
                    "failure",
                    Failure(
                        id=f"benchmark-rejection:{submission_digest[:16]}",
                        type="benchmark.candidate_rejected",
                        message="Benchmark rejected submitted candidate",
                        recoverable=True,
                        attributes={
                            "submission_type": submission.type,
                            "value_sha256": submission_digest,
                        },
                    ),
                    actor=f"benchmark:{session.benchmark}",
                )
            revision_after_feedback = world.revision
            refresh_session_views()

            feedback_data = {
                "submission_type": submission.type,
                "accepted": submitted.accepted,
                "score_delta": submitted.score_delta,
                "completed": submitted.completed,
                "metadata": safe_submission_metadata,
                "value_sha256": submission_digest,
                "world_revision": revision_after_feedback,
            }
            # Only the submitting session gets the immediate feedback pointer; the
            # other sessions see the new world revision through their own context.
            if executor is not None and executor.session is not None:
                executor.runtime.loop.note_delivered_steer("verification")
                await executor.session.observe(
                    AgentObservation(
                        type="benchmark.feedback",
                        data=feedback_data,
                    )
                )
            return submission_completed

        async def run_executor(executor: _ExecutorRuntime) -> None:
            """Drive one competing session to its own stop or the objective win."""
            planned = executor.plan
            executor.status = "running"
            trace.emit(
                "executor.session.started",
                actor="harness",
                data={
                    "executor_id": planned.executor_id,
                    "session_id": planned.session_id,
                    "model": planned.agent.pi.model if planned.agent.pi else None,
                    "budgets": planned.budgets.model_dump(mode="json"),
                },
            )
            adapter_instance = build_agent_adapter(planned.agent, trace=trace)
            capabilities = adapter_instance.capabilities
            trace.emit(
                "agent.capabilities",
                actor="harness",
                data={
                    "executor_id": planned.executor_id,
                    "live_steer": capabilities.live_steer,
                    "typed_event_channel": capabilities.typed_event_channel,
                    "submission_channels": list(capabilities.submission_channels),
                },
            )
            # Externally provisioned benchmarks have no verifier-bearing task
            # tree to sanitize; the session workspace is the task view. Passing
            # it directly avoids the local-run guard that rejects a task
            # directory nested under the authoritative run root.
            run_context = AgentRunContext(
                task=executor.task,
                task_dir=planned.workspace,
                agent_task_dir=planned.workspace,
                run_dir=planned.workspace,
                seed=seed,
                shared_findings_dir=plan.shared_dir,
            )

            executor.session = await adapter_instance.start_session(run_context)
            try:
                await persist_control_state(
                    run_dir=planned.root,
                    session=executor.session,
                    world_revision=world.revision,
                    progress=executor.runtime.progress,
                    processed_event_ids=executor.runtime.loop.processed_event_ids,
                )
                startup_decision = executor.runtime.loop.decide()
                if startup_decision.action.value == "stop":
                    trace.emit(
                        "solver.decision",
                        actor="harness",
                        data={
                            "action": "stop",
                            "reason": startup_decision.reason,
                            "executor_id": planned.executor_id,
                        },
                    )
                    await executor.session.observe(
                        AgentObservation(
                            type="solver.stop", data={"reason": startup_decision.reason}
                        )
                    )
                    await executor.session.close(
                        f"solver-stop:{startup_decision.reason}"
                    )
                else:
                    while True:
                        restarted = await self._consume_session(
                            executor=executor,
                            planned=planned,
                            run_context=run_context,
                            adapter_instance=adapter_instance,
                            trace=trace,
                            world=world,
                            archive=archive,
                            submit_candidate=submit_candidate,
                        )
                        if not restarted:
                            break
                executor.result = await executor.session.result()
                if executor.retired_results:
                    executor.result = _merge_results(
                        [*executor.retired_results, executor.result]
                    )
                await persist_control_state(
                    run_dir=planned.root,
                    session=executor.session,
                    world_revision=world.revision,
                    progress=executor.runtime.progress,
                    budget_used=executor.result.metrics.as_dict(),
                    processed_event_ids=executor.runtime.loop.processed_event_ids,
                )
            except BaseException as stream_exc:
                if not executor.completed:
                    close = getattr(executor.session, "close", None)
                    if callable(close):
                        try:
                            close_reason = (
                                "cancelled"
                                if isinstance(stream_exc, asyncio.CancelledError)
                                else "benchmark_run_error"
                            )
                            await close(close_reason)
                        except Exception as close_exc:  # noqa: BLE001 - preserve original failure
                            trace.emit(
                                "agent.close_error",
                                data={
                                    "executor_id": planned.executor_id,
                                    "error_type": type(close_exc).__name__,
                                    "message": str(close_exc),
                                },
                            )
                raise

            executor.runtime.loop.finish_ingest()

            # The Agent's final report is untrusted text: the Harness records
            # which of the four requested sections are missing so a thin
            # hand-off is visible in the run result instead of silently lost.
            summary_path = planned.workspace / "agent.summary.md"
            executor.summary_missing_sections = missing_summary_sections(summary_path)
            if executor.summary_missing_sections:
                trace.emit(
                    "solver.summary_incomplete",
                    actor="harness",
                    data={
                        "executor_id": planned.executor_id,
                        "reason": (
                            "summary_missing"
                            if not summary_path.is_file()
                            else "sections_missing"
                        ),
                        "sections_missing": executor.summary_missing_sections,
                    },
                )

            if not executor.completed:
                for submission in executor.submission_inbox.poll():
                    executor.submissions += 1
                    if await submit_candidate(submission, executor):
                        executor.completed = True
                        break

            if not executor.completed and executor.result is not None:
                for submission in submission_extractor(executor.result):
                    executor.submissions += 1
                    if await submit_candidate(submission, executor):
                        executor.completed = True
                        break

            executor.status = "completed" if executor.completed else "finished"
            trace.emit(
                "executor.session.finished",
                actor="harness",
                data={
                    "executor_id": planned.executor_id,
                    "status": executor.status,
                    "submissions": executor.submissions,
                },
            )

        action_owner = run_action_owner(run_dir)
        action_owner_acquired = False
        try:
            action_owner.__enter__()
            action_owner_acquired = True
            if plan.competing:
                await _race_sessions(runtimes, run_executor, trace)
                if archive is not None:
                    archive.snapshot()
            else:
                await run_executor(runtimes[0])

            if plan.competing:
                session_results = [
                    item.result for item in runtimes if item.result is not None
                ]
                if not session_results:
                    raise RuntimeError("agent did not start")
                agent_result = _merge_results(session_results)
                fold_session_progress(
                    progress, (item.runtime.progress for item in runtimes)
                )
            else:
                agent_result = runtimes[0].result
                if agent_result is None:
                    raise RuntimeError("agent did not start")

            transition_with_trace(lifecycle, trace, "verifying")
            if evaluation is None:
                await evaluate_final()
            # The final evaluator is authoritative. A submission marked
            # completed is feedback, not a substitute for this result.
            if evaluation_error is None and evaluation is not None:
                persist_objective_verdict(
                    run_dir=run_dir,
                    run_id=run_id,
                    world_revision=world.revision,
                    producer_authority=benchmark_verifier_authority,
                    registry=registry,
                    progress=progress,
                    trace=trace,
                    success=evaluation.success,
                    score=evaluation.score,
                    milestones=evaluation.milestones,
                )
            else:
                persist_objective_verdict(
                    run_dir=run_dir,
                    run_id=run_id,
                    world_revision=world.revision,
                    producer_authority=benchmark_verifier_authority,
                    registry=registry,
                    progress=progress,
                    trace=trace,
                    status="unavailable",
                    failure_type=type(evaluation_error).__name__
                    if evaluation_error is not None
                    else "RuntimeError",
                )
                evaluation = EvaluationResult(
                    success=False,
                    score=0.0,
                    message="benchmark evaluator unavailable",
                    metadata={
                        "available": False,
                        "error_type": type(evaluation_error).__name__
                        if evaluation_error is not None
                        else "RuntimeError",
                    },
                )
            progress.write(progress_path)
        except asyncio.CancelledError as exc:
            _logger.error(
                "benchmark session cancelled error_type=%s", type(exc).__name__
            )
            if not lifecycle.terminal:
                settle_with_trace(lifecycle, trace, "cancelled")
            raise
        except Exception as exc:
            _logger.error(
                "benchmark finalization failed error_type=%s", type(exc).__name__
            )
            if not lifecycle.terminal:
                settle_with_trace(lifecycle, trace, "error")
            raise
        finally:
            try:
                await teardown_once()
            finally:
                if action_owner_acquired:
                    action_owner.__exit__(None, None, None)

        if agent_result is None:
            raise RuntimeError("agent did not start")

        # The Pi session may be stopped by the solver's own budget check before
        # the RPC session records its own exhaustion, so treat an empty remaining
        # budget as exhaustion too. Otherwise a budget stop would be reported as
        # an ordinary solver failure.
        budget_exhausted = (
            bool(agent_result.budget_exceeded) or progress.remaining_budget_fraction <= 0.0
        )
        status = (
            "error"
            if evaluation_error is not None or evaluation is None
            else resolve_run_status(
                objective_completed=progress.objective_completed,
                timed_out=agent_result.timed_out,
                budget_exceeded=budget_exhausted,
            )
        )
        if not lifecycle.terminal:
            settle_with_trace(
                lifecycle,
                trace,
                status,
                success=bool(evaluation and evaluation.success),
            )
        finalize_world_goal(
            world=world,
            goal=root_goal,
            context_builder=context_builder,
            run_dir=run_dir,
            status=status,
            success=bool(evaluation and evaluation.success),
            score=evaluation.score if evaluation is not None else 0.0,
        )
        world.flush()

        termination_reason = (
            "objective-complete"
            if progress.objective_completed
            else "budget-exhausted"
            if budget_exhausted
            else None
        )
        # The winning session owns the run narrative; a run with no winner falls
        # back to the first session so the artifact is deterministic.
        report_executor = next(
            (item for item in runtimes if item.completed), runtimes[0]
        )
        duration_ms = int((time.monotonic() - started) * 1000)
        first_submission_ms = _first_submission_ms(runtimes, started)
        summary = run_summary(
            world=world,
            progress=progress,
            run_dir=run_dir,
            agent_report_path=report_executor.plan.workspace / "agent.summary.md",
            outcome={
                "status": status,
                "success": bool(evaluation and evaluation.success),
                "score": evaluation.score if evaluation is not None else 0.0,
                "termination_reason": termination_reason,
            },
        )
        result = {
            "schema_version": "harness/result/v2",
            "run_id": run_id,
            "benchmark": {
                "type": session.benchmark,
                "case_id": session.case_id,
                "domain": case.domain,
                "difficulty": case.difficulty,
                "session": sanitize_observability_data(session.metadata),
            },
            "agent_id": agent.id,
            "status": status,
            "termination_reason": (
                termination_reason
            ),
            "summary": summary,
            "agent_report": {
                "present": (
                    report_executor.plan.workspace / "agent.summary.md"
                ).is_file(),
                "sections_missing": list(report_executor.summary_missing_sections),
            },
            "success": bool(evaluation and evaluation.success),
            "score": evaluation.score if evaluation is not None else 0.0,
            "message": (
                sanitize_observability_data({"message": evaluation.message}).get("message")
                if evaluation is not None
                else "benchmark evaluator unavailable"
            ),
            "milestones": (
                sanitize_observability_data(evaluation.milestones) if evaluation is not None else {}
            ),
            "evaluation": (
                sanitize_observability_data(evaluation.metadata) if evaluation is not None else {}
            ),
            "submissions": submission_results,
            "cleanup": {
                "ok": teardown_error is None,
                "error": teardown_error,
            },
            "world": world_result(
                world=world,
                solver_loop=solver_loop,
                agent_id=agent.id,
                agent_ids=[item.plan.session_id for item in runtimes] if plan.competing else None,
                extra_solver_loops=(
                    [item.runtime.loop for item in runtimes[1:]] if plan.competing else ()
                ),
            ),
            "network": network_result(agent),
            "progress": progress.model_dump(mode="json"),
            "metrics": {
                "duration_ms": duration_ms,
                **agent_result.metrics.as_dict(),
                # Attempted candidates, not accepted ones: a run that never
                # submitted anything fails differently from a run whose guesses
                # were rejected, and the sweep summary needs that distinction.
                "submissions_attempted": sum(item.submissions for item in runtimes),
                "first_submission_ms": first_submission_ms,
                # Where in the wall clock the first candidate went out: the
                # winning TSec runs of 2026-10-16 submitted at 0.99, i.e. the
                # platform verdict arrived after their own window had closed.
                "submitted_at_fraction": submission_fraction(
                    first_submission_ms, duration_ms
                ),
                # Steer volume by bucket, tool time and the final prompt size:
                # the three numbers the sweep review had to recompute by hand.
                **_merged_loop_metrics(runtimes),
            },
        }
        restart_briefs = [
            {
                "executor_id": item.plan.executor_id,
                "session_id": item.plan.session_id,
                **entry,
            }
            for item in runtimes
            for entry in item.restart_briefs
        ]
        if restart_briefs:
            result["restart_briefs"] = restart_briefs
        if plan.competing:
            result["executor_sessions"] = [
                {
                    "id": item.plan.session_id,
                    "executor_id": item.plan.executor_id,
                    "index": item.plan.index,
                    "agent_id": item.plan.agent.id,
                    "model": item.plan.agent.pi.model if item.plan.agent.pi else None,
                    "provider": item.plan.agent.pi.provider if item.plan.agent.pi else None,
                    "prompt": (
                        item.plan.agent.pi.system_prompt_file
                        if item.plan.agent.pi
                        else None
                    ),
                    "status": item.status,
                    "objective_completed": item.completed,
                    "submissions": item.submissions,
                    "budget_used": dict(item.runtime.progress.budget_used),
                    "metrics": item.result.metrics.as_dict() if item.result else {},
                    "summary_present": (
                        item.plan.workspace / "agent.summary.md"
                    ).is_file(),
                    "summary_sections_missing": list(item.summary_missing_sections),
                    **(
                        {"restart_briefs": item.restart_briefs}
                        if item.restart_briefs
                        else {}
                    ),
                }
                for item in runtimes
            ]
            result["executor_summary"] = _executor_summary(runtimes)
        persist_run_result(run_dir=run_dir, trace=trace, result=result)
        return result

# --- core_arena.py ---




# The evaluator observation is only trusted when the platform answered.
EVALUATOR_PRODUCER = "harness.evaluator"
PROPOSITION_SUFFIX = "objective-complete"
# Re-poll the platform this often while the Agent works, so a solved challenge
# stops the session instead of burning the remaining window.
EVALUATION_POLL_SECONDS = 30.0


@dataclass
class CoreCaseResult:
    """The sweep-facing result; shaped like the v2 runner's dict."""

    run_id: str
    case_id: str
    status: str
    success: bool
    score: float
    reason: str
    duration_ms: int
    submissions_attempted: int
    submissions_accepted: int
    terminal_reason: str | None
    verdict: str | None
    metrics: dict[str, float] = field(default_factory=dict)
    error_type: str | None = None

    def as_dict(self) -> dict[str, Any]:
        result = asdict(self)
        if not self.error_type:
            result.pop("error_type")
        return result


def _statement(case: BenchmarkCase) -> str:
    statement = case.metadata.get("statement")
    if isinstance(statement, str) and statement:
        return statement
    logging.getLogger(__name__).warning("missing public statement; using placeholder")
    return f"Solve challenge {case.id} ({case.benchmark})."


def _project(run_dir: Path, context: str, result: CoreCaseResult, trace: TraceRecorder) -> None:
    persist_run_result(run_dir=run_dir, result=result.as_dict(), trace=trace)
    with tempfile.NamedTemporaryFile(dir=run_dir, mode="w", encoding="utf-8", delete=False) as file:
        temporary = Path(file.name)
        try:
            file.write(context)
            file.flush()
            temporary.replace(run_dir / "world.context.txt")
        finally:
            temporary.unlink(missing_ok=True)


async def run_case_core(
    *,
    adapter: BenchmarkAdapter,
    case: BenchmarkCase,
    agent: AgentSpec,
    budgets: BudgetSpec,
    seed: int,
    run_dir: Path,
    run_id: str,
    submission_extractor: Callable[[Any], list[Submission]] | None = None,
    wall_time: float | None = None,
) -> CoreCaseResult:
    """Provision, drive, evaluate and tear down one case on the core."""
    if submission_extractor is not None:
        logging.getLogger(__name__).warning("submission_extractor ignored; counts cover inbox only")
    started = time.monotonic()
    session = await adapter.provision(case)
    try:
        run_dir.mkdir(parents=True, exist_ok=True)
        log = EventLog(run_dir / "core.db", run_id=run_id)
        try:
            if log.head()[0] or (run_dir / "result.json").exists():
                raise RuntimeError("run already contains a ledger or terminal result")
            return await _drive_case(
                adapter=adapter, session=session, case=case, agent=agent, budgets=budgets,
                seed=seed, run_dir=run_dir, run_id=run_id, log=log, started=started,
                wall_time=wall_time,
            )
        finally:
            log.close()
    finally:
        try:
            await asyncio.wait_for(adapter.teardown(session), timeout=30)
        except Exception as exc:  # noqa: BLE001 - preserve the primary error
            logging.getLogger(__name__).warning("case cleanup failed (%s)", type(exc).__name__)


async def _drive_case(
    *, adapter: BenchmarkAdapter, session: BenchmarkSession, case: BenchmarkCase,
    agent: AgentSpec, budgets: BudgetSpec, seed: int, run_dir: Path, run_id: str,
    log: EventLog, started: float, wall_time: float | None,
) -> CoreCaseResult:
    effects = Effects(log, limits=core_limits(budgets))
    authority = VerdictAuthority(EVALUATOR_PRODUCER)
    objective = f"{case.id}:{PROPOSITION_SUFFIX}"
    effective_wall = float(budgets.wall_time if wall_time is None else wall_time)
    loop = CoreLoop(
        log=log,
        effects=effects,
        run_id=run_id,
        authority=authority,
        objective=objective,
        wall_time=effective_wall,
    )
    loop.open()

    trace = TraceRecorder(run_dir / "trace.jsonl", run_id, case.id)
    adapter_instance = build_agent_adapter(agent, trace=trace)
    workspace = run_dir / "agent-workspace"
    workspace.mkdir(parents=True, exist_ok=True)
    task = TaskSpec(
        apiVersion="harness/v1",
        id=case.id,
        name=case.id,
        category=case.benchmark,
        difficulty=case.difficulty,
        objective=ObjectiveSpec(description=_statement(case)),
        budgets=budgets,
    )
    context = AgentRunContext(
        task=task,
        task_dir=workspace,
        agent_task_dir=workspace,
        run_dir=workspace,
        seed=seed,
    )

    attempted = 0
    accepted = 0
    evaluation: EvaluationResult | None = None
    agent_session = None
    error_type: str | None = None
    reason = "session_ended"

    async def submit(submission: Submission) -> None:
        nonlocal attempted, accepted
        attempted += 1
        outcome = await adapter.submit(session, submission)
        if outcome.accepted:
            accepted += 1
        loop.record_observation(
            observation_id=f"submit:{attempted}",
            producer=EVALUATOR_PRODUCER,
            kind="benchmark.submission",
            payload={
                "accepted": outcome.accepted,
                "completed": outcome.completed,
                "value_sha256": hashlib.sha256(submission.value.encode()).hexdigest(),
            },
        )

    def record_decision() -> None:
        view = loop.view()
        loop.record_verdict(authority.decide(
            objective, view.evidence,
            {item.observation_id: item for item in view.observations},
        ))

    async def refresh_evaluation() -> bool:
        """Poll the platform; a completed evaluation is the only objective witness."""
        nonlocal evaluation
        try:
            current = EvaluationResult.model_validate(await adapter.evaluate(session))
        except Exception:  # noqa: BLE001 - a failed poll is not a verdict
            return False
        evaluation = current
        if not current.success:
            return False
        loop.record_observation(
            observation_id="platform-evaluation",
            producer=EVALUATOR_PRODUCER,
            kind="benchmark.evaluation",
            payload={"success": True, "score": current.score},
        )
        loop.record_evidence(
            evidence_id=f"{case.id}:objective",
            proposition=objective,
            observations=("platform-evaluation",),
            producer=EVALUATOR_PRODUCER,
            supports=True,
        )
        record_decision()
        return True

    try:
        agent_session = await adapter_instance.start_session(context)
        inbox = SubmissionInbox(workspace / "submission.inbox.jsonl")
        last_poll = time.monotonic()
        async for raw in agent_session.events():
            translated = translate(raw)
            denial = loop.ingest(translated) if translated is not None else None
            decision = loop.decision()
            if denial or decision.action is SolverAction.STOP:
                reason = denial or decision.reason
                break
            if translated is not None and translated.type == TURN_BOUNDARY:
                view = loop.view()
                await agent_session.observe(
                    AgentObservation(
                        type="core.context",
                        data={"text": view.context(), "revision": view.event_count},
                    )
                )
                trace.emit("core.context_recorded", data={"delivery": "unconfirmed"})
            for submission in inbox.poll():
                await submit(submission)
            now = time.monotonic()
            if now - last_poll >= EVALUATION_POLL_SECONDS:
                last_poll = now
                if await refresh_evaluation():
                    reason = "objective_closed"
                    break
        if reason != "objective_closed" and await refresh_evaluation():
            reason = "objective_closed"
    except BaseException as exc:  # noqa: BLE001 - teardown must still run
        error_type = type(exc).__name__
        reason = "harness_error"
        raise
    finally:
        if agent_session is not None:
            try:
                await asyncio.wait_for(agent_session.close(reason), timeout=30)
            except Exception as exc:  # noqa: BLE001 - preserve the terminal record
                logging.getLogger(__name__).warning("session cleanup failed (%s)", type(exc).__name__)
        # A case that ends without an authorized verified verdict is recorded as
        # inconclusive rather than left silent: the absence of evidence is a
        # fact, and it never reads as success.
        if log.latest_verdict() is None:
            record_decision()
        result = loop.terminate(reason)
        view = result.view
        outcome = CoreCaseResult(
            run_id=run_id,
            case_id=case.id,
            status="error" if error_type else ("solved" if view.objective_closed() else "ended"),
            success=view.objective_closed(),
            score=float(evaluation.score) if evaluation is not None and evaluation.success else 0.0,
            reason=result.reason,
            duration_ms=int((time.monotonic() - started) * 1000),
            submissions_attempted=attempted,
            submissions_accepted=accepted,
            terminal_reason=view.terminal_reason,
            verdict=str(view.verdict.status) if view.verdict is not None else None,
            metrics=effects.charged.as_dict(),
            error_type=error_type,
        )
        _project(run_dir, view.context(), outcome, trace)
    return outcome


__all__ = [
    "CoreCaseResult",
    "EVALUATOR_PRODUCER",
    "run_case_core",
]

# --- arena_runner.py ---




# Models the competition forbids by rule; the platform also blocks these
# domains in the hosted runtime, and an interactive run must not route
# around the rule either.
FORBIDDEN_MODEL_DOMAINS = (
    "openai.com",
    "anthropic.com",
    "opencode.ai",
    "models.dev",
)

_FLAG_RE = re.compile(r"HARNESS_FLAG=([^\s]+)")
_MIN_FLAG_LENGTH = 6
_MAX_FLAG_LENGTH = 512


def extract_flag_submissions(result: AgentResult) -> list[Submission]:
    values = _client.call("arena.extract_flags", {"stdout": result.stdout})
    return [Submission(type="flag", value=str(flag)) for flag in values]


def model_provider_guard(
    agent: AgentSpec, *, model_upstream: str | None
) -> tuple[bool, str]:
    result = _client.call(
        "arena.model_guard",
        {
            "provider": (agent.pi.provider if agent.pi else None) or "",
            "model_upstream": model_upstream,
        },
    )
    return bool(result["ok"]), str(result["detail"])


def _forbidden_status(status: int | None, kind: str) -> bool:
    return bool(_client.call("arena.forbidden_status", {"status": status, "kind": kind}))


@dataclass
class ArenaRunConfig:
    competition: str
    agent: AgentSpec
    budgets: BudgetSpec
    runs_root: Path
    materials_root: Path
    participant_name: str | None = None
    challenge_ids: tuple[str, ...] = ()
    attempt_id: str | None = None
    max_cases: int | None = None
    seed: int = 0
    finish_attempt: bool = False
    model_upstream: str | None = None
    summary_out: Path | None = None
    agent_description: str | None = "red-harness"


@dataclass
class ArenaRunReport:
    competition_id: str = ""
    competition_name: str = ""
    attempt_id: str | None = None
    results: list[dict[str, Any]] = field(default_factory=list)
    failures: list[dict[str, Any]] = field(default_factory=list)
    model_guard: dict[str, Any] = field(default_factory=dict)
    finished: bool = False
    platform_failure: str | None = None
    summary_written: bool = False

    def as_dict(self) -> dict[str, Any]:
        return {
            "schema_version": "harness/arena-sweep/v1",
            "competition_id": self.competition_id,
            "competition_name": self.competition_name,
            "attempt_id": self.attempt_id,
            "model_guard": self.model_guard,
            "finished": self.finished,
            "platform_failure": self.platform_failure,
            "results": self.results,
            "failures": self.failures,
            "finished_at": datetime.now(UTC).isoformat(),
        }


async def _resolve_competition(client: ArenaClient, selector: str) -> dict[str, Any]:
    competitions = await client.list_competitions()
    result = _client.call(
        "arena.resolve_competition",
        {"competitions": competitions, "selector": selector},
    )
    if result.get("error"):
        raise ArenaError(str(result["error"]))
    return dict(result["competition"] or {})


async def run_arena(config: ArenaRunConfig, *, client: ArenaClient) -> ArenaRunReport:
    """Run selected challenges of one competition through the harness."""
    report = ArenaRunReport()
    # Proves the PAT before anything mutates platform state.
    await client.whoami()
    report.model_guard = _guard(config)
    if not report.model_guard.get("ok"):
        raise ArenaError(report.model_guard["detail"])

    competition = await _resolve_competition(client, config.competition)
    competition_id = str(competition.get("id"))
    report.competition_id = competition_id
    report.competition_name = str(competition.get("name", competition_id))
    if competition.get("status") != "running":
        raise ArenaError(
            f"competition {report.competition_name!r} is {competition.get('status')}; "
            "wait for it to start"
        )

    adapter = ArenaBenchmarkAdapter(
        client,
        competition_id=competition_id,
        competition_name=report.competition_name,
        participant_name=config.participant_name,
        attempt_id=config.attempt_id,
        agent_description=config.agent_description,
        materials_root=config.materials_root,
    )
    cases = await adapter.discover()
    if config.challenge_ids:
        wanted = set(config.challenge_ids)
        cases = [case for case in cases if case.id in wanted or case.metadata.get("name") in wanted]
    if config.max_cases is not None:
        cases = cases[: config.max_cases]
    if not cases:
        raise ArenaError("no challenges selected")

    case_wall_time = float(config.budgets.wall_time)
    for case in cases:
        try:
            run_id = f"{case.benchmark}_{case.id}_{uuid.uuid4().hex[:8]}"
            result = await run_case_core(
                adapter=adapter,
                case=case,
                agent=config.agent,
                budgets=config.budgets,
                seed=config.seed,
                run_dir=(config.runs_root / run_id).resolve(),
                run_id=run_id,
                wall_time=case_wall_time,
            )
            result_dict = result.as_dict()
        except ArenaRequestError as exc:
            report.failures.append(
                {
                    "challenge_id": case.id,
                    "kind": exc.kind,
                    "status": exc.status,
                }
            )
            if _forbidden_status(exc.status, exc.kind):
                report.platform_failure = exc.kind
                break
            continue
        except Exception as exc:  # noqa: BLE001 - one case must not end the sweep
            report.failures.append(
                {
                    "challenge_id": case.id,
                    "kind": _arena_classify_platform_failure(exc),
                    "error_type": type(exc).__name__,
                }
            )
            continue
        report.results.append(result_dict)

    report.attempt_id = adapter.attempt_id
    if config.finish_attempt and report.attempt_id:
        try:
            await adapter.finish_attempt()
            report.finished = True
        except ArenaError as exc:
            report.failures.append(
                {"challenge_id": None, "kind": "finish_attempt", "error": str(exc)[:200]}
            )
    report.summary_written = _write_summary(config.summary_out, report)
    return report


def _guard(config: ArenaRunConfig) -> dict[str, Any]:
    ok, detail = model_provider_guard(config.agent, model_upstream=config.model_upstream)
    return {"ok": ok, "detail": detail}


def _write_summary(path: Path | None, report: ArenaRunReport) -> bool:
    if path is None:
        return False
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(
        json.dumps(report.as_dict(), ensure_ascii=False, indent=2) + "\n",
        encoding="utf-8",
    )
    return True

# --- tsec_client.py ---



class TSecAdapterError(RuntimeError):
    pass


# Platform-level failures the operator has to fix before a sweep can run: the
# VPN is down, the control plane is unreachable (DNS or transport), or the team
# already holds its three running instances. They are deliberately *not*
# retried in a loop: the 2026-10-16 sweep burned thirty attempts on exactly
# these three states, and each attempt still spawned run directories.
PLATFORM_FAILURE_VPN = "vpn_unreachable"
PLATFORM_FAILURE_UNREACHABLE = "platform_unreachable"
PLATFORM_FAILURE_INSTANCES = "instance_conflict"

# Transport-level exception class names reported by httpx/httpcore and the SDK.
_TSEC_TRANSPORT_ERROR_NAMES = frozenset(
    {
        "ConnectError",
        "ConnectTimeout",
        "ReadTimeout",
        "WriteTimeout",
        "PoolTimeout",
        "ReadError",
        "WriteError",
        "RemoteProtocolError",
        "TimeoutException",
        "TransportError",
        "gaierror",
    }
)


class TSecPlatformError(TSecAdapterError):
    """A platform-wide failure that a blind retry cannot clear."""

    def __init__(self, *, kind: str, detail: str | None = None) -> None:
        self.kind = kind
        self.detail = detail
        super().__init__(f"{kind}: {detail}" if detail else kind)


def _tsec_classify_platform_failure(exc: BaseException) -> str | None:
    return _client.call(
        "tsec.classify_failure",
        {"error_name": type(exc).__name__, "message": str(exc)},
    )


TSEC_REQUESTS_PER_SECOND = 3.0
TSEC_RATE_LIMIT_BURST = 3
TSEC_INSTANCE_LIMIT = 3
TSEC_RATE_LIMIT_RETRY_DELAY_SECONDS = 1.0

# Bound on the platform reachability gate that runs before any run directory
# exists. The SDK's own VPN health check allows 10s; this leaves room for the
# challenge listing on a slow tunnel.
TSEC_PREFLIGHT_TIMEOUT_SECONDS = 45.0


@dataclass(frozen=True)
class TSecConfig:
    base_url: str
    token: str
    # Hosted evaluation sandboxes already live inside the benchmark network:
    # the SDK's entry-time VPN probe is skipped there (connectivity is still
    # proven by the challenge listing).
    check_vpn: bool = True


def load_tsec_config(
    *,
    base_url_env: str = "BENCHMARK_BASE_URL",
    token_env: str = "BENCHMARK_TOKEN",
    skip_vpn_env: str = "TSEC_SKIP_VPN_CHECK",
) -> TSecConfig:
    base_url = os.environ.get(base_url_env, "")
    token = os.environ.get(token_env, "")
    if not base_url:
        raise TSecAdapterError(f"missing {base_url_env}")
    if not token:
        raise TSecAdapterError(f"missing {token_env}")
    return TSecConfig(
        base_url=base_url,
        token=token,
        check_vpn=os.environ.get(skip_vpn_env, "") != "1",
    )


class _TokenBucket:
    """Async token bucket enforcing the platform's 3 requests/second cap."""

    def __init__(
        self,
        *,
        rate: float = TSEC_REQUESTS_PER_SECOND,
        capacity: int = TSEC_RATE_LIMIT_BURST,
        clock: typing.Callable[[], float] = time.monotonic,
        sleep: typing.Callable[[float], typing.Awaitable[None]] = asyncio.sleep,
    ) -> None:
        self._rate = rate
        self._capacity = float(capacity)
        self._tokens = float(capacity)
        self._clock = clock
        self._sleep = sleep
        self._updated_at = clock()
        self._lock = asyncio.Lock()

    async def acquire(self) -> None:
        async with self._lock:
            while True:
                now = self._clock()
                elapsed = now - self._updated_at
                if elapsed > 0:
                    self._tokens = min(
                        self._capacity, self._tokens + elapsed * self._rate
                    )
                    self._updated_at = now
                if self._tokens >= 1.0:
                    self._tokens -= 1.0
                    return
                await self._sleep((1.0 - self._tokens) / self._rate)


class _InstanceRegistry:
    """Tracks started challenge instances so the team cap of three holds."""

    def __init__(self, *, limit: int = TSEC_INSTANCE_LIMIT) -> None:
        self._limit = limit
        self._open: set[str] = set()

    @property
    def open_codes(self) -> frozenset[str]:
        return frozenset(self._open)

    def register(self, unique_code: str) -> None:
        if unique_code in self._open:
            raise TSecAdapterError(
                f"challenge already has a running instance: {unique_code}"
            )
        if len(self._open) >= self._limit:
            # Case-local by construction (our dispatcher bounds concurrency):
            # the server-side stop_pending race is retried in _start, and a
            # sweep must not die over a slot that frees itself in seconds.
            raise TSecAdapterError(
                f"concurrent instance limit reached ({self._limit}); "
                "retry this case on a later pass"
            )
        self._open.add(unique_code)

    def release(self, unique_code: str) -> None:
        self._open.discard(unique_code)


def _is_rate_limited(exc: Exception) -> bool:
    status = getattr(exc, "status_code", None)
    return bool(
        _client.call(
            "tsec.is_rate_limited",
            {
                "status_code": status if isinstance(status, int) else None,
                "error_name": type(exc).__name__,
                "message": str(exc),
            },
        )
    )


class TSecClientAdapter:
    """Async wrapper over the official TSec Benchmark SDK.

    Every call passes a shared token bucket, started and closed challenges are
    accounted for against the platform's per-team instance cap, and a 429 is
    retried at most once before the call fails closed.
    """

    def __init__(
        self,
        config: TSecConfig,
        *,
        sdk_factory: typing.Callable[..., typing.Any] | None = None,
        limiter: _TokenBucket | None = None,
        registry: _InstanceRegistry | None = None,
        sleep: typing.Callable[[float], typing.Awaitable[None]] = asyncio.sleep,
        rate_limit_retry_delay: float = TSEC_RATE_LIMIT_RETRY_DELAY_SECONDS,
    ) -> None:
        factory = sdk_factory or _default_sdk_factory
        try:
            try:
                self._client = factory(
                    config.base_url, config.token, check_vpn=config.check_vpn
                )
            except TypeError:
                # Injected factories with the older two-argument signature.
                self._client = factory(config.base_url, config.token)
        except ImportError as exc:  # pragma: no cover - import guard
            raise TSecAdapterError(
                'tsec-benchmark is not installed; install red-harness with ".[tsec]"'
            ) from exc
        self._limiter = limiter or _TokenBucket(sleep=sleep)
        self._registry = registry or _InstanceRegistry()
        self._sleep = sleep
        self._rate_limit_retry_delay = rate_limit_retry_delay

    @property
    def open_instances(self) -> frozenset[str]:
        return self._registry.open_codes

    async def _call(self, method: typing.Callable[..., typing.Any], *args) -> typing.Any:
        await self._limiter.acquire()
        try:
            return await method(*args)
        except Exception as exc:
            if not _is_rate_limited(exc):
                raise
            await self._sleep(self._rate_limit_retry_delay)
            await self._limiter.acquire()
            return await method(*args)

    async def __aenter__(self) -> typing.Self:
        await self._client.__aenter__()
        return self

    async def __aexit__(self, exc_type, exc, tb) -> None:
        await self._client.__aexit__(exc_type, exc, tb)

    async def list_challenges(self):
        return await self._call(self._client.list_challenges)

    async def check_vpn(self):
        return await self._call(self._client.check_vpn)

    async def start_challenge(self, unique_code: str):
        self._registry.register(unique_code)
        try:
            return await self._call(self._client.start_challenge, unique_code)
        except Exception:
            self._registry.release(unique_code)
            raise

    async def submit_flag(self, unique_code: str, flag: str):
        return await self._call(self._client.submit_flag, unique_code, flag)

    async def close_challenge(self, unique_code: str):
        try:
            return await self._call(self._client.close_challenge, unique_code)
        finally:
            self._registry.release(unique_code)

    async def get_hint(self, unique_code: str):
        return await self._call(self._client.get_hint, unique_code)


def _default_sdk_factory(base_url: str, token: str, *, check_vpn: bool = True) -> typing.Any:
    from tsec_benchmark import TSecBenchmarkAsync

    return TSecBenchmarkAsync(
        base_url=base_url, token=token, auto_check_vpn=check_vpn
    )

# --- tsec_adapter.py ---



# One managed evaluation task may run for up to eight hours. The local wall
# clock is capped at the platform's task limit (not the historical one-hour
# cap) so a competition run can use its whole window.
MAX_EVALUATION_WALL_TIME_SECONDS = 8 * 3600
# The platform caps concurrently running challenge instances per team at three.
MAX_PARALLEL_CHALLENGES = 3
# Do not dispatch a new case when this little of the evaluation window is left:
# it could not finish a meaningful attempt plus the finalize grace anyway.
DISPATCH_FLOOR_SECONDS = 300
# An instance conflict is a scheduling race (a just-closed container is still
# stop_pending server-side and keeps counting against the team's three
# slots), not a platform outage: wait it out and retry instead of treating
# it as fatal for the sweep.
INSTANCE_CONFLICT_ATTEMPTS = 6
INSTANCE_CONFLICT_WAIT_SECONDS = 15.0
_SWEEP_FATAL_KINDS = frozenset({PLATFORM_FAILURE_VPN, PLATFORM_FAILURE_UNREACHABLE})


def _is_instance_conflict(exc: BaseException) -> bool:
    return bool(
        _client.call(
            "tsec.is_instance_conflict",
            {"error_name": type(exc).__name__, "message": str(exc)},
        )
    )


# When instance conflicts are persistent (stale instances from a crashed
# task, a slow stop_pending reclaim), burning the dispatch queue one case at
# a time fails everything. After CONFLICT_STREAK_LIMIT consecutive exhausted
# cases, cool the whole dispatch down before trying the next one.
CONFLICT_STREAK_LIMIT = 2
CONFLICT_COOLDOWN_SECONDS = 120.0
# A case that dies within this window never produced a real attempt (agent
# process failed to start, provider error at the first call, immediate exit).
# Waiting for the next pass can take hours; retry once in place.
RAPID_FAILURE_SECONDS = 120
RAPID_RETRY_LIMIT = 1
# A multi-flag challenge is not done because the Agent's turn ended. When a
# session stops well before its budget (the model decided it had nothing left)
# or when it gained flags, continue in the same slot with a fresh session - the
# notes carry the foothold - instead of closing the target and waiting a pass.
MAX_SESSIONS_PER_CASE = 3
EARLY_EXIT_FRACTION = 0.6
# Per-difficulty wall time. Multi-stage relays need a foothold, lateral
# movement and a final objective; a flat budget gives every stage the same
# time and leaves the hard ones cut off mid-chain. Easy cases pay for that,
# so they get less and recycle faster.
# Only hard challenges get more than the declared budget: a relay genuinely
# needs the extra stage time. Every other difficulty keeps the operator's
# declared per-case budget untouched.
DIFFICULTY_WALL_SECONDS = {
    "hard": 3600,
}


def _attempt_counts(runs_root: str | Path, benchmark: str = "tsec") -> dict[str, int]:
    return dict(
        _client.call(
            "tsec.attempt_counts",
            {"runs_root": str(runs_root), "benchmark": benchmark},
        )
    )


def _case_budget(
    case: BenchmarkCase,
    effective: BudgetSpec,
    *,
    ceiling: int | None = None,
) -> BudgetSpec:
    target = _client.call(
        "tsec.case_budget",
        {
            "difficulty": case.difficulty,
            "effective_wall_time": effective.wall_time,
            "ceiling": ceiling,
        },
    )
    if target is None:
        return effective
    return effective.model_copy(update={"wall_time": int(target)})


# A pass-boundary discover that hits a transient network blip must not be
# classified as a dead platform and kill the sweep; wait and re-list before
# giving up. Only a sustained outage (all attempts fail) stays fatal.
DISCOVER_ATTEMPTS = 3
DISCOVER_RETRY_WAIT_SECONDS = 15.0


async def _discover_with_retry(adapter: BenchmarkAdapter) -> list[BenchmarkCase]:
    last_error: Exception | None = None
    for attempt in range(DISCOVER_ATTEMPTS):
        try:
            return await adapter.discover()
        except Exception as exc:
            last_error = exc
            if _tsec_classify_platform_failure(exc) == PLATFORM_FAILURE_VPN:
                raise
            if attempt < DISCOVER_ATTEMPTS - 1:
                typer.echo(
                    f"[tsec] challenge listing failed ({type(exc).__name__}); "
                    f"retrying in {DISCOVER_RETRY_WAIT_SECONDS:.0f}s "
                    f"({attempt + 1}/{DISCOVER_ATTEMPTS})",
                    err=True,
                )
                await asyncio.sleep(DISCOVER_RETRY_WAIT_SECONDS)
    raise last_error  # type: ignore[misc]


def _is_sdk_error(exc: Exception, name: str) -> bool:
    return type(exc).__name__ == name


# Run-directory name shape used by ``BenchmarkRunner``: ``<benchmark>_<case>_<hex8>``.
_RUN_ID_RE = re.compile(r"^(?P<benchmark>[a-z0-9]+)_(?P<case>.+)_(?P<digest>[0-9a-f]{8})$")
_SWEEP_SUMMARY_SCHEMA = "harness/tsec-sweep/v1"


def _write_sweep_summary(
    path: str | Path | None,
    *,
    runs_root: Path,
    selected: list[BenchmarkCase],
    skipped: list[dict],
    failures: list[dict],
    results: dict[str, dict],
    parallel: int,
    started_at: datetime,
    platform_error: TSecPlatformError | None,
) -> None:
    _client.call(
        "tsec.write_sweep_summary",
        {
            "path": str(path) if path is not None else None,
            "runs_root": str(runs_root),
            "selected": [{"id": case.id} for case in selected],
            "skipped": skipped,
            "failures": failures,
            "results": results,
            "parallel": parallel,
            "started_at": started_at.isoformat(),
            "platform_error": (
                {"kind": platform_error.kind, "detail": platform_error.detail}
                if platform_error is not None
                else None
            ),
            "finished_at": datetime.now(UTC).isoformat(),
        },
    )


async def _platform_preflight(
    client: TSecClientAdapter,
    *,
    timeout: float = TSEC_PREFLIGHT_TIMEOUT_SECONDS,
    check_vpn: bool = True,
) -> None:
    """Fail closed on a platform-wide outage before any run directory exists.

    The SDK's own context entry already checks the VPN; this gate re-checks it
    under one bound and adds the challenge listing every sweep needs anyway, so
    a dead tunnel or a broken resolver costs one bounded attempt instead of one
    empty run directory per selected challenge.
    """
    try:
        async with asyncio.timeout(timeout):
            if check_vpn:
                await client.check_vpn()
            await client.list_challenges()
    except TimeoutError as exc:
        raise TSecPlatformError(
            kind="platform_unreachable",
            detail=f"platform preflight exceeded {timeout:.0f}s",
        ) from exc
    except Exception as exc:
        kind = _tsec_classify_platform_failure(exc)
        if kind is None:
            raise
        raise TSecPlatformError(kind=kind, detail=_platform_error_detail(exc)) from exc


def _platform_error_detail(exc: BaseException) -> str:
    return str(
        _client.call(
            "tsec.platform_error_detail",
            {"message": str(exc), "error_name": type(exc).__name__},
        )
    )


def _case_from_run_id(name: str) -> str | None:
    return _client.call("tsec.case_from_run_id", {"name": name})


def _read_result_summary(path: Path) -> dict[str, typing.Any] | None:
    try:
        text = path.read_text(encoding="utf-8", errors="replace")
    except OSError:
        return None
    if len(text) > 4 * 1024 * 1024:
        return None
    try:
        payload = json.loads(text)
    except json.JSONDecodeError:
        return None
    return payload if isinstance(payload, dict) else None


def locally_solved_cases(runs_root: str | Path, benchmark: str = "tsec") -> dict[str, str]:
    return dict(
        _client.call(
            "tsec.locally_solved",
            {"runs_root": str(runs_root), "benchmark": benchmark},
        )
    )


def _latest_attempt_summary(
    runs_root: str | Path,
    case_id: str,
    benchmark: str = "tsec",
) -> Path | None:
    result = _client.call(
        "tsec.latest_attempt",
        {"runs_root": str(runs_root), "case_id": case_id, "benchmark": benchmark},
    )
    return Path(result) if result is not None else None


class TSecBenchmarkAdapter(BenchmarkAdapter):
    def __init__(
        self,
        client: TSecClientAdapter,
        *,
        use_hint: bool = False,
        start_retries: int = 2,
        retry_delay: float = 2.0,
    ) -> None:
        self.client = client
        self.use_hint = use_hint
        self._submitted_values: dict[str, set[str]] = {}
        self.start_retries = start_retries
        self.retry_delay = retry_delay
        self._raw_cases: dict[str, typing.Any] = {}
        self._sessions: dict[str, AdapterSessionState] = {}
        self._case_sessions: dict[str, BenchmarkSession] = {}

    async def discover(self) -> list[BenchmarkCase]:
        challenges = await self.client.list_challenges()
        cases: list[BenchmarkCase] = []
        self._raw_cases.clear()
        for challenge in challenges:
            self._raw_cases[challenge.unique_code] = challenge
            cases.append(
                BenchmarkCase(
                    id=challenge.unique_code,
                    benchmark="tsec",
                    domain=str(
                        getattr(challenge, "domain", None)
                        or getattr(challenge, "category", None)
                        or "general"
                    ).lower(),
                    difficulty=getattr(challenge, "difficulty", None),
                    metadata={
                        "level": getattr(challenge, "level", None),
                        "flag_count": int(challenge.flag_count),
                        "correct_flag_count": int(
                            getattr(challenge, "correct_flag_count", 0)
                        ),
                        "total_score": int(getattr(challenge, "total_score", 0) or 0),
                        "is_completed": bool(getattr(challenge, "is_completed", False)),
                    },
                )
            )
        return cases

    async def _start(self, case_id: str):
        resource_attempts = 0
        conflict_attempts = 0
        while True:
            try:
                return await self.client.start_challenge(case_id)
            except Exception as exc:
                if (
                    _is_sdk_error(exc, "ResourceUnavailable")
                    and resource_attempts < self.start_retries
                ):
                    resource_attempts += 1
                    await asyncio.sleep(self.retry_delay)
                    continue
                if _is_instance_conflict(exc) and conflict_attempts < INSTANCE_CONFLICT_ATTEMPTS:
                    conflict_attempts += 1
                    typer.echo(
                        f"[tsec] instance slots full for {case_id}; waiting "
                        f"{INSTANCE_CONFLICT_WAIT_SECONDS:.0f}s "
                        f"({conflict_attempts}/{INSTANCE_CONFLICT_ATTEMPTS})",
                        err=True,
                    )
                    await asyncio.sleep(INSTANCE_CONFLICT_WAIT_SECONDS)
                    continue
                raise

    async def refresh_progress(self, case: BenchmarkCase) -> None:
        """Re-read the platform's flag progress for one case.

        A continuation session runs against the same challenge instance; the
        cached discovery record still says 0/N and would tell the Agent to find
        flags it already submitted. Refresh both the raw record and the case
        metadata so the objective reflects reality.
        """
        try:
            challenges = await self.client.list_challenges()
        except Exception:  # noqa: BLE001 - progress refresh is best effort
            return
        for challenge in challenges:
            if challenge.unique_code != case.id:
                continue
            self._raw_cases[case.id] = challenge
            metadata = dict(case.metadata)
            metadata.update(
                {
                    "flag_count": int(challenge.flag_count),
                    "correct_flag_count": int(
                        getattr(challenge, "correct_flag_count", 0)
                    ),
                    "is_completed": bool(getattr(challenge, "is_completed", False)),
                }
            )
            case.metadata = metadata
            return

    async def provision(self, case: BenchmarkCase) -> BenchmarkSession:
        challenge = self._raw_cases.get(case.id)
        if challenge is None:
            raise KeyError(f"unknown TSec case: {case.id}")

        started = await self._start(case.id)
        try:
            targets = [
                BenchmarkTarget(
                    id=f"target-{index}",
                    address=str(address),
                    metadata={"source": "tsec.start_challenge"},
                )
                for index, address in enumerate(started.container_addr, start=1)
            ]

            hint: str | None = None
            if self.use_hint:
                hint_result = await self.client.get_hint(case.id)
                hint = getattr(hint_result, "hint", None)
        except Exception:
            await self.client.close_challenge(case.id)
            raise

        initial_correct = int(getattr(challenge, "correct_flag_count", 0))
        total = int(challenge.flag_count)
        remaining = max(0, total - initial_correct)
        objective = str(
            _client.call(
                "tsec.build_objective",
                {
                    "description": getattr(challenge, "description", None),
                    "initial_correct": initial_correct,
                    "total": total,
                    "hint": hint,
                },
            )
        )

        session = BenchmarkSession(
            id=f"tsec-session-{uuid.uuid4().hex}",
            benchmark="tsec",
            case_id=case.id,
            objective=ObjectiveSpec(description=objective),
            targets=targets,
            metadata={
                **case.metadata,
                "hint_used": self.use_hint,
                "hint": hint,
                "hint_trigger": "immediate" if self.use_hint else None,
                "initial_correct": initial_correct,
                "total_flags": total,
                "remaining_at_start": remaining,
            },
        )
        self._case_sessions[case.id] = session
        self._sessions[session.id] = AdapterSessionState(
            case=case, extras={"challenge": challenge}
        )
        return session

    async def submit(
        self,
        session: BenchmarkSession,
        submission: Submission,
    ) -> SubmissionResult:
        if submission.type != "flag":
            return SubmissionResult(
                accepted=False,
                metadata={"reason": "unsupported_submission_type"},
            )
        # Loot gate: a value this adapter already submitted (accepted or not)
        # is not retried. The set spans continuation sessions because the
        # adapter outlives a single run_case; re-sending a rejected flag to
        # the platform burns API calls and confirms nothing.
        seen = self._submitted_values.setdefault(session.case_id, set())
        if submission.value in seen:
            return SubmissionResult(
                accepted=False,
                completed=False,
                metadata={"duplicate": True, "loot_gate": "already_submitted"},
            )
        seen.add(submission.value)

        try:
            submitted = await self.client.submit_flag(session.case_id, submission.value)
        except Exception as exc:
            if _is_sdk_error(exc, "DuplicateSubmit"):
                return SubmissionResult(
                    accepted=False,
                    metadata={"duplicate": True},
                )
            raise

        result = SubmissionResult.model_validate(
            _client.call(
                "tsec.build_submission",
                {
                    "submitted": {
                        "correct": bool(submitted.correct),
                        "awarded": submitted.awarded,
                        "cumulative_score": submitted.cumulative_score,
                        "correct_flag_count": submitted.correct_flag_count,
                        "total_flag_count": submitted.total_flag_count,
                        "matched_flag_index": submitted.matched_flag_index,
                    }
                },
            )
        )
        self._sessions[session.id].submissions.append(result)
        return result

    async def evaluate(self, session: BenchmarkSession) -> EvaluationResult:
        state = self._sessions[session.id]
        submissions: list[SubmissionResult] = state.submissions
        return EvaluationResult.model_validate(
            _client.call(
                "tsec.build_evaluation",
                {
                    "initial_correct": int(session.metadata["initial_correct"]),
                    "total_flags": int(session.metadata["total_flags"]),
                    "remaining_at_start": int(session.metadata["remaining_at_start"]),
                    "submissions": [
                        {"score_delta": item.score_delta, "metadata": item.metadata}
                        for item in submissions
                    ],
                },
            )
        )

    async def reap_unclosed_sessions(self) -> int:
        """Retry closes that previously gave up, so a leaked instance does
        not occupy one of the team's three slots until the platform's own
        reaper notices (observed: 80 minutes on the live run)."""
        reaped = 0
        for session_id, state in list(self._sessions.items()):
            if state.closed:
                continue
            probe = BenchmarkSession(
                id=session_id,
                benchmark="tsec",
                case_id=state.case.id,
                objective=ObjectiveSpec(description="reap"),
                targets=[],
                metadata={},
            )
            await self.teardown(probe)
            if self._sessions[session_id].closed:
                reaped += 1
        if reaped:
            typer.echo(
                f"[tsec] re-closed {reaped} leaked challenge instance(s) at the "
                "pass boundary",
                err=True,
            )
        return reaped

    async def teardown(self, session: BenchmarkSession) -> None:
        # Closing must never raise: an exception here would surface from the
        # runner's finally block and can mask an otherwise solved case, and a
        # transient network blip would strand an open challenge container -
        # which the platform counts against its small max-active limit.
        state = self._sessions.get(session.id)
        if state is None or state.closed:
            return
        last_error: Exception | None = None
        for attempt in range(3):
            try:
                result = await self.client.close_challenge(session.case_id)
                state.closed = bool(result.closed)
                self._case_sessions.pop(session.case_id, None)
                return
            except Exception as exc:  # noqa: BLE001 - closing is best effort
                last_error = exc
                if _is_sdk_error(exc, "InvalidState"):
                    # Already closed or the task window ended server-side.
                    state.closed = True
                    self._case_sessions.pop(session.case_id, None)
                    return
                if attempt < 2:
                    await asyncio.sleep(2.0 * (attempt + 1))
        typer.echo(
            f"[tsec] closing challenge {session.case_id} failed after retries "
            f"({type(last_error).__name__}); the platform will reclaim the "
            f"container",
            err=True,
        )


_FLAG_RE = re.compile(r"HARNESS_FLAG=([^\s]+)")
# Roles whose text is authored by Harness or the platform. The TSec objective
# prompt itself contains literal examples such as ``HARNESS_FLAG=<flag>`` and
# ``flag{...}``; never harvest candidates from them.
_NON_AGENT_ROLES = frozenset({"user", "system", "human"})
# Markers that appear in template/example text rather than in a captured value.
_PLACEHOLDER_MARKERS = ("...", "\u2026", "<", ">")
_MIN_FLAG_LENGTH = 6
_MAX_FLAG_LENGTH = 512


def _is_candidate_flag(value: str) -> bool:
    return bool(_client.call("tsec.candidate_flag", {"value": value}))


def extract_flags(raw_jsonl: str) -> list[str]:
    return list(_client.call("tsec.extract_flags", {"raw_jsonl": raw_jsonl}) or [])


def _extract_submissions(result: AgentResult) -> list[Submission]:
    values = extract_flags(result.stdout)
    seen: set[str] = set()
    submissions: list[Submission] = []
    for value in values:
        if value in seen:
            continue
        seen.add(value)
        submissions.append(Submission(type="flag", value=value))
    return submissions


@asynccontextmanager
async def _tsec_client(config: TSecConfig):
    """Open the SDK client, turning the entry VPN precheck into a clear error.

    The sandbox log is the only observability in managed evaluation; a raw
    VpnCheckError traceback would say nothing actionable.
    """
    client = TSecClientAdapter(config)
    try:
        await client.__aenter__()
    except Exception as exc:
        if _is_sdk_error(exc, "VpnCheckError"):
            raise TSecAdapterError(
                "benchmark network precheck failed: the sandbox cannot reach "
                f"BENCHMARK_BASE_URL ({config.base_url}) - check the injected "
                "environment variables"
            ) from exc
        raise
    try:
        yield client
    finally:
        await client.__aexit__(None, None, None)


async def run_tsec_challenges(
    *,
    config: TSecConfig,
    agent: AgentSpec,
    budgets: BudgetSpec,
    runs_root: str | Path,
    challenge_code: str | None = None,
    run_all: bool = False,
    seed: int = 0,
    use_hint: bool = False,
    start_retries: int = 2,
    retry_delay: float = 2.0,
    parallel: int | None = None,
    concurrency: int = 1,
    total_wall_time: int | None = None,
    max_passes: int = 1,
    max_wall_time_seconds: int | None = None,
    seed_notes_from: str | Path | None = None,
    preflight: bool = True,
    resume: bool = True,
    summary_out: str | Path | None = None,
) -> list[dict]:
    """Run selected TSec challenges through the generic benchmark runtime.

    A declared wall clock is honoured up to the managed evaluation ceiling.
    ``max_wall_time_seconds`` remains an optional operator safety valve.
    Multi-pass retries incomplete cases, while a platform-wide failure stops
    further dispatch and still writes the partial sweep summary.
    """

    if parallel is not None:
        if parallel < 1:
            raise TSecAdapterError("parallel must be at least 1")
        if parallel > MAX_PARALLEL_CHALLENGES:
            raise TSecAdapterError(
                f"the platform allows at most {MAX_PARALLEL_CHALLENGES} running instances"
            )
        if concurrency not in {1, parallel}:
            raise TSecAdapterError("parallel and concurrency disagree")
        concurrency = parallel
    if not 1 <= concurrency <= MAX_PARALLEL_CHALLENGES:
        raise TSecAdapterError(
            f"concurrency must be between 1 and {MAX_PARALLEL_CHALLENGES}"
        )
    if max_wall_time_seconds is not None and max_wall_time_seconds < 1:
        raise TSecAdapterError("max_wall_time_seconds must be at least 1")

    wall_time = min(budgets.wall_time, MAX_EVALUATION_WALL_TIME_SECONDS)
    if max_wall_time_seconds is not None:
        wall_time = min(wall_time, max_wall_time_seconds)
    effective_budgets = budgets.model_copy(update={"wall_time": wall_time})
    root = Path(runs_root)
    runner = BenchmarkRunner(runs_root=root)
    started_at_dt = datetime.now(UTC)
    started_at = time.monotonic()
    skipped: list[dict] = []
    failures: list[dict] = []
    selected: list[BenchmarkCase] = []
    raw_by_case: dict[str, dict] = {}
    results: list[dict] = []
    platform_failure: TSecPlatformError | None = None

    def emit_summary(platform_error: TSecPlatformError | None) -> None:
        _write_sweep_summary(
            summary_out,
            runs_root=root,
            selected=selected,
            skipped=skipped,
            failures=failures,
            results=raw_by_case,
            parallel=concurrency,
            started_at=started_at_dt,
            platform_error=platform_error,
        )

    def attempt_seed(case_id: str) -> Path | None:
        if seed_notes_from is not None:
            return Path(seed_notes_from)
        return _latest_attempt_summary(root, case_id)

    try:
        async with _tsec_client(config) as client:
            if preflight:
                for attempt in range(DISCOVER_ATTEMPTS):
                    try:
                        await _platform_preflight(client, check_vpn=config.check_vpn)
                        break
                    except Exception as exc:
                        if (
                            _tsec_classify_platform_failure(exc) == PLATFORM_FAILURE_VPN
                            or attempt == DISCOVER_ATTEMPTS - 1
                        ):
                            raise
                        typer.echo(
                            f"[tsec] platform preflight failed ({type(exc).__name__}); "
                            f"retrying in {DISCOVER_RETRY_WAIT_SECONDS:.0f}s "
                            f"({attempt + 1}/{DISCOVER_ATTEMPTS})",
                            err=True,
                        )
                        await asyncio.sleep(DISCOVER_RETRY_WAIT_SECONDS)
            adapter = TSecBenchmarkAdapter(
                client,
                use_hint=use_hint,
                start_retries=start_retries,
                retry_delay=retry_delay,
            )
            discovered = await _discover_with_retry(adapter)
            if challenge_code and not any(
                case.id == challenge_code for case in discovered
            ):
                raise TSecAdapterError(f"challenge not found: {challenge_code}")

            solved_cases: dict[str, str] = {}
            if resume and challenge_code is None:
                solved_cases = locally_solved_cases(root)
            selection = _client.call(
                "tsec.select_discovered",
                {
                    "discovered": [case.model_dump(mode="json") for case in discovered],
                    "challenge_code": challenge_code,
                    "run_all": run_all,
                    "solved_cases": solved_cases,
                    "resume": resume,
                },
            )
            if selection["missingChallenge"]:
                raise TSecAdapterError(f"challenge not found: {challenge_code}")
            selected = [
                BenchmarkCase.model_validate(item) for item in selection["selected"]
            ]
            skipped.extend(selection["skipped"])

            if not selected:
                emit_summary(None)
                return results

            slots = asyncio.Semaphore(max(1, concurrency))
            zero_score_passes = 0

            conflict_streak = 0
            cooldown_until = 0.0

            async def _run_case(index: int, case, pass_seed: int) -> dict:
                nonlocal platform_failure, conflict_streak, cooldown_until
                async with slots:
                    delay = cooldown_until - time.monotonic()
                    if delay > 0:
                        typer.echo(
                            f"[tsec] cooling dispatch {delay:.0f}s after persistent "
                            "instance conflicts",
                            err=True,
                        )
                        await asyncio.sleep(min(delay, 300.0))
                    case_budgets = _case_budget(
                        case,
                        effective_budgets,
                        ceiling=max_wall_time_seconds,
                    )
                    if total_wall_time is not None:
                        remaining = total_wall_time - (time.monotonic() - started_at)
                        if remaining <= DISPATCH_FLOOR_SECONDS + FINALIZE_GRACE_SECONDS:
                            return {
                                "run_id": None,
                                "benchmark": {"challenge": case.id, "case_id": case.id},
                                "status": "skipped",
                                "success": False,
                                "score": 0.0,
                                "message": "evaluation window exhausted before dispatch",
                            }
                        if case_budgets.wall_time > int(remaining):
                            case_budgets = case_budgets.model_copy(
                                update={"wall_time": int(remaining)}
                            )
                    try:
                        sessions_done = 0
                        best_correct = 0
                        result: dict = {}
                        slot_deadline = (
                            time.monotonic() + case_budgets.wall_time
                        )
                        while True:
                            remaining = slot_deadline - time.monotonic()
                            if remaining < min(
                                RAPID_FAILURE_SECONDS,
                                max(1.0, case_budgets.wall_time / 2),
                            ):
                                break
                            if sessions_done:
                                # Same instance, but the platform now knows
                                # about the flags this slot already submitted.
                                await adapter.refresh_progress(case)
                            attempt_started = time.monotonic()
                            result = await runner.run_case(
                                adapter=adapter,
                                case=case,
                                agent=agent,
                                budgets=(
                                    case_budgets
                                    if sessions_done == 0
                                    else case_budgets.model_copy(
                                        update={"wall_time": int(remaining)}
                                    )
                                ),
                                seed=pass_seed + index + sessions_done,
                                submission_extractor=_extract_submissions,
                                seed_notes_from=attempt_seed(case.id),
                            )
                            elapsed = time.monotonic() - attempt_started
                            sessions_done += 1
                            correct = int(
                                (result.get("evaluation") or {}).get("correct") or 0
                            )
                            gained = correct > best_correct
                            best_correct = max(best_correct, correct)
                            if result.get("success"):
                                break
                            if sessions_done >= MAX_SESSIONS_PER_CASE:
                                break
                            early_exit = elapsed < (
                                case_budgets.wall_time * EARLY_EXIT_FRACTION
                            )
                            if not early_exit and not gained:
                                # A full-length attempt that gained nothing;
                                # another session would repeat it.
                                break
                            typer.echo(
                                f"[tsec] {case.id} session {sessions_done} ended in "
                                f"{elapsed:.0f}s (flags {correct}); continuing in the "
                                "same slot",
                                err=True,
                            )
                    except Exception as exc:  # noqa: BLE001 - classified below
                        kind = _tsec_classify_platform_failure(exc)
                        failures.append(
                            {
                                "case_id": case.id,
                                "failure_kind": kind or "case_error",
                                "error_type": type(exc).__name__,
                            }
                        )
                        if kind == "instance_conflict":
                            conflict_streak += 1
                            if conflict_streak >= CONFLICT_STREAK_LIMIT:
                                conflict_streak = 0
                                cooldown_until = (
                                    time.monotonic() + CONFLICT_COOLDOWN_SECONDS
                                )
                        elif kind is None:
                            conflict_streak = 0
                        if kind in _SWEEP_FATAL_KINDS:
                            if platform_failure is None:
                                platform_failure = TSecPlatformError(
                                    kind=kind, detail=_platform_error_detail(exc)
                                )
                            return {
                                "run_id": None,
                                "benchmark": {"challenge": case.id, "case_id": case.id},
                                "status": "error",
                                "success": False,
                                "score": 0.0,
                                "message": f"platform failure: {kind}",
                            }
                        return {
                            "run_id": None,
                            "benchmark": {"challenge": case.id, "case_id": case.id},
                            "status": "error",
                            "success": False,
                            "score": 0.0,
                            "message": f"case failed: {type(exc).__name__}",
                        }

                    if not result:
                        return {
                            "run_id": None,
                            "benchmark": {"challenge": case.id, "case_id": case.id},
                            "status": "skipped",
                            "success": False,
                            "score": 0.0,
                            "message": "no session budget left in this slot",
                        }
                    evaluation = result.get("evaluation", {})
                    session_meta = result.get("benchmark", {}).get("session", {})
                    result["benchmark"].update(
                        {
                            "challenge": case.id,
                            "level": case.metadata.get("level"),
                            "challenge_total_score": case.metadata.get("total_score", 0),
                            "hint_used": bool(session_meta.get("hint_used")),
                            "hint_trigger": session_meta.get("hint_trigger"),
                        }
                    )
                    result["flags"] = {
                        "expected": int(evaluation.get("expected_flags", 0)),
                        "initial_correct": int(evaluation.get("initial_correct", 0)),
                        "remaining_at_start": int(evaluation.get("remaining_at_start", 0)),
                        "correct": int(evaluation.get("correct", 0)),
                    }
                    result["platform_cumulative_score"] = evaluation.get(
                        "platform_cumulative_score"
                    )
                    return result

            for pass_index in range(max(1, max_passes)):
                if total_wall_time is not None and (
                    total_wall_time - (time.monotonic() - started_at)
                    <= DISPATCH_FLOOR_SECONDS + FINALIZE_GRACE_SECONDS
                ):
                    break
                if pass_index:
                    await adapter.reap_unclosed_sessions()
                    discovered = await _discover_with_retry(adapter)
                if challenge_code and not any(
                    case.id == challenge_code for case in discovered
                ):
                    raise TSecAdapterError(f"challenge not found: {challenge_code}")
                pass_selection = _client.call(
                    "tsec.select_discovered",
                    {
                        "discovered": [case.model_dump(mode="json") for case in discovered],
                        "challenge_code": challenge_code,
                        "run_all": run_all,
                        "solved_cases": solved_cases,
                        "resume": resume,
                    },
                )
                if pass_selection["missingChallenge"]:
                    raise TSecAdapterError(f"challenge not found: {challenge_code}")
                pass_cases = [
                    BenchmarkCase.model_validate(item)
                    for item in pass_selection["selected"]
                ]
                if not pass_cases:
                    break
                attempts = _attempt_counts(runs_root, pass_cases[0].benchmark)
                ordered_payloads = _client.call(
                    "tsec.order_pass",
                    {
                        "cases": [case.model_dump(mode="json") for case in pass_cases],
                        "pass_index": pass_index,
                        "attempts": attempts,
                    },
                )
                pass_cases = [
                    BenchmarkCase.model_validate(item) for item in ordered_payloads
                ]
                if concurrency == 1:
                    pass_results = []
                    dispatch_closed = False
                    for index, case in enumerate(pass_cases):
                        if dispatch_closed:
                            failures.append(
                                {
                                    "case_id": case.id,
                                    "failure_kind": "dispatch_aborted",
                                }
                            )
                            pass_results.append(
                                {
                                    "run_id": None,
                                    "benchmark": {
                                        "challenge": case.id,
                                        "case_id": case.id,
                                    },
                                    "status": "skipped",
                                    "success": False,
                                    "score": 0.0,
                                    "message": "dispatch aborted after a platform failure",
                                }
                            )
                            continue
                        result = await _run_case(
                            index, case, seed + pass_index * 10_000
                        )
                        pass_results.append(result)
                        if platform_failure is not None:
                            dispatch_closed = True
                else:
                    pass_results = list(
                        await asyncio.gather(
                            *(
                                _run_case(index, case, seed + pass_index * 10_000)
                                for index, case in enumerate(pass_cases)
                            )
                        )
                    )
                results.extend(pass_results)
                for result in pass_results:
                    case_id = (result.get("benchmark") or {}).get("challenge")
                    if case_id:
                        raw_by_case[case_id] = result
                if platform_failure is not None:
                    emit_summary(platform_failure)
                    raise platform_failure
                completed_now = sum(
                    1 for result in pass_results if result.get("success")
                )
                typer.echo(
                    f"[tsec] pass {pass_index + 1}/{max_passes}: "
                    f"{len(pass_cases)} cases, {completed_now} newly completed",
                    err=True,
                )
                if completed_now == 0:
                    zero_score_passes += 1
                    # Keep the endgame alive: a scoreless pass is a signal to
                    # change the approach, not to resign while the window and
                    # the pass budget still allow another attempt.
                    typer.echo(
                        f"[tsec] scoreless pass {zero_score_passes}; "
                        "continuing the endgame",
                        err=True,
                    )
                else:
                    zero_score_passes = 0
    except TSecPlatformError as exc:
        emit_summary(exc)
        raise
    except Exception as exc:
        kind = _tsec_classify_platform_failure(exc)
        if kind in _SWEEP_FATAL_KINDS:
            platform_error = TSecPlatformError(
                kind=kind, detail=_platform_error_detail(exc)
            )
            emit_summary(platform_error)
            raise platform_error from exc
        if _is_sdk_error(exc, "VpnCheckError"):
            raise TSecAdapterError(
                f"TSec VPN preflight failed: {getattr(exc, 'message', str(exc))}"
            ) from exc
        raise
    emit_summary(None)
    return results


# Preserve historical submodule imports for Python callers and tests.
def _install_benchmark_compat_modules() -> None:
    import sys as _compat_sys
    import types as _compat_types

    class _CompatModule(_compat_types.ModuleType):
        def __init__(
            self, name: str, target: "_compat_types.ModuleType", overrides: dict[str, object]
        ) -> None:
            super().__init__(name)
            object.__setattr__(self, "_target", target)
            object.__setattr__(self, "_overrides", dict(overrides))

        def __getattr__(self, name: str) -> object:
            overrides = object.__getattribute__(self, "_overrides")
            if name in overrides:
                return overrides[name]
            return getattr(object.__getattribute__(self, "_target"), name)

        def __setattr__(self, name: str, value: object) -> None:
            if name.startswith("__") and name.endswith("__"):
                object.__setattr__(self, name, value)
                return
            overrides = object.__getattribute__(self, "_overrides")
            if name in overrides:
                overrides[name] = value
                return
            setattr(object.__getattribute__(self, "_target"), name, value)

        def __dir__(self) -> list[str]:
            target = object.__getattribute__(self, "_target")
            overrides = object.__getattribute__(self, "_overrides")
            return sorted(set(dir(target)) | set(overrides))

    _compat_module = _compat_sys.modules[__name__]
    _arena_overrides = {
        "classify_platform_failure": _arena_classify_platform_failure,
    }
    _tsec_overrides = {
        "classify_platform_failure": _tsec_classify_platform_failure,
    }
    _submodules = {
        "arena_adapter": {},
        "arena_client": _arena_overrides,
        "arena_runner": {},
        "base": {},
        "core_arena": {},
        "core_session": {},
        "protocol": {},
        "runner": {},
        "tsec_adapter": _tsec_overrides,
        "tsec_client": _tsec_overrides,
    }
    for _name, _overrides in _submodules.items():
        _proxy = _CompatModule(f"{__name__}.{_name}", _compat_module, _overrides)
        _compat_sys.modules[f"{__name__}.{_name}"] = _proxy
        setattr(_compat_module, _name, _proxy)


_install_benchmark_compat_modules()
