# ruff: noqa: E401, E701, E702, I001
"""Benchmark compatibility adapter over the TypeScript benchmark core."""
from __future__ import annotations
from .ts_runtime import RpcClient; import asyncio; import base64; import contextlib; import json; import logging; import math; import os; import shutil; import tempfile; import time; import typing
import uuid; from collections.abc import Awaitable, Callable, Sequence; from contextlib import asynccontextmanager; from dataclasses import asdict, dataclass, field; from datetime import UTC, datetime; from pathlib import Path
from typing import Any, Mapping, Protocol; import httpx; import typer; from pydantic import BaseModel, Field, ValidationError; from .agent import AgentResult, AgentRunContext, build_agent_adapter
from .agent_workspace import seed_notes_from_attempt, sync_agent_workspace; from .budget import FINALIZE_GRACE_SECONDS, UsageMetrics, enforced_budget_limits; from .core import CoreLoop, Effects, EventLog, SolverAction, VerdictAuthority
from .models import AgentSpec, BudgetSpec, ObjectiveSpec, TaskSpec; from .progress import ProgressLedger; from .runtime import SolverRuntime, bootstrap_solver
from .runtime.checkpoint import persist_control_state, run_action_owner, save_session_checkpoint; from .runtime.evidence import persist_objective_verdict
from .runtime.executors import (ExecutorSessionPlan, FindingsArchive, fold_session_progress, plan_executor_sessions, prepare_executor_directories, prepare_shared_findings)
from .runtime.lifecycle import RunLifecycle, settle_with_trace, transition_with_trace; from .runtime.projections import finalize_world_goal, network_result, run_summary, world_result; from .runtime.results import persist_run_result
from .secureio import JsonlCursor, open_beneath; from .session import AgentObservation, AgentSession; from .solver_loop import missing_summary_sections; from .trace import TraceRecorder, sanitize_observability_data
from .verification import ObservationRecord; from .world import Entity, Failure, Goal, Observation, SQLiteWorldRepository, WorldRepository; _BENCHMARK_ENGINE = Path(__file__).resolve().with_name("benchmark") / "engine.mjs"
_client = RpcClient(_BENCHMARK_ENGINE, label="benchmark core")
def _call(_op: str, /, **args: Any) -> Any: return _client.call(_op, args)
class BenchmarkCase(BaseModel): id: str = Field(min_length=1); benchmark: str = Field(min_length=1); domain: str = "general"; difficulty: str | None = None; metadata: dict[str, Any] = Field(default_factory=dict)
class BenchmarkTarget(BaseModel): id: str = Field(min_length=1); address: str = Field(min_length=1); metadata: dict[str, Any] = Field(default_factory=dict)
class BenchmarkSession(BaseModel): id: str = Field(min_length=1); benchmark: str = Field(min_length=1); case_id: str = Field(min_length=1); objective: ObjectiveSpec; targets: list[BenchmarkTarget] = Field(default_factory=list); metadata: dict[str, Any] = Field(default_factory=dict)
class Submission(BaseModel): type: str = Field(min_length=1); value: str = Field(min_length=1); metadata: dict[str, Any] = Field(default_factory=dict)
class SubmissionResult(BaseModel): accepted: bool; score_delta: float = 0.0; completed: bool = False; metadata: dict[str, Any] = Field(default_factory=dict)
class EvaluationResult(BaseModel): success: bool; score: float = 0.0; message: str | None = None; milestones: dict[str, bool] = Field(default_factory=dict); metadata: dict[str, Any] = Field(default_factory=dict)
@dataclass
class AdapterSessionState:
    case: BenchmarkCase; submissions: list[SubmissionResult] = field(default_factory=list); closed: bool = False; extras: dict[str, Any] = field(default_factory=dict)
class BenchmarkAdapter(Protocol):
    async def discover(self) -> list[BenchmarkCase]: ...
    async def provision(self, case: BenchmarkCase) -> BenchmarkSession: ...
    async def submit(self, session: BenchmarkSession, submission: Submission) -> SubmissionResult: ...
    async def evaluate(self, session: BenchmarkSession) -> EvaluationResult: ...
    async def teardown(self, session: BenchmarkSession) -> None: ...
MAX_POLL_CHUNK_BYTES = 1024 * 1024
class SubmissionInbox(JsonlCursor):
    def __init__(self, path: Path) -> None:
        super().__init__(path); self.seen: set[tuple[str, str]] = set()
    def poll(self) -> list[Submission]:
        submissions: list[Submission] = []
        for line in self._lines(MAX_POLL_CHUNK_BYTES):
            try: submission = Submission.model_validate(json.loads(line))
            except (json.JSONDecodeError, ValueError): continue
            key = (submission.type, submission.value)
            if key in self.seen: continue
            self.seen.add(key); submissions.append(submission)
        return submissions
TOOL_EFFECT, TURN_BOUNDARY = "tool", "agent.settled"
@dataclass(frozen=True, slots=True)
class CoreEvent: type: str; data: dict[str, Any]; event_id: str | None = None
def tool_payload(tool_call_id: str, tool: str | None) -> dict[str, Any]: return _client.call("core_session.tool_payload", {"tool_call_id": tool_call_id, "tool": tool})
def tool_action_id(tool_call_id: str, tool: str | None) -> str: return _client.call("core_session.tool_action_id", {"tool_call_id": tool_call_id, "tool": tool})
def translate(event: Any) -> CoreEvent | None:
    event_type = str(getattr(event, "type", "")); data = getattr(event, "data", None)
    if not event_type or not isinstance(data, Mapping): return None
    event_id = getattr(event, "event_id", None); result = _client.call("core_session.translate", {"type": event_type, "data": dict(data), "event_id": event_id if isinstance(event_id, str) else None})
    return None if result is None else CoreEvent(str(result["type"]), dict(result["data"]), result.get("event_id"))
def core_limits(budgets: Any) -> dict[str, float]:
    data = budgets.model_dump() if hasattr(budgets, "model_dump") else dict(budgets or {}); return {str(key): float(value) for key, value in _client.call("core_session.core_limits", {"budgets": data}).items()}
ARENA_DEFAULT_BASE_URL = "https://cyber-arena.chaitin.cn"; PRODUCT_PREFIX = "/v1"; SOLVER_PREFIX = "/openapi/v1"; ARENA_SOURCE_HEADER = {"X-Arena-Source": "api"}
DEFAULT_TIMEOUT_SECONDS = 30.0; RATE_LIMIT_RETRY_DELAY_SECONDS = 1.0
PLATFORM_FAILURE_AUTH = "auth_failed"; PLATFORM_FAILURE_FORBIDDEN = "forbidden"; PLATFORM_FAILURE_UNREACHABLE = "platform_unreachable"
FAILURE_STATEMENT_HIDDEN = "statement_hidden"; FAILURE_ENVIRONMENT_LIMIT = "environment_limit"; FAILURE_DUPLICATE = "duplicate"; FAILURE_ATTEMPT_CLOSED = "attempt_closed"; FAILURE_RATE_LIMITED = "rate_limited"
class ArenaError(RuntimeError): pass
class ArenaPlatformError(ArenaError):
    def __init__(self, *, kind: str, detail: str | None = None) -> None:
        self.kind = kind; self.detail = detail; super().__init__(f"{kind}: {detail}" if detail else kind)
class ArenaRequestError(ArenaError):
    def __init__(self, *, status: int | None, kind: str, detail: str, body: Any = None) -> None:
        self.status = status; self.kind = kind; self.detail = detail; self.body = body; super().__init__(f"{kind} ({status}): {detail}")
def _arena_classify_platform_failure(exc: BaseException) -> str | None:
    return _client.call("arena.classify_failure", {"platform_kind": exc.kind if isinstance(exc, ArenaPlatformError) else None, "error_name": type(exc).__name__, "timeout_or_connection": isinstance(exc, (TimeoutError, ConnectionError))})
def _body_text(body: Any) -> str: return _client.call("arena.body_text", {"body": body})
def _error_kind(status: int, body: Any) -> str: return _client.call("arena.error_kind", {"status": status, "body": body})
@dataclass(frozen=True)
class ArenaConfig:
    base_url: str; token: str; timeout: float = DEFAULT_TIMEOUT_SECONDS; source: str = "api"
    def solver_base_url(self) -> str: return self.base_url.rstrip("/") + SOLVER_PREFIX
def load_arena_config(*, token_env: str = "ARENA_TOKEN", base_url_env: str = "ARENA_API_URL") -> ArenaConfig:
    token = os.environ.get(token_env, "").strip()
    if not token: raise ArenaError(f"missing {token_env}")
    base_url = os.environ.get(base_url_env, "").strip() or ARENA_DEFAULT_BASE_URL; validated = _client.call("arena.validate_base_url", {"base_url": base_url})
    if validated is None: raise ArenaError(f"{base_url_env} must be an http(s) URL")
    return ArenaConfig(base_url=str(validated), token=token)
@dataclass
class _SolverAuth: base_url: str; token: str = field(repr=False); attempt_id: str | None = None
class ArenaClient:
    def __init__(self, config: ArenaConfig, *, transport: httpx.AsyncBaseTransport | None = None, sleep: Any = asyncio.sleep) -> None:
        self.config = config; self._transport = transport; self._sleep = sleep; self._solver: _SolverAuth | None = None; self._client: httpx.AsyncClient | None = None
    async def __aenter__(self) -> ArenaClient:
        self._client = httpx.AsyncClient(transport=self._transport, timeout=self.config.timeout); return self
    async def __aexit__(self, *exc_info: object) -> None: await self.close()
    async def close(self) -> None:
        if self._client is not None: await self._client.aclose(); self._client = None
    def _http(self) -> httpx.AsyncClient:
        if self._client is None: raise ArenaError("arena client is not open")
        return self._client
    async def _request(self, method: str, path: str, *, json_body: Any = None, params: dict[str, Any] | None = None, headers: dict[str, str] | None = None, token: str | None = None, solver: bool = False, retry_rate_limit: bool = True) -> Any:
        if solver and self._solver is None: raise ArenaError("solver API credential is not set")
        plan = _call("arena.request_plan", path=path, solver=solver, config_base_url=self.config.base_url, config_token=self.config.token, token=token, solver_base_url=self._solver.base_url if self._solver else None, solver_token=self._solver.token if self._solver else None, extra_headers=headers or {})
        try: response = await self._http().request(method, plan["url"], json=json_body, params=params, headers=plan["headers"])
        except httpx.HTTPError as exc: raise ArenaPlatformError(kind=PLATFORM_FAILURE_UNREACHABLE, detail=type(exc).__name__) from exc
        if response.status_code == 429 and retry_rate_limit:
            await self._sleep(RATE_LIMIT_RETRY_DELAY_SECONDS); return await self._request(method, path, json_body=json_body, params=params, headers=headers, token=token, solver=solver, retry_rate_limit=False)
        body = self._decode(response)
        if response.is_success: return body
        raise ArenaRequestError(status=response.status_code, kind=_error_kind(response.status_code, body), detail=_body_text(body), body=body)
    @staticmethod
    def _decode(response: httpx.Response) -> Any:
        if not response.content: return None
        try: return response.json()
        except (json.JSONDecodeError, UnicodeDecodeError): return response.text[:2000]
    async def _api(self, op: str, **args: Any) -> Any:
        spec = _call("arena.request_spec", op=op, args=args); value = await self._request(spec["method"], spec["path"], json_body=spec.get("json_body"), params=spec.get("params"), headers=spec.get("headers"), solver=bool(spec.get("solver", False)))
        shape = spec.get("shape")
        if shape == "solver_help": return value if isinstance(value, str) else json.dumps(value, ensure_ascii=False)
        return _call("arena.shape_response", value=value, shape=shape or "")
    async def register_participant(self, competition_id: str, *, name: str | None = None, participant_id: str | None = None, kind: str | None = None) -> dict[str, Any]:
        if not participant_id and not name: raise ArenaError("register_participant requires a name or participant id")
        return await self._api("register_participant", competition_id=competition_id, name=name, participant_id=participant_id, kind=kind)
    async def set_solver_auth(self, *, attempt_id: str, token: str) -> None:
        self._solver = _SolverAuth(base_url=self.config.solver_base_url(), token=token, attempt_id=attempt_id)
    @property
    def has_solver_auth(self) -> bool: return self._solver is not None
    @property
    def solver_token_value(self) -> str | None: return None if self._solver is None else self._solver.token
def _arena_api_method(op: str, *params: str):
    async def method(self: ArenaClient, *args: Any, **kwargs: Any) -> Any:
        if len(args) > len(params): raise TypeError(f"{op}() takes at most {len(params)} positional arguments")
        bound = dict(zip(params, args)) | kwargs; missing = [name for name in params if name not in bound]
        if missing: raise TypeError(f"{op}() missing required argument: {missing[0]!r}")
        return await self._api(op, **bound)
    method.__name__ = op; return method
for _op, _params in _call("arena.client_methods").items(): setattr(ArenaClient, _op, _arena_api_method(_op, *_params))
def monotonic() -> float: return time.monotonic()
ARENA_BENCHMARK = "arena"; MAX_STATEMENT_CHARS = 24_000; MAX_HANDOUT_FILES = 32; MAX_HANDOUT_BYTES = 8 * 1024 * 1024; MAX_TOTAL_HANDOUT_BYTES = 64 * 1024 * 1024
class ArenaBenchmarkAdapter:
    def __init__(self, client: ArenaClient, *, competition_id: str, competition_name: str | None = None, participant_name: str | None = None, execution: str = "local", attempt_id: str | None = None, agent_description: str | None = None, materials_root: Path | None = None) -> None:
        self.client = client; self.competition_id = competition_id; self.competition_name = competition_name or competition_id
        self.participant_name = participant_name; self.execution = execution; self.agent_description = agent_description
        self.materials_root = materials_root; self._attempt_id = attempt_id; self._participant_id: str | None = None
        self._attempt: dict[str, Any] = {}; self._states: dict[str, AdapterSessionState] = {}
    @property
    def attempt_id(self) -> str | None: return self._attempt_id
    async def ensure_attempt(self) -> str:
        if self._attempt_id:
            attempt = await self.client.get_attempt(self._attempt_id); message = _call("arena.attempt_rejection", attempt_id=self._attempt_id, attempt=attempt)
            if message is not None: raise ArenaError(str(message))
            self._attempt = attempt; return self._attempt_id
        reusable = _call("arena.select_reusable_attempt", attempts=await self.client.list_my_attempts(), competition_id=self.competition_id)
        if reusable is not None:
            self._attempt_id = str(reusable["attempt_id"]); self._attempt = dict(reusable["attempt"]); return self._attempt_id
        participant_id = await self._ensure_participant(); attempt = await self.client.create_attempt(self.competition_id, participant_id=participant_id, execution=self.execution, agent_description=self.agent_description, idempotency_key=f"harness-{self.competition_id}"); candidate = _call("arena.attempt_id", attempt=attempt)
        if not candidate: raise ArenaError("createAttempt returned no attempt id")
        self._attempt_id = str(candidate); self._attempt = attempt; return self._attempt_id
    async def _ensure_participant(self) -> str:
        if self._participant_id: return self._participant_id
        existing = _call("arena.select_participant", participants=await self.client.list_my_participants(), competition_id=self.competition_id)
        if existing is not None: self._participant_id = str(existing); return self._participant_id
        participant = await self.client.register_participant(self.competition_id, name=self.participant_name or "harness", kind="interactive"); value = _call("arena.participant_id", participant=participant)
        if not isinstance(value, str) or not value: raise ArenaError("registerParticipant returned no participant id")
        self._participant_id = value; return value
    async def ensure_solver(self) -> str:
        attempt_id = await self.ensure_attempt()
        if self.client.has_solver_auth: return attempt_id
        token = _call("arena.solver_token", body=await self.client.solver_token(attempt_id))
        if not token: raise ArenaError("solver-token response carried no token")
        await self.client.set_solver_auth(attempt_id=attempt_id, token=str(token)); return attempt_id
    async def discover(self) -> list[BenchmarkCase]:
        competition = await self.client.get_competition(self.competition_id); challenges = await self.client.list_competition_challenges(self.competition_id)
        result = _call("arena.discover", competition=competition, challenges=challenges, competition_id=self.competition_id, competition_name=self.competition_name); self.competition_name = str(result["competition_name"])
        return [BenchmarkCase.model_validate(item) for item in result["cases"]]
    async def provision(self, case: BenchmarkCase) -> BenchmarkSession:
        attempt_id = await self.ensure_solver(); start = await self._start_challenge(case.id)
        try: return await self._prepare(case, attempt_id, start)
        except BaseException: await self._release(attempt_id, case.id); raise
    async def _prepare(self, case: BenchmarkCase, attempt_id: str, start: dict[str, Any]) -> BenchmarkSession:
        solver_entry = await self._solver_entry(case); statement, handouts = await self._materials(case, solver_entry); access = await self._access(attempt_id)
        plan = _call("arena.prepare_session", competition_name=self.competition_name, competition_id=self.competition_id, case_id=case.id, case_domain=case.domain, case_metadata=case.metadata, solver_entry=solver_entry, statement=statement, handouts=handouts, access=access, solver_base_url=self.client.config.solver_base_url(), attempt_id=attempt_id, solver_token=self.client.solver_token_value or "(not rendered)", attempt_short=attempt_id[:8], case_short=case.id[:8])
        session = BenchmarkSession(id=str(plan["session_id"]), benchmark=ARENA_BENCHMARK, case_id=case.id, objective=ObjectiveSpec(description=str(plan["objective"])), targets=self._targets(case, access, start), metadata=dict(plan["metadata"]))
        self._states[session.id] = AdapterSessionState(case=case); return session
    async def submit(self, session: BenchmarkSession, submission: Submission) -> SubmissionResult:
        if submission.type != "flag": return SubmissionResult.model_validate(_call("arena.unsupported_submission"))
        attempt_id = self._require_attempt(session); challenge_id = self._challenge_id(session, submission)
        try: body = await self.client.submit_flag(attempt_id, challenge_id=challenge_id, flag=submission.value)
        except ArenaRequestError as exc:
            failed = _call("arena.request_failure_result", kind=exc.kind)
            if failed is not None: return SubmissionResult.model_validate(failed)
            raise
        result = SubmissionResult.model_validate(_call("arena.parse_submission", body=body)); state = self._states.get(session.id)
        if state is not None: state.submissions.append(result)
        return result
    async def evaluate(self, session: BenchmarkSession) -> EvaluationResult:
        attempt_id = self._require_attempt(session); entries = await self.client.solver_list_challenges()
        entry = self._match_entry(entries, challenge_id=session.case_id, code=session.metadata.get("arena_unique_code"))
        if entry is None: raise ArenaError("the attempt challenge list did not contain this challenge")
        return EvaluationResult.model_validate(_call("arena.parse_evaluation", entry=entry, attempt_id=attempt_id, challenge_id=session.case_id))
    async def teardown(self, session: BenchmarkSession) -> None:
        state = self._states.get(session.id)
        if state is not None and state.closed: return
        attempt_id, challenge_id = session.metadata.get("arena_attempt_id"), session.metadata.get("arena_challenge_id")
        if isinstance(attempt_id, str) and isinstance(challenge_id, str):
            closed = await self._release(attempt_id, challenge_id)
            if state is not None: state.closed = closed
    async def _release(self, attempt_id: str, challenge_id: str) -> bool:
        try: await asyncio.wait_for(self.client.control_environment(attempt_id, "close", challenge_id=challenge_id), timeout=30); return True
        except Exception as exc:  # noqa: BLE001 - keep original failure
            logging.getLogger(__name__).warning("environment close unconfirmed (%s)", type(exc).__name__); return False
    async def finish_attempt(self) -> None:
        attempt_id = await self.ensure_attempt()
        if self.client.has_solver_auth:
            try: await self.client.solver_finish()
            except ArenaError: pass
        await self.client.close_attempt(attempt_id)
    async def report(self) -> dict[str, Any]: return await self.client.get_report(await self.ensure_attempt())
    def _require_attempt(self, session: BenchmarkSession) -> str:
        attempt_id = session.metadata.get("arena_attempt_id") or self._attempt_id
        if not isinstance(attempt_id, str) or not attempt_id: raise ArenaError("session has no Arena attempt id")
        return attempt_id
    @staticmethod
    def _challenge_id(session: BenchmarkSession, submission: Submission) -> str:
        value = _call("arena.submission_challenge_id", submission_metadata=submission.metadata, session_metadata=session.metadata, case_id=session.case_id)
        if not isinstance(value, str) or not value: raise ArenaError("submission carries no challenge id")
        return value
    async def _start_challenge(self, challenge_id: str) -> dict[str, Any]:
        attempt_id = await self.ensure_attempt()
        try: return await self.client.control_environment(attempt_id, "start", challenge_id=challenge_id)
        except ArenaRequestError as exc:
            failure = _call("arena.start_failure", kind=exc.kind, status=exc.status)
            if failure["treat_as_started"]: return {}
            if failure["message"] is not None: raise ArenaError(str(failure["message"])) from exc
            raise
    async def _access(self, attempt_id: str) -> dict[str, Any]:
        try: return await self.client.get_access(attempt_id)
        except ArenaError: return {}
    async def _solver_entry(self, case: BenchmarkCase) -> dict[str, Any]:
        entries = await self.client.solver_list_challenges(); return self._match_entry(entries, challenge_id=case.id, code=None, name=case.metadata.get("name")) or {}
    @staticmethod
    def _match_entry(entries: list[dict[str, Any]], *, challenge_id: str, code: Any = None, name: Any = None) -> dict[str, Any] | None:
        return _call("arena.match_entry", entries=entries, challenge_id=challenge_id, code=code, name=name)
    async def _materials(self, case: BenchmarkCase, solver_entry: dict[str, Any]) -> tuple[str, list[dict[str, Any]]]:
        code = str(_call("arena.solver_code", solver_entry=solver_entry, case_id=case.id)); body = await self.client.solver_files(code); view = _call("arena.materials_view", solver_entry=solver_entry, body=body, case_id=case.id)
        handouts = await self._download_handouts(case, code, body) if self.materials_root is not None else list(view["handouts"]); return str(view["statement"]), handouts
    async def _download_handouts(self, case: BenchmarkCase, code: str, listing: Any) -> list[dict[str, Any]]:
        plan = _call("arena.handout_plan", competition_id=self.competition_id, case_id=case.id, has_materials_root=self.materials_root is not None, listing=listing, max_files=MAX_HANDOUT_FILES)
        if plan["error"]: raise ArenaError(str(plan["error"]))
        root = Path(self.materials_root) / self.competition_id / case.id; root.mkdir(parents=True, exist_ok=True); resolved_root = root.resolve(); relative_paths = plan["relative_paths"]; saved: list[dict[str, Any]] = []; total = 0
        for relative in relative_paths or []:
            relative = str(relative); data, encoded = _decode_download(await self.client.solver_download_file(code, relative))
            if data is None: continue
            size = _call("arena.accept_handout_size", size=len(data), total=total, max_file=MAX_HANDOUT_BYTES, max_total=MAX_TOTAL_HANDOUT_BYTES); total = int(size["total"])
            if not size["allowed"]: continue
            target = (root / relative).resolve()
            if resolved_root not in target.parents and target != resolved_root: continue
            target.parent.mkdir(parents=True, exist_ok=True); target.write_bytes(data)
            saved.append({"path": relative, "size": len(data), "encoding": encoded, "local": str(target)})
        return saved
    @staticmethod
    def _targets(case: BenchmarkCase, access: dict[str, Any], start: dict[str, Any]) -> list[BenchmarkTarget]:
        return [BenchmarkTarget.model_validate(item) for item in _call("arena.build_targets", case_id=case.id, access=access, start=start)]
def _decode_download(payload: Any) -> tuple[bytes | None, str]:
    result = _client.call("arena.decode_download", {"payload": payload}); data = result.get("data_base64")
    return (base64.b64decode(data) if isinstance(data, str) else None, str(result.get("encoding", "unknown")))
__all__ = ["ARENA_BENCHMARK", "ArenaBenchmarkAdapter", "FAILURE_DUPLICATE"]; _logger = logging.getLogger(__name__); SubmissionExtractor = Callable[[AgentResult], list[Submission]]
BENCHMARK_TEARDOWN_TIMEOUT_SECONDS = 30.0; BENCHMARK_SUBMISSION_DUE_FRACTION = 0.5
async def _evaluate_benchmark(adapter: BenchmarkAdapter, session: BenchmarkSession, *, timeout: float) -> EvaluationResult:
    try: raw = await asyncio.wait_for(adapter.evaluate(session), timeout=max(timeout, 0.001))
    except TimeoutError as exc: raise RuntimeError("benchmark evaluator timed out") from exc
    if isinstance(raw, EvaluationResult): result = raw
    else:
        if not isinstance(raw, dict) or not _client.call("runner.valid_raw_evaluation", {"raw": raw}):
            raise TypeError("benchmark evaluator returned an inconsistent result")
        try: result = EvaluationResult.model_validate(raw)
        except (ValidationError, TypeError, ValueError) as exc: raise TypeError("benchmark evaluator returned an inconsistent result") from exc
    if not math.isfinite(result.score) or result.score < 0: raise ValueError("benchmark evaluator returned an inconsistent score")
    return result
def _submission_hash(value: str) -> str: return str(_client.call("runner.submission_hash", {"value": value}))
@dataclass
class _ExecutorRuntime:
    plan: ExecutorSessionPlan; task: TaskSpec; runtime: SolverRuntime; progress_path: Path; submission_inbox: SubmissionInbox
    session: Any = None; result: AgentResult | None = None; status: str = "pending"; completed: bool = False; submissions: int = 0
    first_submission_at: float | None = None; summary_missing_sections: list[str] = field(default_factory=list)
    retired_results: list[AgentResult] = field(default_factory=list); restarts: int = 0; restart_briefs: list[dict[str, Any]] = field(default_factory=list)
async def _session_identity(session: AgentSession) -> str | None:
    try: cursor = await session.checkpoint()
    except Exception:  # noqa: BLE001 - identity is telemetry, not control
        return None
    return cursor.session_id or None
def _archive_session_transcript(*, workspace: Path, attempt: int) -> None:
    for name, archived in (("agent.stdout.log", f"agent.stdout.restart-{attempt}.log"), ("events.jsonl", f"events.restart-{attempt}.jsonl")):
        try:
            with open_beneath(workspace, Path(name), "rb") as source, open_beneath(workspace, Path(archived), "wb") as destination: shutil.copyfileobj(source, destination)
        except FileNotFoundError: continue
        except OSError as exc: _logger.warning("could not archive Pi transcript %s: %s", name, type(exc).__name__)
_CONTEXT_BRIEF_SECTIONS = ("Established facts", "Ruled out", "Open intents")
def _empty_brief_sections(brief: str) -> list[str]: return list(_client.call("runner.empty_brief_sections", {"brief": brief}) or [])
def _notes_file_count(workspace: Path) -> int: notes_dir = workspace / "notes"; return sum(1 for path in notes_dir.rglob("*") if path.is_file()) if notes_dir.is_dir() else 0
async def _restart_session(*, executor: _ExecutorRuntime, run_context: AgentRunContext, adapter_instance: Any, reason: str, trace: TraceRecorder) -> bool:
    loop, progress = executor.runtime.loop, executor.runtime.progress
    _, brief = loop.write_carry_forward_brief(reason); previous = executor.session
    plan = _call("runner.restart_plan", reason=reason, restarts=executor.restarts, brief=brief, notes_count=_notes_file_count(executor.plan.workspace), empty_sections=_empty_brief_sections(brief), from_session=await _session_identity(previous)); event_base = dict(plan["event_base"])
    try: await previous.close(f"context-restart:{reason}"); retired = await previous.result()
    except Exception as exc:  # noqa: BLE001 - keep the run, lose only the reset
        trace.emit("solver.context_restart", actor="harness", data=_call("runner.restart_event", **{**event_base, "to_session": None, "error_type": type(exc).__name__, "stage": "close"})); return False
    executor.retired_results.append(retired); progress.record_context_restart(); _archive_session_transcript(workspace=executor.plan.workspace, attempt=int(plan["attempt"]))
    try: executor.session = await adapter_instance.start_session(run_context)
    except Exception as exc:  # noqa: BLE001
        trace.emit("solver.context_restart", actor="harness", data=_call("runner.restart_event", **{**event_base, "to_session": None, "error_type": type(exc).__name__, "stage": "start"})); return False
    executor.restarts = int(plan["attempt"]); executor.restart_briefs.append(plan["record"])
    success = {**event_base, "degraded": False, "restart": executor.restarts, "to_session": await _session_identity(executor.session)}; trace.emit("solver.context_restart", actor="harness", data=_call("runner.restart_event", **success))
    await executor.session.observe(AgentObservation(type="solver.context_restart", data=plan["observation"])); return True
def _merge_results(results: Sequence[AgentResult]) -> AgentResult:
    merged = _call("runner.merge_results", results=[{"returncode": r.returncode, "timed_out": r.timed_out, "budget_exceeded": r.budget_exceeded, "metrics": r.metrics.as_dict()} for r in results]); return AgentResult(returncode=int(merged["returncode"]), timed_out=bool(merged["timed_out"]), budget_exceeded=merged.get("budget_exceeded"), stdout="", stderr="", metrics=UsageMetrics(**merged["metrics"]))
async def _race_sessions(runtimes: Sequence[_ExecutorRuntime], launch: Callable[[_ExecutorRuntime], Awaitable[None]], trace: TraceRecorder) -> None:
    tasks = {asyncio.create_task(launch(item), name=f"executor:{item.plan.executor_id}"): item for item in runtimes}; pending, failures, won = set(tasks), [], False
    try:
        while pending:
            done, pending = await asyncio.wait(pending, return_when=asyncio.FIRST_COMPLETED)
            for task in done:
                item = tasks[task]
                try: await task
                except asyncio.CancelledError: raise
                except Exception as exc:  # noqa: BLE001 - one session must not end the race.
                    item.status = "error"; failures.append(exc)
                    trace.emit("executor.session.error", actor="harness", data=_call("runner.race_error_event", executor_id=item.plan.executor_id, error_type=type(exc).__name__, kind="error"))
                if item.completed: won = True
            if won: break
        if won:
            for task in pending: tasks[task].status = "cancelled"; task.cancel()
        for task in list(pending):
            try: await task
            except asyncio.CancelledError:
                current = asyncio.current_task()
                if current is not None and current.cancelling(): raise
            except Exception as exc:  # noqa: BLE001 - losers may fail while stopping.
                trace.emit("executor.session.stop_error", actor="harness", data=_call("runner.race_error_event", executor_id=tasks[task].plan.executor_id, error_type=type(exc).__name__, kind="stop_error"))
        if not won and failures and len(failures) == len(runtimes): raise failures[0]
    finally:
        for task in tasks:
            if not task.done(): task.cancel()
        await asyncio.gather(*tasks, return_exceptions=True)
class BenchmarkRunner:
    def __init__(self, *, runs_root: str | Path) -> None: self.runs_root = Path(runs_root)
    async def _consume_session(self, *, executor: _ExecutorRuntime, planned: ExecutorSessionPlan, run_context: AgentRunContext, adapter_instance: Any, trace: TraceRecorder, world: WorldRepository, archive: FindingsArchive | None, submit_candidate: Callable[[Submission, _ExecutorRuntime | None], Awaitable[bool]]) -> bool:
        session = executor.session
        async for event in session.events():
            decision = await executor.runtime.loop.process_event(session, event); await save_session_checkpoint(run_dir=planned.root, session=session, world_revision=world.revision, progress=executor.runtime.progress, processed_event_ids=executor.runtime.loop.processed_event_ids)
            for submission in executor.submission_inbox.poll():
                executor.submissions += 1
                if await submit_candidate(submission, executor): executor.completed = True; await session.close("objective-complete"); break
            if archive is not None: archive.snapshot()
            if executor.completed: return False
            restart_reason = executor.runtime.progress.context_restart_due()
            if restart_reason is not None:
                restarted = await _restart_session(executor=executor, run_context=run_context, adapter_instance=adapter_instance, reason=restart_reason, trace=trace)
                if not restarted: await executor.session.close("context-restart-failed"); return False
                await persist_control_state(run_dir=planned.root, session=executor.session, world_revision=world.revision, progress=executor.runtime.progress, processed_event_ids=executor.runtime.loop.processed_event_ids); return True
            if decision.action.value == "stop": await session.close(f"solver-stop:{decision.reason}"); return False
        return False
    async def run_case(self, *, adapter: BenchmarkAdapter, case: BenchmarkCase, agent: AgentSpec, budgets: BudgetSpec, seed: int, submission_extractor: SubmissionExtractor, seed_notes_from: Path | None = None) -> dict:
        if agent.network == "environment":
            raise ValueError("externally provisioned benchmarks do not provide a Harness environment network; configure the Pi container with network: host or a future benchmark network")
        run_id = f"{case.benchmark}_{case.id}_{uuid.uuid4().hex[:8]}"; run_dir = (self.runs_root / run_id).resolve()
        session = await adapter.provision(case)
        try:
            run_dir.mkdir(parents=True, exist_ok=False); plan = plan_executor_sessions(agent=agent, budgets=budgets, run_dir=run_dir); prepare_executor_directories(plan)
            if seed_notes_from is not None:
                for planned_session in plan.sessions: seed_notes_from_attempt(workspace=planned_session.workspace, previous_run_dir=seed_notes_from)
            shared_findings = prepare_shared_findings(plan); archive = FindingsArchive(run_dir=run_dir) if plan.competing else None
            trace = TraceRecorder(run_dir / "trace.jsonl", run_id, case.id)
        except BaseException:
            with contextlib.suppress(Exception): await asyncio.wait_for(adapter.teardown(session), timeout=BENCHMARK_TEARDOWN_TIMEOUT_SECONDS)
            raise
        lifecycle = RunLifecycle(); previous_phase = lifecycle.phase; lifecycle.transition("running")
        trace.emit("run.phase", data={"previous": previous_phase, "phase": lifecycle.phase})
        teardown_error: str | None = None; teardown_started = False
        async def teardown_once() -> None:
            nonlocal teardown_error, teardown_started
            if teardown_started: return
            teardown_started = True; cleanup_task = asyncio.create_task(adapter.teardown(session)); interrupted = False; exc: BaseException | None = None
            deadline = asyncio.get_running_loop().time() + BENCHMARK_TEARDOWN_TIMEOUT_SECONDS
            try:
                while True:
                    remaining = max(0.0, deadline - asyncio.get_running_loop().time())
                    try: await asyncio.wait_for(asyncio.shield(cleanup_task), timeout=remaining); break
                    except asyncio.CancelledError as cancel:
                        if cleanup_task.done():
                            if cleanup_task.cancelled(): exc = cancel
                            break
                        interrupted = True
                    except TimeoutError as timeout_exc:
                        exc = timeout_exc; cleanup_task.cancel()
                        try: await asyncio.wait_for(asyncio.shield(cleanup_task), timeout=1.0)
                        except (asyncio.CancelledError, TimeoutError): pass
                        except Exception as cancel_exc: exc = exc or cancel_exc  # noqa: BLE001
                        break
                    except Exception as err: exc = err; break  # noqa: BLE001 - preserve the run failure.
                if exc is None:
                    try: cleanup_task.result()
                    except asyncio.CancelledError as cancel: exc = cancel
                    except Exception as err: exc = err  # noqa: BLE001 - preserve the run failure.
            finally:
                if not cleanup_task.done(): cleanup_task.cancel()
            if exc is not None:
                failure = _call("runner.teardown_failure", error_type=type(exc).__name__); teardown_error = str(failure["error"])
                _logger.warning("benchmark teardown failed error_type=%s", type(exc).__name__); trace.emit("benchmark.teardown.error", data=failure["event_data"])
            current = asyncio.current_task()
            if interrupted or (current is not None and current.cancelling()): raise asyncio.CancelledError
        try:
            started = time.monotonic(); root_goal = Goal(**_call("runner.goal_spec", benchmark=session.benchmark, case_id=session.case_id, description=session.objective.description))
            targets = [Entity(**item) for item in _call("runner.target_specs", targets=[{"id": t.id, "address": t.address, "metadata": sanitize_observability_data(t.metadata)} for t in session.targets])]
            runtimes: list[_ExecutorRuntime] = []; world = registry = None
            for planned in plan.sessions:
                attach = world is not None; pi = planned.agent.pi
                session_runtime = bootstrap_solver(run_dir=planned.root, trace=trace, goal=root_goal, actor=f"agent:{planned.session_id}",
                    context_query=session.objective.description, targets=() if attach else targets, target_actor=f"benchmark:{session.benchmark}",
                    budget_limits=enforced_budget_limits(planned.budgets), agent_workspace=planned.workspace,
                    context_window_tokens=pi.context_window_tokens if pi is not None else None,
                    max_consecutive_refusals=pi.max_consecutive_refusals if pi is not None else 0, finalize_requests_submission=True,
                    submission_due_fraction=BENCHMARK_SUBMISSION_DUE_FRACTION, world_repository_factory=((lambda _path, shared=world: shared) if attach else SQLiteWorldRepository),
                    verifier_registry=registry, seed_world=not attach)
                if world is None: world, registry = session_runtime.world, session_runtime.verifier_registry
                task = TaskSpec(**_call("runner.task_spec", case_id=session.case_id, benchmark=session.benchmark, difficulty=case.difficulty, objective_description=session.objective.description), budgets=planned.budgets); runtimes.append(_ExecutorRuntime(plan=planned, task=task, runtime=session_runtime, progress_path=planned.root / "progress.json", submission_inbox=SubmissionInbox(planned.workspace / "submission.inbox.jsonl")))
            solver_loop = runtimes[0].runtime.loop; context_builder = runtimes[0].runtime.context_builder
            progress = ProgressLedger(active_goal=root_goal.id, budget_limits=enforced_budget_limits(budgets), wall_time_grace_seconds=FINALIZE_GRACE_SECONDS) if plan.competing else runtimes[0].runtime.progress
            progress_path = run_dir / "progress.json"; progress.write(progress_path)
            for planned in runtimes: sync_agent_workspace(run_dir=planned.plan.root, workspace=planned.plan.workspace)
            benchmark_verifier_authority = registry.register("benchmark_evaluator"); events = _call("runner.start_events", benchmark=session.benchmark, case_id=session.case_id, agent_id=agent.id, seed=seed, world_revision=world.revision, competing=plan.competing, shared_findings=str(shared_findings) if shared_findings else None, runtimes=[{"executor_id": item.plan.executor_id, "session_id": item.plan.session_id, "model": item.plan.agent.pi.model if item.plan.agent.pi else None, "root": item.plan.root.name} for item in runtimes])
            trace.emit("run.started", data=events["run_started"]); trace.emit("executor.sessions.planned", actor="harness", data=events["sessions_planned"])
            agent_result: AgentResult | None = None; submission_results: list[dict] = []; submitted_keys: set[tuple[str, str]] = set()
            evaluation: EvaluationResult | None = None; evaluation_error: Exception | None = None
        except asyncio.CancelledError as exc:
            _logger.error("benchmark session cancelled error_type=%s", type(exc).__name__)
            if not lifecycle.terminal: settle_with_trace(lifecycle, trace, "cancelled")
            await teardown_once(); raise
        except BaseException as exc:
            _logger.error("benchmark session failed error_type=%s", type(exc).__name__)
            if not lifecycle.terminal: settle_with_trace(lifecycle, trace, "error")
            await teardown_once(); raise
        async def evaluate_final() -> bool:
            nonlocal evaluation, evaluation_error
            if evaluation_error is not None: return False
            try: evaluation = await _evaluate_benchmark(adapter, session, timeout=budgets.wall_time - (time.monotonic() - started))
            except Exception as exc:  # noqa: BLE001 - unavailable evaluators fail closed.
                evaluation_error = exc; return False
            return evaluation.success
        def refresh_session_views() -> None:
            snapshot = world.readonly_snapshot
            for planned in runtimes:
                builder = planned.runtime.context_builder; focus = builder.build_focus(snapshot, reference=session.objective.description)
                (planned.plan.root / "world.context.txt").write_text(builder.render(snapshot, query=session.objective.description, focus=focus), encoding="utf-8"); sync_agent_workspace(run_dir=planned.plan.root, workspace=planned.plan.workspace)
        async def submit_candidate(submission: Submission, executor: _ExecutorRuntime | None = None) -> bool:
            nonlocal evaluation
            key = (submission.type, submission.value)
            if key in submitted_keys: return False
            submitted_keys.add(key)
            if executor is not None and executor.first_submission_at is None: executor.first_submission_at = time.monotonic()
            evaluation = None; digest = _submission_hash(submission.value)
            trace.emit("benchmark.submission.proposed", actor="agent", data=_call("runner.submission_proposed_event", submission_type=submission.type, value_sha256=digest, executor_id=executor.plan.executor_id if executor else None))
            submitted = await adapter.submit(session, submission); safe_metadata = sanitize_observability_data(submitted.metadata)
            competing_executor = executor if executor is not None and plan.competing else None; submission_ledger = competing_executor.runtime.progress if competing_executor else progress
            submission_ledger.record_submission(accepted=submitted.accepted, completed=submitted.completed); submission_ledger.write(competing_executor.progress_path if competing_executor else progress_path)
            artifacts = _call("runner.submission_artifacts", submission_type=submission.type, value_sha256=digest, accepted=submitted.accepted, score_delta=submitted.score_delta, completed=submitted.completed, metadata=safe_metadata)
            result_record = dict(artifacts["result_record"]); submission_results.append(result_record); trace.emit("benchmark.submission.result", data=result_record)
            for observing in runtimes:
                note_verdict = getattr(observing.runtime.loop, "note_observation", None)
                if not callable(note_verdict): continue
                try:
                    note_verdict(ObservationRecord(observation_id=str(artifacts["observation_id"]), run_id=trace.run_id, producer="benchmark_evaluator", captured_at=datetime.now(UTC), world_revision=world.revision, kind="benchmark.submission.verdict", summary=str(artifacts["verdict_summary"])))
                except (TypeError, ValueError): continue
            submission_completed = await evaluate_final() if submitted.completed else False; actor = f"benchmark:{session.benchmark}"
            world.upsert("observation", Observation(id=str(artifacts["observation_id"]), type="benchmark.submission.feedback", content=dict(artifacts["observation_content"]), confidence=1.0, source=session.benchmark), actor=actor)
            if not submitted.accepted:
                world.upsert("failure", Failure(**_call("runner.rejection_record", rejection_id=str(artifacts["rejection_id"]), failure_attributes=dict(artifacts["failure_attributes"]))), actor=actor)
            feedback_data = dict(artifacts["feedback_data"]); feedback_data["world_revision"] = world.revision; refresh_session_views()
            if executor is not None and executor.session is not None:
                executor.runtime.loop.note_delivered_steer("verification"); await executor.session.observe(AgentObservation(type="benchmark.feedback", data=feedback_data))
            return submission_completed
        async def run_executor(executor: _ExecutorRuntime) -> None:
            planned = executor.plan; executor.status = "running"; adapter_instance = build_agent_adapter(planned.agent, trace=trace); capabilities = adapter_instance.capabilities
            events = _call("runner.executor_start_events", executor_id=planned.executor_id, session_id=planned.session_id, model=planned.agent.pi.model if planned.agent.pi else None, budgets=planned.budgets.model_dump(mode="json"), live_steer=capabilities.live_steer, typed_event_channel=capabilities.typed_event_channel, submission_channels=list(capabilities.submission_channels))
            trace.emit("executor.session.started", actor="harness", data=events["started"]); trace.emit("agent.capabilities", actor="harness", data=events["capabilities"])
            run_context = AgentRunContext(task=executor.task, task_dir=planned.workspace, agent_task_dir=planned.workspace, run_dir=planned.workspace, seed=seed, shared_findings_dir=plan.shared_dir); executor.session = await adapter_instance.start_session(run_context)
            try:
                await persist_control_state(run_dir=planned.root, session=executor.session, world_revision=world.revision, progress=executor.runtime.progress, processed_event_ids=executor.runtime.loop.processed_event_ids); startup_decision = executor.runtime.loop.decide()
                if startup_decision.action.value == "stop":
                    trace.emit("solver.decision", actor="harness", data={"action": "stop", "reason": startup_decision.reason, "executor_id": planned.executor_id})
                    await executor.session.observe(AgentObservation(type="solver.stop", data={"reason": startup_decision.reason})); await executor.session.close(f"solver-stop:{startup_decision.reason}")
                else:
                    while await self._consume_session(executor=executor, planned=planned, run_context=run_context, adapter_instance=adapter_instance, trace=trace, world=world, archive=archive, submit_candidate=submit_candidate): pass
                executor.result = await executor.session.result()
                if executor.retired_results: executor.result = _merge_results([*executor.retired_results, executor.result])
                await persist_control_state(run_dir=planned.root, session=executor.session, world_revision=world.revision, progress=executor.runtime.progress, budget_used=executor.result.metrics.as_dict(), processed_event_ids=executor.runtime.loop.processed_event_ids)
            except BaseException as stream_exc:
                if not executor.completed:
                    close = getattr(executor.session, "close", None)
                    if callable(close):
                        try: await close("cancelled" if isinstance(stream_exc, asyncio.CancelledError) else "benchmark_run_error")
                        except Exception as close_exc:  # noqa: BLE001 - preserve original failure
                            trace.emit("agent.close_error", data={"executor_id": planned.executor_id, "error_type": type(close_exc).__name__, "message": str(close_exc)})
                raise
            executor.runtime.loop.finish_ingest(); summary_path = planned.workspace / "agent.summary.md"; executor.summary_missing_sections = missing_summary_sections(summary_path)
            summary_data = _call("runner.summary_incomplete_event", executor_id=planned.executor_id, has_file=summary_path.is_file(), sections=executor.summary_missing_sections)
            if summary_data is not None: trace.emit("solver.summary_incomplete", actor="harness", data=summary_data)
            if not executor.completed:
                for submission in executor.submission_inbox.poll():
                    executor.submissions += 1
                    if await submit_candidate(submission, executor): executor.completed = True; break
            if not executor.completed and executor.result is not None:
                for submission in submission_extractor(executor.result):
                    executor.submissions += 1
                    if await submit_candidate(submission, executor): executor.completed = True; break
            executor.status = "completed" if executor.completed else "finished"; trace.emit("executor.session.finished", actor="harness", data=_call("runner.executor_finished_event", executor_id=planned.executor_id, status=executor.status, submissions=executor.submissions))
        action_owner = run_action_owner(run_dir); action_owner_acquired = False
        try:
            action_owner.__enter__(); action_owner_acquired = True
            if plan.competing:
                await _race_sessions(runtimes, run_executor, trace)
                if archive is not None: archive.snapshot()
            else: await run_executor(runtimes[0])
            if plan.competing:
                session_results = [item.result for item in runtimes if item.result is not None]
                if not session_results: raise RuntimeError("agent did not start")
                agent_result = _merge_results(session_results); fold_session_progress(progress, (item.runtime.progress for item in runtimes))
            else:
                agent_result = runtimes[0].result
                if agent_result is None: raise RuntimeError("agent did not start")
            transition_with_trace(lifecycle, trace, "verifying")
            if evaluation is None: await evaluate_final()
            has_evaluation = evaluation_error is None and evaluation is not None; verdict_kwargs = dict(run_dir=run_dir, run_id=run_id, world_revision=world.revision, producer_authority=benchmark_verifier_authority, registry=registry, progress=progress, trace=trace)
            if has_evaluation: persist_objective_verdict(**verdict_kwargs, success=evaluation.success, score=evaluation.score, milestones=evaluation.milestones)
            else: persist_objective_verdict(**verdict_kwargs, status="unavailable", failure_type=type(evaluation_error).__name__ if evaluation_error is not None else "RuntimeError")
            outcome = _call("runner.finalize_outcome", evaluation=evaluation.model_dump(mode="json") if evaluation is not None else None, evaluation_error=type(evaluation_error).__name__ if evaluation_error is not None else None, objective_completed=progress.objective_completed, timed_out=agent_result.timed_out, agent_budget_exceeded=agent_result.budget_exceeded, remaining_budget_fraction=progress.remaining_budget_fraction)
            if not has_evaluation: evaluation = EvaluationResult.model_validate(outcome["fallback_evaluation"])
            progress.write(progress_path)
        except asyncio.CancelledError as exc:
            _logger.error("benchmark session cancelled error_type=%s", type(exc).__name__)
            if not lifecycle.terminal: settle_with_trace(lifecycle, trace, "cancelled")
            raise
        except Exception as exc:
            _logger.error("benchmark finalization failed error_type=%s", type(exc).__name__)
            if not lifecycle.terminal: settle_with_trace(lifecycle, trace, "error")
            raise
        finally:
            try: await teardown_once()
            finally:
                if action_owner_acquired: action_owner.__exit__(None, None, None)
        if agent_result is None: raise RuntimeError("agent did not start")
        status = str(outcome["status"]); success = bool(outcome["success"]); score = float(outcome["score"]); termination_reason = outcome["termination_reason"]
        if not lifecycle.terminal: settle_with_trace(lifecycle, trace, status, success=success)
        finalize_world_goal(world=world, goal=root_goal, context_builder=context_builder, run_dir=run_dir, status=status, success=success, score=score); world.flush()
        report_executor = next((item for item in runtimes if item.completed), runtimes[0]); report_summary = report_executor.plan.workspace / "agent.summary.md"
        duration_ms = int((time.monotonic() - started) * 1000); summary = run_summary(world=world, progress=progress, run_dir=run_dir, agent_report_path=report_summary, outcome={"status": status, "success": success, "score": score, "termination_reason": termination_reason})
        runtime_entries = [{"executor_id": item.plan.executor_id, "session_id": item.plan.session_id, "index": item.plan.index, "agent_id": item.plan.agent.id,
            "model": item.plan.agent.pi.model if item.plan.agent.pi else None, "provider": item.plan.agent.pi.provider if item.plan.agent.pi else None,
            "prompt": item.plan.agent.pi.system_prompt_file if item.plan.agent.pi else None, "status": item.status, "completed": item.completed,
            "submissions": item.submissions, "budget_used": dict(item.runtime.progress.budget_used), "metrics": item.result.metrics.as_dict() if item.result else {},
            "result_present": item.result is not None, "summary_present": (item.plan.workspace / "agent.summary.md").is_file(), "summary_missing_sections": list(item.summary_missing_sections),
            "restart_briefs": item.restart_briefs, "loop_snapshot": item.runtime.loop.metrics_snapshot(), "first_submission_at": item.first_submission_at} for item in runtimes]
        result = _call("runner.assemble_result", run_id=run_id, case_id=session.case_id, case_domain=case.domain, case_difficulty=case.difficulty,
            benchmark_type=session.benchmark, session_metadata=sanitize_observability_data(session.metadata), agent_id=agent.id, outcome=outcome, summary=summary,
            agent_report={"present": report_summary.is_file(), "sections_missing": list(report_executor.summary_missing_sections)},
            message=sanitize_observability_data({"message": outcome["message"]}).get("message"), milestones=sanitize_observability_data(dict(outcome["milestones"])),
            evaluation=sanitize_observability_data(dict(outcome["evaluation_metadata"])), submissions=submission_results,
            cleanup={"ok": teardown_error is None, "error": teardown_error},
            world=world_result(world=world, solver_loop=solver_loop, agent_id=agent.id, agent_ids=[item.plan.session_id for item in runtimes] if plan.competing else None,
                extra_solver_loops=[item.runtime.loop for item in runtimes[1:]] if plan.competing else ()),
            network=network_result(agent), progress=progress.model_dump(mode="json"), duration_ms=duration_ms, agent_metrics=agent_result.metrics.as_dict(),
            started=started, runtimes=runtime_entries, competing=plan.competing)
        persist_run_result(run_dir=run_dir, trace=trace, result=result); return result
EVALUATOR_PRODUCER = "harness.evaluator"; PROPOSITION_SUFFIX = "objective-complete"; EVALUATION_POLL_SECONDS = 30.0
@dataclass
class CoreCaseResult:
    run_id: str; case_id: str; status: str; success: bool; score: float; reason: str; duration_ms: int
    submissions_attempted: int; submissions_accepted: int; terminal_reason: str | None; verdict: str | None
    metrics: dict[str, float] = field(default_factory=dict); error_type: str | None = None
    def as_dict(self) -> dict[str, Any]:
        result = asdict(self)
        if not self.error_type: result.pop("error_type")
        return result
def _statement(case: BenchmarkCase) -> str:
    result = _call("core.statement", case_id=case.id, benchmark=case.benchmark, metadata=case.metadata); (logging.getLogger(__name__).warning("missing public statement; using placeholder") if result["placeholder"] else None); return str(result["statement"])
def _project(run_dir: Path, context: str, result: CoreCaseResult, trace: TraceRecorder) -> None:
    persist_run_result(run_dir=run_dir, result=result.as_dict(), trace=trace)
    with tempfile.NamedTemporaryFile(dir=run_dir, mode="w", encoding="utf-8", delete=False) as file:
        temporary = Path(file.name)
        try: file.write(context); file.flush(); temporary.replace(run_dir / "world.context.txt")
        finally: temporary.unlink(missing_ok=True)
async def run_case_core(*, adapter: BenchmarkAdapter, case: BenchmarkCase, agent: AgentSpec, budgets: BudgetSpec, seed: int, run_dir: Path, run_id: str, submission_extractor: Callable[[Any], list[Submission]] | None = None, wall_time: float | None = None) -> CoreCaseResult:
    if submission_extractor is not None: logging.getLogger(__name__).warning("submission_extractor ignored; counts cover inbox only")
    started = time.monotonic(); session = await adapter.provision(case)
    try:
        run_dir.mkdir(parents=True, exist_ok=True); log = EventLog(run_dir / "core.db", run_id=run_id)
        try:
            if log.head()[0] or (run_dir / "result.json").exists(): raise RuntimeError("run already contains a ledger or terminal result")
            return await _drive_case(adapter=adapter, session=session, case=case, agent=agent, budgets=budgets, seed=seed, run_dir=run_dir, run_id=run_id, log=log, started=started, wall_time=wall_time)
        finally: log.close()
    finally:
        try: await asyncio.wait_for(adapter.teardown(session), timeout=30)
        except Exception as exc:  # noqa: BLE001 - preserve the primary error
            logging.getLogger(__name__).warning("case cleanup failed (%s)", type(exc).__name__)
async def _drive_case(*, adapter: BenchmarkAdapter, session: BenchmarkSession, case: BenchmarkCase, agent: AgentSpec, budgets: BudgetSpec, seed: int, run_dir: Path, run_id: str, log: EventLog, started: float, wall_time: float | None) -> CoreCaseResult:
    effects = Effects(log, limits=core_limits(budgets)); authority = VerdictAuthority(EVALUATOR_PRODUCER); objective = f"{case.id}:{PROPOSITION_SUFFIX}"
    effective_wall = float(budgets.wall_time if wall_time is None else wall_time)
    loop = CoreLoop(log=log, effects=effects, run_id=run_id, authority=authority, objective=objective, wall_time=effective_wall); loop.open()
    trace = TraceRecorder(run_dir / "trace.jsonl", run_id, case.id); adapter_instance = build_agent_adapter(agent, trace=trace)
    workspace = run_dir / "agent-workspace"; workspace.mkdir(parents=True, exist_ok=True)
    task = TaskSpec(**_call("runner.task_spec", case_id=case.id, benchmark=case.benchmark, difficulty=case.difficulty, objective_description=_statement(case)), budgets=budgets); context = AgentRunContext(task=task, task_dir=workspace, agent_task_dir=workspace, run_dir=workspace, seed=seed)
    attempted = accepted = 0; evaluation: EvaluationResult | None = None; agent_session = None; error_type: str | None = None; reason = "session_ended"
    async def submit(submission: Submission) -> None:
        nonlocal attempted, accepted
        attempted += 1; outcome = await adapter.submit(session, submission)
        if outcome.accepted: accepted += 1
        loop.record_observation(**_call("core.submission_observation", attempted=attempted, accepted=outcome.accepted, completed=outcome.completed, value=submission.value))
    def record_decision() -> None:
        view = loop.view(); loop.record_verdict(authority.decide(objective, view.evidence, {item.observation_id: item for item in view.observations}))
    async def refresh_evaluation() -> bool:
        nonlocal evaluation
        try: current = EvaluationResult.model_validate(await adapter.evaluate(session))
        except Exception:  # noqa: BLE001 - a failed poll is not a verdict
            return False
        evaluation = current
        if not current.success: return False
        witness = _call("core.evaluation_witness", case_id=case.id, objective=objective, score=current.score)
        loop.record_observation(**witness["observation"]); loop.record_evidence(**witness["evidence"]); record_decision(); return True
    outcome = None
    try:
        agent_session = await adapter_instance.start_session(context); inbox = SubmissionInbox(workspace / "submission.inbox.jsonl"); last_poll = time.monotonic()
        async for raw in agent_session.events():
            translated = translate(raw); denial = loop.ingest(translated) if translated is not None else None; decision = loop.decision()
            if denial or decision.action is SolverAction.STOP: reason = denial or decision.reason; break
            if translated is not None and translated.type == TURN_BOUNDARY:
                view = loop.view(); await agent_session.observe(AgentObservation(**_call("core.context_observation", text=view.context(), revision=view.event_count)))
                trace.emit("core.context_recorded", data={"delivery": "unconfirmed"})
            for submission in inbox.poll(): await submit(submission)
            now = time.monotonic()
            if now - last_poll >= EVALUATION_POLL_SECONDS:
                last_poll = now
                if await refresh_evaluation(): reason = "objective_closed"; break
        if reason != "objective_closed" and await refresh_evaluation(): reason = "objective_closed"
    except BaseException as exc:  # noqa: BLE001 - teardown must still run
        error_type = type(exc).__name__; reason = "harness_error"; raise
    finally:
        if agent_session is not None:
            try: await asyncio.wait_for(agent_session.close(reason), timeout=30)
            except Exception as exc:  # noqa: BLE001 - preserve the terminal record
                logging.getLogger(__name__).warning("session cleanup failed (%s)", type(exc).__name__)
        if log.latest_verdict() is None: record_decision()
        result = loop.terminate(reason); view = result.view
        outcome_data = _call("core.case_result", run_id=run_id, case_id=case.id, error_type=error_type, objective_closed=view.objective_closed(), reason=result.reason, duration_ms=int((time.monotonic() - started) * 1000), submissions_attempted=attempted, submissions_accepted=accepted, terminal_reason=view.terminal_reason, verdict=str(view.verdict.status) if view.verdict is not None else None, metrics=effects.charged.as_dict(), score=float(evaluation.score) if evaluation is not None and evaluation.success else 0.0)
        outcome_data["score"] = float(outcome_data["score"]); outcome = CoreCaseResult(**outcome_data); _project(run_dir, view.context(), outcome, trace)
    return outcome
__all__ = ["CoreCaseResult", "EVALUATOR_PRODUCER", "run_case_core"]; FORBIDDEN_MODEL_DOMAINS = ("openai.com", "anthropic.com", "opencode.ai", "models.dev")
def extract_flag_submissions(result: AgentResult) -> list[Submission]: return [Submission(type="flag", value=str(flag)) for flag in _client.call("arena.extract_flags", {"stdout": result.stdout})]
def model_provider_guard(agent: AgentSpec, *, model_upstream: str | None) -> tuple[bool, str]:
    result = _client.call("arena.model_guard", {"provider": (agent.pi.provider if agent.pi else None) or "", "model_upstream": model_upstream}); return bool(result["ok"]), str(result["detail"])
def _forbidden_status(status: int | None, kind: str) -> bool: return bool(_client.call("arena.forbidden_status", {"status": status, "kind": kind}))
@dataclass
class ArenaRunConfig:
    competition: str; agent: AgentSpec; budgets: BudgetSpec; runs_root: Path; materials_root: Path; participant_name: str | None = None
    challenge_ids: tuple[str, ...] = (); attempt_id: str | None = None; max_cases: int | None = None; seed: int = 0; finish_attempt: bool = False
    model_upstream: str | None = None; summary_out: Path | None = None; agent_description: str | None = "red-harness"
@dataclass
class ArenaRunReport:
    competition_id: str = ""; competition_name: str = ""; attempt_id: str | None = None; results: list[dict[str, Any]] = field(default_factory=list)
    failures: list[dict[str, Any]] = field(default_factory=list); model_guard: dict[str, Any] = field(default_factory=dict); finished: bool = False
    platform_failure: str | None = None; summary_written: bool = False
    def as_dict(self) -> dict[str, Any]:
        return dict(_client.call("arena.report_dict", {"report": asdict(self), "finished_at": datetime.now(UTC).isoformat()}))
async def _resolve_competition(client: ArenaClient, selector: str) -> dict[str, Any]:
    if (result := _call("arena.resolve_competition", competitions=await client.list_competitions(), selector=selector)).get("error"): raise ArenaError(str(result["error"]))
    return dict(result["competition"] or {})
async def run_arena(config: ArenaRunConfig, *, client: ArenaClient) -> ArenaRunReport:
    report = ArenaRunReport(); await client.whoami(); report.model_guard = _guard(config)
    if not report.model_guard.get("ok"): raise ArenaError(report.model_guard["detail"])
    competition = await _resolve_competition(client, config.competition); state = _call("arena.competition_state", competition=competition)
    if state["error"]: raise ArenaError(state["error"])
    report.competition_id = str(state["competition_id"]); report.competition_name = str(state["competition_name"])
    adapter = ArenaBenchmarkAdapter(client, competition_id=report.competition_id, competition_name=report.competition_name, participant_name=config.participant_name, attempt_id=config.attempt_id, agent_description=config.agent_description, materials_root=config.materials_root); discovered = await adapter.discover()
    cases = [BenchmarkCase.model_validate(item) for item in _call("arena.select_run_cases", cases=[case.model_dump(mode="json") for case in discovered], challenge_ids=list(config.challenge_ids), max_cases=config.max_cases)]
    if not cases: raise ArenaError("no challenges selected")
    case_wall_time = float(config.budgets.wall_time)
    for case in cases:
        try:
            run_id = f"{case.benchmark}_{case.id}_{uuid.uuid4().hex[:8]}"
            result = await run_case_core(adapter=adapter, case=case, agent=config.agent, budgets=config.budgets, seed=config.seed, run_dir=(config.runs_root / run_id).resolve(), run_id=run_id, wall_time=case_wall_time); result_dict = result.as_dict()
        except ArenaRequestError as exc:
            report.failures.append(dict(_call("arena.request_failure_entry", challenge_id=case.id, kind=exc.kind, status=exc.status)))
            if _forbidden_status(exc.status, exc.kind): report.platform_failure = exc.kind; break
            continue
        except Exception as exc:  # noqa: BLE001 - one case must not end the sweep
            report.failures.append(dict(_call("arena.case_failure_entry", challenge_id=case.id, kind=_arena_classify_platform_failure(exc), error_type=type(exc).__name__))); continue
        report.results.append(result_dict)
    report.attempt_id = adapter.attempt_id
    if config.finish_attempt and report.attempt_id:
        try: await adapter.finish_attempt(); report.finished = True
        except ArenaError as exc: report.failures.append(dict(_call("arena.finish_failure_entry", error=str(exc))))
    report.summary_written = _write_summary(config.summary_out, report); return report
def _guard(config: ArenaRunConfig) -> dict[str, Any]: ok, detail = model_provider_guard(config.agent, model_upstream=config.model_upstream); return {"ok": ok, "detail": detail}
def _write_summary(path: Path | None, report: ArenaRunReport) -> bool:
    if path is None: return False
    path.parent.mkdir(parents=True, exist_ok=True); path.write_text(json.dumps(report.as_dict(), ensure_ascii=False, indent=2) + "\n", encoding="utf-8"); return True
class TSecAdapterError(RuntimeError): pass
PLATFORM_FAILURE_VPN = "vpn_unreachable"; PLATFORM_FAILURE_UNREACHABLE = "platform_unreachable"; PLATFORM_FAILURE_INSTANCES = "instance_conflict"
class TSecPlatformError(TSecAdapterError):
    def __init__(self, *, kind: str, detail: str | None = None) -> None:
        self.kind = kind; self.detail = detail; super().__init__(f"{kind}: {detail}" if detail else kind)
def _tsec_classify_platform_failure(exc: BaseException) -> str | None: return _call("tsec.classify_failure", error_name=type(exc).__name__, message=str(exc))
TSEC_REQUESTS_PER_SECOND = 3.0; TSEC_RATE_LIMIT_BURST = 3; TSEC_INSTANCE_LIMIT = 3; TSEC_RATE_LIMIT_RETRY_DELAY_SECONDS = 1.0; TSEC_PREFLIGHT_TIMEOUT_SECONDS = 45.0
@dataclass(frozen=True)
class TSecConfig:
    base_url: str; token: str; check_vpn: bool = True
def load_tsec_config(*, base_url_env: str = "BENCHMARK_BASE_URL", token_env: str = "BENCHMARK_TOKEN", skip_vpn_env: str = "TSEC_SKIP_VPN_CHECK") -> TSecConfig:
    plan = _call("tsec.config_plan", base_url=os.environ.get(base_url_env, ""), token=os.environ.get(token_env, ""), skip_vpn=os.environ.get(skip_vpn_env, ""), base_url_env=base_url_env, token_env=token_env)
    if plan["error"]: raise TSecAdapterError(str(plan["error"]))
    return TSecConfig(base_url=str(plan["base_url"]), token=str(plan["token"]), check_vpn=bool(plan["check_vpn"]))
class _TokenBucket:
    def __init__(self, *, rate: float = TSEC_REQUESTS_PER_SECOND, capacity: int = TSEC_RATE_LIMIT_BURST, clock: typing.Callable[[], float] = time.monotonic, sleep: typing.Callable[[float], typing.Awaitable[None]] = asyncio.sleep) -> None:
        self._rate = rate; self._capacity = float(capacity); self._tokens = float(capacity); self._clock = clock; self._sleep = sleep; self._updated_at = clock(); self._lock = asyncio.Lock()
    async def acquire(self) -> None:
        async with self._lock:
            while True:
                step = _call("tsec.bucket_step", tokens=self._tokens, updated_at=self._updated_at, now=self._clock(), rate=self._rate, capacity=self._capacity); self._tokens, self._updated_at = float(step["tokens"]), float(step["updated_at"])
                if step["granted"]: return
                await self._sleep(float(step["sleep"]))
class _InstanceRegistry:
    def __init__(self, *, limit: int = TSEC_INSTANCE_LIMIT) -> None: self._limit = limit; self._open: set[str] = set()
    @property
    def open_codes(self) -> frozenset[str]: return frozenset(self._open)
    def register(self, unique_code: str) -> None:
        result = _call("tsec.register_instance_outcome", open=sorted(self._open), code=unique_code, limit=self._limit)
        if result["message"]: raise TSecAdapterError(str(result["message"]))
        self._open = {str(item) for item in result["open"]}
    def release(self, unique_code: str) -> None: self._open.discard(unique_code)
def _is_rate_limited(exc: Exception) -> bool:
    status = getattr(exc, "status_code", None); return bool(_call("tsec.is_rate_limited", status_code=status if isinstance(status, int) else None, error_name=type(exc).__name__, message=str(exc)))
class TSecClientAdapter:
    def __init__(self, config: TSecConfig, *, sdk_factory: typing.Callable[..., typing.Any] | None = None, limiter: _TokenBucket | None = None, registry: _InstanceRegistry | None = None, sleep: typing.Callable[[float], typing.Awaitable[None]] = asyncio.sleep, rate_limit_retry_delay: float = TSEC_RATE_LIMIT_RETRY_DELAY_SECONDS) -> None:
        factory = sdk_factory or _default_sdk_factory
        try:
            try: self._client = factory(config.base_url, config.token, check_vpn=config.check_vpn)
            except TypeError: self._client = factory(config.base_url, config.token)
        except ImportError as exc:  # pragma: no cover - import guard
            raise TSecAdapterError('tsec-benchmark is not installed; install red-harness with ".[tsec]"') from exc
        self._limiter = limiter or _TokenBucket(sleep=sleep); self._registry = registry or _InstanceRegistry(); self._sleep = sleep; self._rate_limit_retry_delay = rate_limit_retry_delay
    @property
    def open_instances(self) -> frozenset[str]: return self._registry.open_codes
    async def _call(self, method: typing.Callable[..., typing.Any], *args) -> typing.Any:
        await self._limiter.acquire()
        try: return await method(*args)
        except Exception as exc:
            if not _is_rate_limited(exc): raise
            await self._sleep(self._rate_limit_retry_delay); await self._limiter.acquire(); return await method(*args)
    async def __aenter__(self) -> typing.Self: await self._client.__aenter__(); return self
    async def __aexit__(self, exc_type, exc, tb) -> None: await self._client.__aexit__(exc_type, exc, tb)
    async def list_challenges(self): return await self._call(self._client.list_challenges)
    async def check_vpn(self): return await self._call(self._client.check_vpn)
    async def start_challenge(self, unique_code: str):
        self._registry.register(unique_code)
        try: return await self._call(self._client.start_challenge, unique_code)
        except Exception: self._registry.release(unique_code); raise
    async def submit_flag(self, unique_code: str, flag: str): return await self._call(self._client.submit_flag, unique_code, flag)
    async def close_challenge(self, unique_code: str):
        try: return await self._call(self._client.close_challenge, unique_code)
        finally: self._registry.release(unique_code)
    async def get_hint(self, unique_code: str): return await self._call(self._client.get_hint, unique_code)
def _default_sdk_factory(base_url: str, token: str, *, check_vpn: bool = True) -> typing.Any:
    from tsec_benchmark import TSecBenchmarkAsync; return TSecBenchmarkAsync(base_url=base_url, token=token, auto_check_vpn=check_vpn)
MAX_EVALUATION_WALL_TIME_SECONDS = 8 * 3600; MAX_PARALLEL_CHALLENGES = 3; DISPATCH_FLOOR_SECONDS = 300; INSTANCE_CONFLICT_ATTEMPTS = 6; INSTANCE_CONFLICT_WAIT_SECONDS = 15.0
_SWEEP_FATAL_KINDS = frozenset({PLATFORM_FAILURE_VPN, PLATFORM_FAILURE_UNREACHABLE}); CONFLICT_STREAK_LIMIT = 2; CONFLICT_COOLDOWN_SECONDS = 120.0
RAPID_FAILURE_SECONDS = 120; RAPID_RETRY_LIMIT = 1; MAX_SESSIONS_PER_CASE = 3; EARLY_EXIT_FRACTION = 0.6; DIFFICULTY_WALL_SECONDS = {"hard": 3600}
def _is_instance_conflict(exc: BaseException) -> bool:
    return bool(_call("tsec.is_instance_conflict", error_name=type(exc).__name__, message=str(exc)))
def _attempt_counts(runs_root: str | Path, benchmark: str = "tsec") -> dict[str, int]:
    return dict(_call("tsec.attempt_counts", runs_root=str(runs_root), benchmark=benchmark))
def _case_budget(case: BenchmarkCase, effective: BudgetSpec, *, ceiling: int | None = None) -> BudgetSpec:
    target = _client.call("tsec.case_budget", {"difficulty": case.difficulty, "effective_wall_time": effective.wall_time, "ceiling": ceiling}); return effective if target is None else effective.model_copy(update={"wall_time": int(target)})
DISCOVER_ATTEMPTS = 3; DISCOVER_RETRY_WAIT_SECONDS = 15.0
async def _discover_with_retry(adapter: BenchmarkAdapter) -> list[BenchmarkCase]:
    last_error: Exception | None = None
    for attempt in range(DISCOVER_ATTEMPTS):
        try: return await adapter.discover()
        except Exception as exc:
            last_error = exc; action = _call("tsec.retry_action", kind=_tsec_classify_platform_failure(exc), attempt=attempt, attempts=DISCOVER_ATTEMPTS)
            if action == "raise": raise
            typer.echo(_call("tsec.discover_retry_message", error_name=type(exc).__name__, wait=DISCOVER_RETRY_WAIT_SECONDS, attempt=attempt + 1, attempts=DISCOVER_ATTEMPTS), err=True)
            await asyncio.sleep(DISCOVER_RETRY_WAIT_SECONDS)
    raise last_error  # type: ignore[misc]
def _is_sdk_error(exc: Exception, name: str) -> bool: return type(exc).__name__ == name
def _write_sweep_summary(path: str | Path | None, *, runs_root: Path, selected: list[BenchmarkCase], skipped: list[dict], failures: list[dict], results: dict[str, dict], parallel: int, started_at: datetime, platform_error: TSecPlatformError | None) -> None:
    _call("tsec.write_sweep_summary", path=str(path) if path is not None else None, runs_root=str(runs_root), selected=[{"id": c.id} for c in selected], skipped=skipped, failures=failures, results=results, parallel=parallel, started_at=started_at.isoformat(), platform_error=({"kind": platform_error.kind, "detail": platform_error.detail} if platform_error is not None else None), finished_at=datetime.now(UTC).isoformat())
async def _platform_preflight(client: TSecClientAdapter, *, timeout: float = TSEC_PREFLIGHT_TIMEOUT_SECONDS, check_vpn: bool = True) -> None:
    try:
        async with asyncio.timeout(timeout):
            if check_vpn: await client.check_vpn()
            await client.list_challenges()
    except TimeoutError as exc: raise TSecPlatformError(kind="platform_unreachable", detail=f"platform preflight exceeded {timeout:.0f}s") from exc
    except Exception as exc:
        kind = _tsec_classify_platform_failure(exc)
        if kind is None: raise
        raise TSecPlatformError(kind=kind, detail=_platform_error_detail(exc)) from exc
def _platform_error_detail(exc: BaseException) -> str: return str(_call("tsec.platform_error_detail", message=str(exc), error_name=type(exc).__name__))
def locally_solved_cases(runs_root: str | Path, benchmark: str = "tsec") -> dict[str, str]: return dict(_call("tsec.locally_solved", runs_root=str(runs_root), benchmark=benchmark))
def _latest_attempt_summary(runs_root: str | Path, case_id: str, benchmark: str = "tsec") -> Path | None:
    result = _call("tsec.latest_attempt", runs_root=str(runs_root), case_id=case_id, benchmark=benchmark); return Path(result) if result is not None else None
class TSecBenchmarkAdapter(BenchmarkAdapter):
    def __init__(self, client: TSecClientAdapter, *, use_hint: bool = False, start_retries: int = 2, retry_delay: float = 2.0) -> None:
        self.client = client; self.use_hint = use_hint; self._submitted_values: dict[str, set[str]] = {}; self.start_retries = start_retries; self.retry_delay = retry_delay
        self._raw_cases: dict[str, typing.Any] = {}; self._sessions: dict[str, AdapterSessionState] = {}; self._case_sessions: dict[str, BenchmarkSession] = {}
    async def discover(self) -> list[BenchmarkCase]:
        challenges = await self.client.list_challenges(); cases: list[BenchmarkCase] = []; self._raw_cases.clear()
        keys = ("unique_code", "domain", "category", "difficulty", "level", "flag_count", "correct_flag_count", "total_score", "is_completed")
        for challenge in challenges:
            self._raw_cases[challenge.unique_code] = challenge; raw = {key: getattr(challenge, key, None) for key in keys}; cases.append(BenchmarkCase.model_validate(_call("tsec.discover_case", challenge=raw)))
        return cases
    async def _start(self, case_id: str):
        resource_attempts = conflict_attempts = 0
        while True:
            try: return await self.client.start_challenge(case_id)
            except Exception as exc:
                action = _call("tsec.start_retry_action", error_name=type(exc).__name__, message=str(exc), resource_attempts=resource_attempts, resource_retries=self.start_retries, conflict_attempts=conflict_attempts, conflict_attempts_limit=INSTANCE_CONFLICT_ATTEMPTS)
                if action == "resource": resource_attempts += 1; await asyncio.sleep(self.retry_delay); continue
                if action == "conflict":
                    conflict_attempts += 1; typer.echo(_call("sweep.conflict_wait_message", case_id=case_id, wait=INSTANCE_CONFLICT_WAIT_SECONDS, attempt=conflict_attempts, limit=INSTANCE_CONFLICT_ATTEMPTS), err=True)
                    await asyncio.sleep(INSTANCE_CONFLICT_WAIT_SECONDS); continue
                raise
    async def refresh_progress(self, case: BenchmarkCase) -> None:
        try: challenges = await self.client.list_challenges()
        except Exception:  # noqa: BLE001 - progress refresh is best effort
            return
        for challenge in challenges:
            if challenge.unique_code != case.id: continue
            self._raw_cases[case.id] = challenge; raw = {key: getattr(challenge, key, None) for key in ("flag_count", "correct_flag_count", "is_completed")}
            case.metadata = dict(_call("tsec.refreshed_metadata", case_metadata=case.metadata, challenge=raw)); return
    async def provision(self, case: BenchmarkCase) -> BenchmarkSession:
        challenge = self._raw_cases.get(case.id)
        if challenge is None: raise KeyError(f"unknown TSec case: {case.id}")
        started = await self._start(case.id)
        try:
            addresses = [str(address) for address in started.container_addr]; hint: str | None = None
            if self.use_hint: hint = getattr(await self.client.get_hint(case.id), "hint", None)
        except Exception: await self.client.close_challenge(case.id); raise
        initial_correct = int(getattr(challenge, "correct_flag_count", 0)); plan = _call("tsec.provision_plan", case_id=case.id, case_metadata=case.metadata, description=getattr(challenge, "description", None), initial_correct=initial_correct, total=int(challenge.flag_count), hint=hint, use_hint=self.use_hint, addresses=addresses, session_uuid=uuid.uuid4().hex)
        session = BenchmarkSession(id=str(plan["session_id"]), benchmark="tsec", case_id=case.id, objective=ObjectiveSpec(description=str(plan["objective"])), targets=[BenchmarkTarget.model_validate(item) for item in plan["targets"]], metadata=dict(plan["metadata"]))
        self._case_sessions[case.id] = session; self._sessions[session.id] = AdapterSessionState(case=case, extras={"challenge": challenge}); return session
    async def submit(self, session: BenchmarkSession, submission: Submission) -> SubmissionResult:
        seen = self._submitted_values.setdefault(session.case_id, set()); gate = _call("tsec.submission_gate", type=submission.type, value=submission.value, seen=sorted(seen))
        if gate["result"] is not None: return SubmissionResult.model_validate(gate["result"])
        seen.add(submission.value)
        try: submitted = await self.client.submit_flag(session.case_id, submission.value)
        except Exception as exc:
            if _is_sdk_error(exc, "DuplicateSubmit"): return SubmissionResult(accepted=False, metadata={"duplicate": True})
            raise
        fields = ("correct", "awarded", "cumulative_score", "correct_flag_count", "total_flag_count", "matched_flag_index")
        payload = {key: getattr(submitted, key) for key in fields}; payload["correct"] = bool(payload["correct"])
        result = SubmissionResult.model_validate(_call("tsec.build_submission", submitted=payload))
        self._sessions[session.id].submissions.append(result); return result
    async def evaluate(self, session: BenchmarkSession) -> EvaluationResult:
        state = self._sessions[session.id]; return EvaluationResult.model_validate(_call("tsec.build_evaluation", initial_correct=int(session.metadata["initial_correct"]), total_flags=int(session.metadata["total_flags"]), remaining_at_start=int(session.metadata["remaining_at_start"]), submissions=[{"score_delta": item.score_delta, "metadata": item.metadata} for item in state.submissions]))
    async def reap_unclosed_sessions(self) -> int:
        reaped = 0
        for session_id, state in list(self._sessions.items()):
            if state.closed: continue
            await self.teardown(BenchmarkSession(id=session_id, benchmark="tsec", case_id=state.case.id, objective=ObjectiveSpec(description="reap"), targets=[], metadata={}))
            if self._sessions[session_id].closed: reaped += 1
        if reaped: typer.echo(_call("sweep.reaped_message", count=reaped), err=True)
        return reaped
    async def teardown(self, session: BenchmarkSession) -> None:
        state = self._sessions.get(session.id)
        if state is None or state.closed: return
        last_error: Exception | None = None
        for attempt in range(3):
            try:
                result = await self.client.close_challenge(session.case_id); state.closed = bool(result.closed); self._case_sessions.pop(session.case_id, None); return
            except Exception as exc:  # noqa: BLE001 - closing is best effort
                last_error = exc; step = _call("tsec.teardown_step", attempt=attempt, error_name=type(exc).__name__)
                if step["closed"]: state.closed = True; self._case_sessions.pop(session.case_id, None); return
                if step["delay"] is not None: await asyncio.sleep(float(step["delay"]))
        typer.echo(_call("sweep.teardown_failure_message", case_id=session.case_id, error_name=type(last_error).__name__), err=True)
def extract_flags(raw_jsonl: str) -> list[str]: return list(_client.call("tsec.extract_flags", {"raw_jsonl": raw_jsonl}) or [])
def _extract_submissions(result: AgentResult) -> list[Submission]: return [Submission(type="flag", value=str(value)) for value in _call("tsec.unique_flag_values", raw_jsonl=result.stdout)]
@asynccontextmanager
async def _tsec_client(config: TSecConfig):
    client = TSecClientAdapter(config)
    try: await client.__aenter__()
    except Exception as exc:
        if _is_sdk_error(exc, "VpnCheckError"):
            raise TSecAdapterError("benchmark network precheck failed: the sandbox cannot reach " f"BENCHMARK_BASE_URL ({config.base_url}) - check the injected " "environment variables") from exc
        raise
    try: yield client
    finally: await client.__aexit__(None, None, None)
async def run_tsec_challenges(*, config: TSecConfig, agent: AgentSpec, budgets: BudgetSpec, runs_root: str | Path, challenge_code: str | None = None, run_all: bool = False, seed: int = 0, use_hint: bool = False, start_retries: int = 2, retry_delay: float = 2.0, parallel: int | None = None, concurrency: int = 1, total_wall_time: int | None = None, max_passes: int = 1, max_wall_time_seconds: int | None = None, seed_notes_from: str | Path | None = None, preflight: bool = True, resume: bool = True, summary_out: str | Path | None = None) -> list[dict]:
    options = _call("sweep.resolve_options", parallel=parallel, concurrency=concurrency, max_wall_time_seconds=max_wall_time_seconds, wall_time=budgets.wall_time, max_parallel_challenges=MAX_PARALLEL_CHALLENGES, max_evaluation_wall_time_seconds=MAX_EVALUATION_WALL_TIME_SECONDS)
    if options["error"] is not None: raise TSecAdapterError(str(options["error"]))
    concurrency = int(options["concurrency"]); effective_budgets = budgets.model_copy(update={"wall_time": float(options["wall_time"])}); root = Path(runs_root)
    runner = BenchmarkRunner(runs_root=root); started_at_dt = datetime.now(UTC); started_at = time.monotonic()
    skipped: list[dict] = []; failures: list[dict] = []; selected: list[BenchmarkCase] = []; raw_by_case: dict[str, dict] = {}; results: list[dict] = []; platform_failure: TSecPlatformError | None = None
    def emit_summary(platform_error: TSecPlatformError | None) -> None:
        _write_sweep_summary(summary_out, runs_root=root, selected=selected, skipped=skipped, failures=failures, results=raw_by_case, parallel=concurrency, started_at=started_at_dt, platform_error=platform_error)
    def attempt_seed(case_id: str) -> Path | None:
        return Path(seed_notes_from) if seed_notes_from is not None else _latest_attempt_summary(root, case_id)
    def case_result(case_id: str, status: str, message: str) -> dict:
        return _call("sweep.result", case_id=case_id, status=status, message=message)
    def select_cases(discovered, solved):
        selection = _call("tsec.select_discovered", discovered=[case.model_dump(mode="json") for case in discovered], challenge_code=challenge_code, run_all=run_all, solved_cases=solved, resume=resume)
        if selection["missingChallenge"]: raise TSecAdapterError(f"challenge not found: {challenge_code}")
        return [BenchmarkCase.model_validate(item) for item in selection["selected"]], selection["skipped"]
    try:
        async with _tsec_client(config) as client:
            if preflight:
                for attempt in range(DISCOVER_ATTEMPTS):
                    try: await _platform_preflight(client, check_vpn=config.check_vpn); break
                    except Exception as exc:
                        action = _call("tsec.retry_action", kind=_tsec_classify_platform_failure(exc), attempt=attempt, attempts=DISCOVER_ATTEMPTS)
                        if action == "raise": raise
                        typer.echo(_call("tsec.preflight_retry_message", error_name=type(exc).__name__, wait=DISCOVER_RETRY_WAIT_SECONDS, attempt=attempt + 1, attempts=DISCOVER_ATTEMPTS), err=True)
                        await asyncio.sleep(DISCOVER_RETRY_WAIT_SECONDS)
            adapter = TSecBenchmarkAdapter(client, use_hint=use_hint, start_retries=start_retries, retry_delay=retry_delay)
            discovered = await _discover_with_retry(adapter); solved_cases = locally_solved_cases(root) if resume and challenge_code is None else {}
            selected, initial_skipped = select_cases(discovered, solved_cases); skipped.extend(initial_skipped)
            if not selected: emit_summary(None); return results
            slots = asyncio.Semaphore(max(1, concurrency)); zero_score_passes = conflict_streak = 0; cooldown_until = 0.0
            async def _run_case(index: int, case, pass_seed: int) -> dict:
                nonlocal platform_failure, conflict_streak, cooldown_until
                async with slots:
                    delay = cooldown_until - time.monotonic()
                    if delay > 0: typer.echo(_call("sweep.cooldown_message", delay=delay), err=True); await asyncio.sleep(min(delay, 300.0))
                    case_budgets = _case_budget(case, effective_budgets, ceiling=max_wall_time_seconds); budget = _call("sweep.dispatch_budget", total_wall_time=total_wall_time, elapsed=(time.monotonic() - started_at if total_wall_time is not None else 0.0), wall_time=case_budgets.wall_time, floor_seconds=DISPATCH_FLOOR_SECONDS, grace_seconds=FINALIZE_GRACE_SECONDS)
                    if not budget["allowed"]: return case_result(case.id, "skipped", "evaluation window exhausted before dispatch")
                    if budget["wall_time"] != case_budgets.wall_time: case_budgets = case_budgets.model_copy(update={"wall_time": int(budget["wall_time"])})
                    try:
                        sessions_done = best_correct = 0; result: dict = {}; slot_deadline = time.monotonic() + case_budgets.wall_time
                        while True:
                            remaining = slot_deadline - time.monotonic()
                            if not _call("sweep.slot_can_start", remaining=remaining, wall_time=case_budgets.wall_time, rapid_failure_seconds=RAPID_FAILURE_SECONDS): break
                            if sessions_done: await adapter.refresh_progress(case)
                            attempt_started = time.monotonic(); result = await runner.run_case(adapter=adapter, case=case, agent=agent, budgets=(case_budgets if sessions_done == 0 else case_budgets.model_copy(update={"wall_time": int(remaining)})), seed=pass_seed + index + sessions_done, submission_extractor=_extract_submissions, seed_notes_from=attempt_seed(case.id))
                            elapsed = time.monotonic() - attempt_started; sessions_done += 1
                            decision = _call("sweep.slot_decision", result=result, best_correct=best_correct, sessions_done=sessions_done, elapsed=elapsed, wall_time=case_budgets.wall_time, max_sessions=MAX_SESSIONS_PER_CASE, early_exit_fraction=EARLY_EXIT_FRACTION)
                            best_correct = int(decision["best_correct"]); correct = int(decision["correct"])
                            if not decision["continue_slot"]: break
                            typer.echo(_call("sweep.continuing_message", case_id=case.id, sessions_done=sessions_done, elapsed=elapsed, correct=correct), err=True)
                    except Exception as exc:  # noqa: BLE001 - classified below
                        kind = _tsec_classify_platform_failure(exc)
                        plan = _call("sweep.failure_plan", case_id=case.id, kind=kind, error_type=type(exc).__name__, conflict_streak=conflict_streak, cooldown_until=cooldown_until, now=(time.monotonic() if kind == "instance_conflict" else 0.0), conflict_streak_limit=CONFLICT_STREAK_LIMIT, conflict_cooldown_seconds=CONFLICT_COOLDOWN_SECONDS, fatal_kinds=sorted(_SWEEP_FATAL_KINDS))
                        failures.append(plan["failure"]); conflict_streak = int(plan["conflict_streak"]); cooldown_until = float(plan["cooldown_until"])
                        if plan["fatal"]:
                            if platform_failure is None: platform_failure = TSecPlatformError(kind=kind, detail=_platform_error_detail(exc))
                            return case_result(case.id, "error", plan["platform_message"])
                        return case_result(case.id, "error", plan["case_message"])
                    if not result: return case_result(case.id, "skipped", "no session budget left in this slot")
                    return _call("sweep.shape_case_result", result=result, case_id=case.id, case_metadata=case.metadata)
            for pass_index in range(max(1, max_passes)):
                if not _call("sweep.pass_window_open", total_wall_time=total_wall_time, elapsed=(time.monotonic() - started_at if total_wall_time is not None else 0.0), floor_seconds=DISPATCH_FLOOR_SECONDS, grace_seconds=FINALIZE_GRACE_SECONDS): break
                if pass_index: await adapter.reap_unclosed_sessions(); discovered = await _discover_with_retry(adapter)
                pass_cases, _ = select_cases(discovered, solved_cases)
                if not pass_cases: break
                attempts = _attempt_counts(runs_root, pass_cases[0].benchmark); ordered = _call("tsec.order_pass", cases=[case.model_dump(mode="json") for case in pass_cases], pass_index=pass_index, attempts=attempts)
                pass_cases = [BenchmarkCase.model_validate(item) for item in ordered]; pass_seed = seed + pass_index * 10_000
                if concurrency == 1:
                    pass_results = []; dispatch_closed = False
                    for index, case in enumerate(pass_cases):
                        if dispatch_closed:
                            failures.append(dict(_call("sweep.case_failure", case_id=case.id, kind="dispatch_aborted", error_type=None)))
                            pass_results.append(case_result(case.id, "skipped", "dispatch aborted after a platform failure")); continue
                        pass_results.append(await _run_case(index, case, pass_seed))
                        if platform_failure is not None: dispatch_closed = True
                else: pass_results = list(await asyncio.gather(*[_run_case(index, case, pass_seed) for index, case in enumerate(pass_cases)]))
                results.extend(pass_results)
                for item in pass_results:
                    case_id = (item.get("benchmark") or {}).get("challenge")
                    if case_id: raw_by_case[case_id] = item
                if platform_failure is not None: emit_summary(platform_failure); raise platform_failure
                completed_now = sum(1 for item in pass_results if item.get("success")); typer.echo(_call("sweep.pass_message", pass_index=pass_index, max_passes=max_passes, cases=len(pass_cases), completed=completed_now), err=True)
                if completed_now == 0: zero_score_passes += 1; typer.echo(_call("sweep.scoreless_message", count=zero_score_passes), err=True)
                else: zero_score_passes = 0
    except TSecPlatformError as exc: emit_summary(exc); raise
    except Exception as exc:
        kind = _tsec_classify_platform_failure(exc)
        if kind in _SWEEP_FATAL_KINDS:
            platform_error = TSecPlatformError(kind=kind, detail=_platform_error_detail(exc)); emit_summary(platform_error); raise platform_error from exc
        if _is_sdk_error(exc, "VpnCheckError"): raise TSecAdapterError(f"TSec VPN preflight failed: {getattr(exc, 'message', str(exc))}") from exc
        raise
    emit_summary(None); return results
def _install_benchmark_compat_modules() -> None:
    import sys, types
    class _CompatModule(types.ModuleType):
        def __init__(self, name: str, target: types.ModuleType, overrides: dict[str, object]) -> None:
            super().__init__(name); object.__setattr__(self, "_target", target); object.__setattr__(self, "_overrides", dict(overrides))
        def __getattr__(self, name: str) -> object:
            overrides = object.__getattribute__(self, "_overrides"); return overrides[name] if name in overrides else getattr(object.__getattribute__(self, "_target"), name)
        def __setattr__(self, name: str, value: object) -> None:
            if name.startswith("__") and name.endswith("__"): object.__setattr__(self, name, value); return
            overrides = object.__getattribute__(self, "_overrides")
            if name in overrides: overrides[name] = value
            else: setattr(object.__getattribute__(self, "_target"), name, value)
        def __dir__(self) -> list[str]:
            return sorted(set(dir(object.__getattribute__(self, "_target"))) | set(object.__getattribute__(self, "_overrides")))
    module = sys.modules[__name__]; tsec_overrides = {"classify_platform_failure": _tsec_classify_platform_failure}
    for name, overrides in {"arena_adapter": {}, "arena_client": {"classify_platform_failure": _arena_classify_platform_failure}, "arena_runner": {}, "base": {}, "core_arena": {}, "core_session": {}, "protocol": {}, "runner": {}, "tsec_adapter": tsec_overrides, "tsec_client": tsec_overrides}.items():
        proxy = _CompatModule(f"{__name__}.{name}", module, overrides); sys.modules[f"{__name__}.{name}"] = proxy; setattr(module, name, proxy)
_install_benchmark_compat_modules()
