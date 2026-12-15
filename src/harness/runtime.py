"""TypeScript runtime core compatibility adapter.

Lifecycle, results, executor planning, checkpoints, objective evidence and
projections live in ``harness/runtime/*.mts`` and are bundled to
``harness/runtime/engine.mjs``. This module keeps the historical Python call
surface for the remaining Python callers; the decisions and file logic are made
by the TypeScript engine over a local JSON-lines pipe.
"""

from __future__ import annotations

from .ts_runtime import node_executable

import atexit
import json
import logging
import math
import os
import stat
import subprocess
import tempfile
import threading
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Iterable, Literal, Self

from pydantic import BaseModel, Field, model_validator

from .agent_workspace import sync_agent_workspace
from .budget import FINALIZE_GRACE_SECONDS
from .models import MAX_EXECUTOR_SESSIONS, AgentSpec, BudgetSpec
from .progress import ProgressLedger
from .secureio import fsync_directory, read_regular_text
from .solver_loop import SolverLoop
from .trace import TraceRecorder
from .verification import (
    AuthorizedObjectiveVerdict,
    ObjectiveStatus,
    ObjectiveVerdict,
    VerifierAuthority,
    VerifierRegistry,
)
from .world import (
    Capability,
    Entity,
    Goal,
    SQLiteWorldRepository,
    WorldContextBuilder,
    WorldRepository,
)

_logger = logging.getLogger("harness.runtime.checkpoint")

_ENGINE = Path(__file__).resolve().with_name("runtime") / "engine.mjs"

MAX_CHECKPOINT_BYTES = 8 * 1024 * 1024
EXECUTOR_DIRNAME = "executors"
SHARED_DIRNAME = "executor-shared"
SHARED_FINDINGS_NAME = "shared-findings.md"
ARCHIVE_DIRNAME = "archive"
MAX_FINDINGS_BYTES = 256 * 1024
MAX_FINDINGS_ARCHIVES = 32
SPLIT_BUDGET_FIELDS = ("max_tokens", "max_model_calls", "max_tool_calls", "max_cost_usd")
SESSION_COUNTER_FIELDS = (
    "tool_calls",
    "model_calls",
    "event_count",
    "verified_actions",
    "execution_succeeded",
    "evidence_confirmed",
    "capability_acquired",
    "goal_advanced",
    "contradicted_actions",
    "pending_actions",
    "skipped_verifications",
    "failure_count",
    "accepted_submissions",
    "rejected_submissions",
)
SESSION_STREAK_FIELDS = ("no_progress_count", "unconfirmed_progress")
SHARED_FINDINGS_HEADER = (
    "# Shared findings\n"
    "\n"
    "Append findings other competing sessions should see. The Harness archives\n"
    "snapshots of this file. Never write credentials or raw target data here.\n"
)
MAX_SUMMARY_ITEMS = 40
MAX_SUMMARY_TEXT = 200
MAX_AGENT_REPORT_CHARS = 4000
MAX_AGENT_REPORT_READ_BYTES = 256 * 1024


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
            raise _EngineError("Node.js is required for the runtime core")
        if not _ENGINE.is_file():
            raise _EngineError("runtime engine bundle is missing; run npm run build")
        self._process = subprocess.Popen(
            [node, "--disable-warning=ExperimentalWarning", str(_ENGINE)],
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
                raise _EngineError("runtime engine unavailable") from exc
            line = process.stdout.readline()
            if not line:
                raise _EngineError("runtime engine exited")
            response = json.loads(line)
            if not response.get("ok"):
                error = response.get("error") or {}
                name = str(error.get("name", ""))
                message = str(error.get("message", "runtime error"))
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


# ---------------------------------------------------------------------------
# Lifecycle
# ---------------------------------------------------------------------------

RunStatus = Literal[
    "objective_completed",
    "timeout",
    "budget_exceeded",
    "finished",
    "error",
    "cancelled",
]
RunPhase = Literal[
    "created",
    "running",
    "paused",
    "recovering",
    "verifying",
    "succeeded",
    "failed",
    "exhausted",
    "cancelled",
]


class RunLifecycle:
    """Pure run phase machine; callers own event normalization and side effects."""

    def __init__(self) -> None:
        self._phase: RunPhase = "created"

    @property
    def phase(self) -> RunPhase:
        return self._phase

    @property
    def terminal(self) -> bool:
        return bool(_client.call("lifecycle.terminal", {"phase": self._phase}))

    def transition(self, target: RunPhase) -> RunPhase:
        self._phase = _client.call(
            "lifecycle.transition", {"phase": self._phase, "target": target}
        )
        return self._phase

    def settle(
        self,
        *,
        succeeded: bool,
        exhausted: bool = False,
        cancelled: bool = False,
    ) -> RunPhase:
        self._phase = _client.call(
            "lifecycle.settle",
            {
                "phase": self._phase,
                "succeeded": succeeded,
                "exhausted": exhausted,
                "cancelled": cancelled,
            },
        )
        return self._phase

    def settle_for_status(self, status: RunStatus, *, success: bool = False) -> RunPhase:
        self._phase = _client.call(
            "lifecycle.settle_for_status",
            {"phase": self._phase, "status": status, "success": success},
        )
        return self._phase


def resolve_run_status(
    *,
    timed_out: bool,
    budget_exceeded: bool,
    objective_completed: bool = False,
) -> RunStatus:
    return _client.call(
        "lifecycle.resolve_status",
        {
            "timed_out": timed_out,
            "budget_exceeded": budget_exceeded,
            "objective_completed": objective_completed,
        },
    )


def resolve_run_phase(status: RunStatus, *, success: bool = False) -> RunPhase:
    return _client.call(
        "lifecycle.resolve_phase", {"status": status, "success": success}
    )


def transition_with_trace(
    lifecycle: RunLifecycle, trace: TraceRecorder, target: RunPhase
) -> RunPhase:
    previous = lifecycle.phase
    phase = lifecycle.transition(target)
    trace.emit("run.phase", data={"previous": previous, "phase": phase})
    return phase


def settle_with_trace(
    lifecycle: RunLifecycle,
    trace: TraceRecorder,
    status: RunStatus,
    *,
    success: bool = False,
) -> RunPhase:
    previous = lifecycle.phase
    phase = lifecycle.settle_for_status(status, success=success)
    trace.emit(
        "run.phase",
        data={"previous": previous, "phase": phase, "status": status},
    )
    return phase


# ---------------------------------------------------------------------------
# Results
# ---------------------------------------------------------------------------


def find_empty_run_dirs(runs_root: Path) -> list[Path]:
    found = _client.call(
        "results.find_empty_run_dirs", {"runs_root": str(runs_root)}
    )
    return [Path(item) for item in found or []]


def steer_counts(records: Iterable[dict[str, Any]]) -> dict[str, int]:
    materialized = list(records) if records is not None else []
    return _client.call("results.steer_counts", {"records": materialized})


def derive_run_metrics(
    *,
    trace: Iterable[dict[str, Any]] = (),
    feedback: Iterable[dict[str, Any]] = (),
) -> dict[str, Any]:
    return _client.call(
        "results.derive_metrics",
        {
            "trace": list(trace) if trace is not None else [],
            "feedback": list(feedback) if feedback is not None else [],
        },
    )


def submission_fraction(
    first_submission_ms: int | None, duration_ms: int | None
) -> float | None:
    return _client.call(
        "results.submission_fraction",
        {"first_submission_ms": first_submission_ms, "duration_ms": duration_ms},
    )


def persist_run_result(
    *, run_dir: Path, trace: TraceRecorder, result: dict[str, Any]
) -> None:
    payload = json.dumps(result, ensure_ascii=False, indent=2) + "\n"
    created = _client.call(
        "results.write_result", {"run_dir": str(run_dir), "payload": payload}
    )
    if not created:
        return
    trace.emit(
        "run.finished",
        data={
            "status": result["status"],
            "success": result["success"],
            "score": result["score"],
            "metrics": result["metrics"],
        },
    )


# ---------------------------------------------------------------------------
# Executors
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class ExecutorSessionPlan:
    """Everything one competing session needs to stay isolated."""

    index: int
    executor_id: str
    session_id: str
    agent: AgentSpec
    budgets: BudgetSpec
    root: Path
    workspace: Path


@dataclass(frozen=True)
class ExecutorPlan:
    """Sessions for one case plus the optional shared findings channel."""

    sessions: tuple[ExecutorSessionPlan, ...]
    shared_dir: Path | None = None
    findings_path: Path | None = None

    @property
    def competing(self) -> bool:
        return len(self.sessions) > 1


def split_budgets(budgets: BudgetSpec, sessions: int) -> BudgetSpec:
    updated = _client.call(
        "executors.split_budgets",
        {"budgets": budgets.model_dump(), "sessions": sessions},
    )
    if sessions == 1:
        return budgets
    return BudgetSpec.model_validate(updated)


def plan_executor_sessions(
    *,
    agent: AgentSpec,
    budgets: BudgetSpec,
    run_dir: Path,
) -> ExecutorPlan:
    specs = agent.with_executors()
    executor_ids = (
        [specs[0].id]
        if len(specs) == 1
        else [executor.id for executor in agent.executors]
    )
    result = _client.call(
        "executors.plan",
        {
            "session_ids": [spec.id for spec in specs],
            "executor_ids": executor_ids,
            "budgets": budgets.model_dump(),
            "run_dir": str(run_dir),
            "max_sessions": MAX_EXECUTOR_SESSIONS,
        },
    )
    budget_share = result.get("budget_share")
    share = (
        budgets
        if budget_share is None
        else BudgetSpec.model_validate(budget_share)
    )
    sessions: list[ExecutorSessionPlan] = []
    for item in result.get("sessions", []):
        index = int(item["index"])
        sessions.append(
            ExecutorSessionPlan(
                index=index,
                executor_id=str(item["executor_id"]),
                session_id=str(item["session_id"]),
                agent=specs[index],
                budgets=share,
                root=Path(item["root"]),
                workspace=Path(item["workspace"]),
            )
        )
    shared_dir = result.get("shared_dir")
    findings_path = result.get("findings_path")
    return ExecutorPlan(
        sessions=tuple(sessions),
        shared_dir=Path(shared_dir) if shared_dir is not None else None,
        findings_path=Path(findings_path) if findings_path is not None else None,
    )


def prepare_shared_findings(plan: ExecutorPlan) -> Path | None:
    result = _client.call(
        "executors.prepare_shared",
        {
            "shared_dir": str(plan.shared_dir) if plan.shared_dir is not None else None,
            "findings_path": (
                str(plan.findings_path) if plan.findings_path is not None else None
            ),
        },
    )
    return Path(result) if result is not None else None


def prepare_executor_directories(plan: ExecutorPlan) -> None:
    _client.call(
        "executors.prepare_directories",
        {"roots": [str(session.root) for session in plan.sessions]},
    )


class FindingsArchive:
    """Archive each distinct snapshot of the shared findings file."""

    def __init__(
        self,
        *,
        run_dir: Path,
        limit: int = MAX_FINDINGS_ARCHIVES,
    ) -> None:
        self.findings = run_dir / SHARED_DIRNAME / SHARED_FINDINGS_NAME
        self.root = run_dir / SHARED_DIRNAME / ARCHIVE_DIRNAME
        self.limit = max(limit, 1)
        self.sequence = 0
        self.digest: str | None = None

    def snapshot(self) -> Path | None:
        result = _client.call(
            "executors.findings_snapshot",
            {
                "run_dir": str(self.findings.parent.parent),
                "limit": self.limit,
                "sequence": self.sequence,
                "digest": self.digest,
            },
        )
        if result is None:
            return None
        self.sequence = int(result["sequence"])
        self.digest = str(result["digest"])
        return Path(result["path"])


def fold_session_progress(
    run_progress: ProgressLedger,
    sessions: Iterable[ProgressLedger],
) -> None:
    def fields(ledger: ProgressLedger) -> dict[str, Any]:
        data = {
            name: getattr(ledger, name)
            for name in (*SESSION_COUNTER_FIELDS, *SESSION_STREAK_FIELDS)
        }
        data["budget_used"] = dict(ledger.budget_used)
        data["failed_skill_counts"] = dict(ledger.failed_skill_counts)
        return data

    result = _client.call(
        "executors.fold_progress",
        {
            "run": fields(run_progress),
            "sessions": [fields(ledger) for ledger in sessions],
        },
    )
    updates = result["updates"]
    for name in (*SESSION_COUNTER_FIELDS, *SESSION_STREAK_FIELDS):
        setattr(run_progress, name, int(updates[name]))
    run_progress.budget_used = {
        str(key): float(value) for key, value in updates["budget_used"].items()
    }
    run_progress.failed_skill_counts = {
        str(key): int(value) for key, value in updates["failed_skill_counts"].items()
    }


# ---------------------------------------------------------------------------
# Checkpoints
# ---------------------------------------------------------------------------


class RunCheckpoint(BaseModel):
    schema_version: Literal["harness/checkpoint/v2", "harness/checkpoint/v3"] = (
        "harness/checkpoint/v2"
    )
    run_id: str
    world_revision: int = Field(ge=0)
    event_offset: int = Field(ge=0)
    feedback_offset: int = Field(ge=0)
    gateway_event_offset: int = Field(default=0, ge=0)
    budget_used: dict[str, int | float] = Field(default_factory=dict)
    pending_actions: list[dict[str, Any]] = Field(default_factory=list)
    agent_session_id: str | None = Field(default=None, min_length=1, max_length=256)
    session_checkpoint_id: str | None = None
    processed_event_ids: dict[str, str] = Field(default_factory=dict)
    progress_event_count: int | None = Field(default=None, ge=0)

    @model_validator(mode="before")
    @classmethod
    def validate_budget_usage_types(cls, value: Any) -> Any:
        if not isinstance(value, dict):
            return value
        budget_used = value.get("budget_used", {})
        if isinstance(budget_used, dict):
            if any(
                isinstance(metric, bool) or not isinstance(metric, (int, float))
                for metric in budget_used.values()
            ):
                raise ValueError("checkpoint budget usage must contain numeric values")
            counter_fields = {
                "input_tokens",
                "output_tokens",
                "total_tokens",
                "model_calls",
                "tool_calls",
            }
            if any(
                field in budget_used and type(budget_used[field]) is not int
                for field in counter_fields
            ):
                raise ValueError("checkpoint token and call usage must be integers")
        return value

    @model_validator(mode="after")
    def validate_recovery_data(self) -> Self:
        if any(not math.isfinite(value) or value < 0 for value in self.budget_used.values()):
            raise ValueError("checkpoint budget usage must be finite and non-negative")
        pending_ids: set[str] = set()
        for action in self.pending_actions:
            action_id = action.get("tool_call_id")
            if action_id is not None and (not isinstance(action_id, str) or not action_id):
                raise ValueError("checkpoint action IDs must be non-empty strings")
            if isinstance(action_id, str) and action_id in pending_ids:
                raise ValueError("checkpoint pending action IDs must be unique")
            if isinstance(action_id, str):
                pending_ids.add(action_id)
        return self


class ActionReconciliation(BaseModel):
    run_id: str
    reconciled_at: datetime = Field(default_factory=lambda: datetime.now(UTC))
    outcomes: dict[str, Literal["succeeded", "failed", "unknown"]]


class FileCheckpointStore:
    """Replace a JSON checkpoint atomically on the same filesystem."""

    def __init__(self, path: str | Path) -> None:
        self.path = Path(path)

    def save(self, checkpoint: RunCheckpoint) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        payload = _client.call(
            "checkpoint.encode", {"record": checkpoint.model_dump(mode="json")}
        ).encode("utf-8")
        fd, tmp_name = tempfile.mkstemp(
            dir=self.path.parent, prefix=f".{self.path.name}.", suffix=".tmp"
        )
        try:
            with os.fdopen(fd, "wb") as stream:
                stream.write(payload)
                stream.flush()
                os.fsync(stream.fileno())
            os.replace(tmp_name, self.path)
            fsync_directory(self.path.parent)
        finally:
            if os.path.exists(tmp_name):
                os.unlink(tmp_name)

    def load(self) -> RunCheckpoint | None:
        try:
            path_stat = self.path.stat(follow_symlinks=False)
        except FileNotFoundError:
            return None
        if not stat.S_ISREG(path_stat.st_mode):
            raise ValueError("checkpoint path must be a regular file")
        payload = read_regular_text(self.path, max_bytes=MAX_CHECKPOINT_BYTES)
        data = json.loads(payload)
        migrated = _client.call("checkpoint.migrate", {"data": data})
        return RunCheckpoint.model_validate(migrated)


def _write_reconciliation_report(path: Path, reconciliation: ActionReconciliation) -> None:
    payload = reconciliation.model_dump_json(indent=2) + "\n"
    descriptor, temporary_name = tempfile.mkstemp(
        dir=path.parent, prefix=f".{path.name}.", suffix=".tmp"
    )
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8") as stream:
            stream.write(payload)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary_name, path)
        fsync_directory(path.parent)
    finally:
        if os.path.exists(temporary_name):
            os.unlink(temporary_name)


async def save_session_checkpoint(
    *,
    run_dir: Path,
    session: Any,
    world_revision: int,
    progress: Any,
    budget_used: dict[str, float] | None = None,
    processed_event_ids: dict[str, str] | None = None,
) -> RunCheckpoint | None:
    get_checkpoint = getattr(session, "checkpoint", None)
    if not callable(get_checkpoint):
        return None
    cursor = await get_checkpoint()
    active_actions = getattr(progress, "active_actions", {})
    last_action = getattr(progress, "last_action", None)
    usage_snapshot = getattr(session, "usage_metrics", {})
    record_data = _client.call(
        "checkpoint.session_record",
        {
            "run_id": run_dir.name,
            "world_revision": world_revision,
            "cursor": {
                "id": getattr(cursor, "id", None),
                "session_id": getattr(cursor, "session_id", None),
                "event_offset": cursor.event_offset,
                "feedback_offset": cursor.feedback_offset,
                "gateway_event_offset": getattr(cursor, "gateway_event_offset", 0),
            },
            "active_actions": (
                {str(key): dict(value) for key, value in active_actions.items()}
                if isinstance(active_actions, dict)
                else None
            ),
            "last_action": dict(last_action) if isinstance(last_action, dict) else None,
            "budget_used": dict(budget_used) if budget_used is not None else None,
            "usage_metrics": usage_snapshot if isinstance(usage_snapshot, dict) else None,
            "processed_event_ids": (
                dict(processed_event_ids) if processed_event_ids is not None else None
            ),
            "progress_event_count": getattr(progress, "event_count", None),
        },
    )
    record = RunCheckpoint.model_validate(record_data)
    FileCheckpointStore(run_dir / "checkpoint.json").save(record)
    return record


async def persist_control_state(
    *,
    run_dir: Path,
    session: Any,
    world_revision: int,
    progress: Any,
    budget_used: dict[str, float] | None = None,
    processed_event_ids: dict[str, str] | None = None,
) -> RunCheckpoint | None:
    record = await save_session_checkpoint(
        run_dir=run_dir,
        session=session,
        world_revision=world_revision,
        progress=progress,
        budget_used=budget_used,
        processed_event_ids=processed_event_ids,
    )
    progress.write(run_dir / "progress.json")
    return record


def load_recovery_state(
    run_dir: Path,
    *,
    current_world_revision: int | None = None,
    trace: Any | None = None,
) -> tuple[RunCheckpoint, Any]:
    with _reconciliation_lock(run_dir):
        record = FileCheckpointStore(run_dir / "checkpoint.json").load()
        if record is None:
            raise FileNotFoundError(run_dir / "checkpoint.json")
        _client.call(
            "checkpoint.recovery_checkpoint",
            {
                "checkpoint": record.model_dump(mode="json"),
                "run_id_expected": run_dir.name,
                "current_world_revision": current_world_revision,
            },
        )
        ledger = ProgressLedger.model_validate_json(
            read_regular_text(run_dir / "progress.json", max_bytes=8 * 1024 * 1024)
        )
        result = _client.call(
            "checkpoint.recovery_progress",
            {
                "checkpoint": record.model_dump(mode="json"),
                "progress": ledger.model_dump(mode="json"),
            },
        )
        skew = int(result["skew"])
        if skew == 1:
            _logger.warning(
                "recovery progress skew checkpoint=%s progress=%s",
                record.progress_event_count,
                ledger.event_count,
            )
            if trace is not None:
                trace.emit(
                    "run.recovery.skew",
                    actor="harness",
                    data={
                        "skew": 1,
                        "checkpoint_event_count": record.progress_event_count,
                        "progress_event_count": ledger.event_count,
                    },
                )
        return record, ledger


def reconcile_pending_actions(
    run_dir: str | Path,
    *,
    outcomes: dict[str, Literal["succeeded", "failed", "unknown"]],
) -> ActionReconciliation:
    path = Path(run_dir)
    with _run_action_owner(path), _reconciliation_lock(path):
        if not outcomes:
            raise ValueError("at least one pending action outcome is required")
        try:
            terminal = (path / "result.json").lstat() is not None
        except FileNotFoundError:
            terminal = False
        if terminal:
            raise ValueError("terminal runs cannot be reconciled")
        store = FileCheckpointStore(path / "checkpoint.json")
        checkpoint = store.load()
        if checkpoint is None:
            raise FileNotFoundError(path / "checkpoint.json")
        if checkpoint.run_id != path.name:
            raise ValueError("checkpoint run ID mismatch")
        progress_path = path / "progress.json"
        progress = ProgressLedger.model_validate_json(
            read_regular_text(progress_path, max_bytes=8 * 1024 * 1024)
        )
        report_path = path / "action.reconciliation.json"
        report_exists = report_path.is_file()
        prior = (
            ActionReconciliation.model_validate_json(
                read_regular_text(report_path, max_bytes=1024 * 1024)
            )
            if report_exists
            else None
        )
        result = _client.call(
            "checkpoint.reconcile",
            {
                "checkpoint": checkpoint.model_dump(mode="json"),
                "progress": progress.model_dump(mode="json"),
                "outcomes": dict(outcomes),
                "run_id_expected": path.name,
                "terminal": False,
                "report_exists": report_exists,
                "prior_report": prior.model_dump(mode="json") if prior else None,
                "reconciled_at": datetime.now(UTC).isoformat(),
            },
        )
        mode = result["mode"]
        reconciliation = ActionReconciliation.model_validate(result["reconciliation"])
        if mode == "prior":
            return reconciliation
        if mode == "recorded":
            _write_reconciliation_report(report_path, reconciliation)
            return reconciliation
        updates = result["updates"]
        if isinstance(progress.active_actions, dict):
            progress.active_actions = dict(updates["active_actions"])
        progress.reconciled_actions = dict(updates["reconciled_actions"])
        if "last_action" in updates:
            progress.last_action = updates["last_action"]
        progress.execution_succeeded = int(updates["execution_succeeded"])
        progress.no_progress_count = int(updates["no_progress_count"])
        progress.failure_count = int(updates["failure_count"])
        progress.write(progress_path)
        unresolved = list(result["unresolved"] or [])
        store.save(checkpoint.model_copy(update={"pending_actions": unresolved}))
        _write_reconciliation_report(report_path, reconciliation)
        return reconciliation


@contextmanager
def run_action_owner(run_dir: str | Path):
    with _run_action_owner(Path(run_dir)):
        yield


@contextmanager
def _run_action_owner(run_dir: Path):
    if not hasattr(os, "O_NOFOLLOW") or not hasattr(os, "O_DIRECTORY"):
        raise OSError("platform does not support safe action ownership locking")
    directory_fd = os.open(run_dir, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        flags = os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | getattr(os, "O_CLOEXEC", 0)
        lock_fd = os.open(".run-action-owner.lock", flags, 0o600, dir_fd=directory_fd)
    finally:
        os.close(directory_fd)
    try:
        if not stat.S_ISREG(os.fstat(lock_fd).st_mode):
            raise OSError("run action owner lock must be a regular file")
        import fcntl

        try:
            fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError as exc:
            raise RuntimeError("run has an active action owner") from exc
        try:
            yield
        finally:
            fcntl.flock(lock_fd, fcntl.LOCK_UN)
    finally:
        os.close(lock_fd)


@contextmanager
def _reconciliation_lock(run_dir: Path):
    if not hasattr(os, "O_NOFOLLOW") or not hasattr(os, "O_DIRECTORY"):
        raise OSError("platform does not support safe action reconciliation locking")
    directory_fd = os.open(run_dir, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        flags = os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | getattr(os, "O_CLOEXEC", 0)
        lock_fd = os.open(".action-reconciliation.lock", flags, 0o600, dir_fd=directory_fd)
    finally:
        os.close(directory_fd)
    try:
        if not stat.S_ISREG(os.fstat(lock_fd).st_mode):
            raise OSError("action reconciliation lock must be a regular file")
        import fcntl

        while True:
            try:
                fcntl.flock(lock_fd, fcntl.LOCK_EX)
                break
            except InterruptedError:
                continue
        try:
            yield
        finally:
            fcntl.flock(lock_fd, fcntl.LOCK_UN)
    finally:
        os.close(lock_fd)


# ---------------------------------------------------------------------------
# Objective evidence
# ---------------------------------------------------------------------------


def persist_objective_verdict(
    *,
    run_dir: Path,
    run_id: str,
    world_revision: int,
    producer_authority: VerifierAuthority,
    registry: VerifierRegistry,
    progress: ProgressLedger,
    trace: TraceRecorder,
    success: bool | None = None,
    score: float = 0.0,
    milestones: dict[str, bool] | None = None,
    status: ObjectiveStatus | None = None,
    failure_type: str | None = None,
) -> AuthorizedObjectiveVerdict:
    result = _client.call(
        "evidence.persist",
        {
            "run_dir": str(run_dir),
            "run_id": run_id,
            "world_revision": world_revision,
            "producer": producer_authority.producer,
            "captured_at": datetime.now(UTC).isoformat(),
            "success": success,
            "score": float(score) if isinstance(score, (int, float)) else score,
            "milestones": dict(milestones) if milestones is not None else None,
            "status": status,
            "failure_type": failure_type,
        },
    )
    verdict = ObjectiveVerdict.model_validate(result["verdict"])
    authorized = registry.authorize_objective(producer_authority, verdict)
    progress.record_objective_verdict(authorized, registry)
    trace.emit(
        "objective.verdict",
        actor="harness",
        data=verdict.model_dump(mode="json"),
    )
    return authorized


# ---------------------------------------------------------------------------
# Projections
# ---------------------------------------------------------------------------


def finalize_world_goal(
    *,
    world: WorldRepository,
    goal: Goal,
    context_builder: WorldContextBuilder,
    run_dir: Path,
    status: str,
    success: bool,
    score: float,
) -> None:
    goal.status = "completed" if success else "failed"
    goal.attributes.update({"run_status": status, "score": score, "success": success})
    world.upsert("goal", goal)
    snapshot = world.readonly_snapshot
    focus = context_builder.build_focus(snapshot, reference=goal.description)
    (run_dir / "world.context.txt").write_text(
        context_builder.render(snapshot, focus=focus),
        encoding="utf-8",
    )


def world_result(
    *,
    world: WorldRepository,
    solver_loop: SolverLoop,
    agent_id: str,
    agent_ids: Iterable[str] | None = None,
    extra_solver_loops: Iterable[SolverLoop] = (),
) -> dict:
    ids = list(agent_ids) if agent_ids is not None else [agent_id]
    loops = (solver_loop, *extra_solver_loops)
    stats = [
        {
            "aci_accepted": loop.stats.aci_accepted,
            "aci_rejected": loop.stats.aci_rejected,
            "aci_world_mutations": loop.stats.aci_world_mutations,
            "inbox_accepted": loop.stats.inbox_accepted,
            "inbox_rejected": loop.stats.inbox_rejected,
        }
        for loop in loops
    ]
    return _client.call(
        "projections.world_result",
        {
            "revision": world.revision,
            "events": [{"actor": event.actor} for event in world.events()],
            "agent_ids": ids,
            "loops": stats,
        },
    )


def network_result(agent: AgentSpec) -> dict:
    return _client.call(
        "projections.network_result", {"profile": agent.network_profile}
    )


def _record_map(store: Any) -> dict[str, Any]:
    return {
        str(key): (
            value.model_dump(mode="json") if hasattr(value, "model_dump") else value
        )
        for key, value in store.items()
    }


def run_summary(
    *,
    world: WorldRepository,
    progress: ProgressLedger,
    run_dir: Path,
    outcome: dict,
    agent_report_path: Path | None = None,
) -> dict:
    snapshot = world.snapshot
    return _client.call(
        "projections.run_summary",
        {
            "world": {
                "observations": _record_map(snapshot.observations),
                "capabilities": _record_map(snapshot.capabilities),
                "artifacts": _record_map(snapshot.artifacts),
                "actions": _record_map(snapshot.actions),
            },
            "progress": {
                "model_calls": progress.model_calls,
                "tool_calls": progress.tool_calls,
                "failed_skill_counts": dict(progress.failed_skill_counts),
                "accepted_submissions": progress.accepted_submissions,
                "rejected_submissions": progress.rejected_submissions,
                "blocked_subgoals": list(progress.blocked_subgoals),
                "no_progress_count": progress.no_progress_count,
                "wall_time_expired": progress.wall_time_expired,
            },
            "run_dir": str(run_dir),
            "outcome": outcome,
            "agent_report_path": (
                str(agent_report_path) if agent_report_path is not None else None
            ),
        },
    )


# ---------------------------------------------------------------------------
# Bootstrap
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class SolverRuntime:
    world: WorldRepository
    context_builder: WorldContextBuilder
    progress: ProgressLedger
    verifier_registry: VerifierRegistry
    loop: SolverLoop


def bootstrap_solver(
    *,
    run_dir: Path,
    trace: TraceRecorder,
    goal: Goal,
    actor: str,
    context_query: str,
    world_repository_factory=SQLiteWorldRepository,
    targets: Iterable[Entity] = (),
    target_actor: str | None = None,
    budget_limits: dict[str, float] | None = None,
    processed_event_ids: dict[str, str] | None = None,
    verifier_registry: VerifierRegistry | None = None,
    agent_workspace: Path | None = None,
    resume_existing: bool = False,
    seed_world: bool = True,
    context_token_budget: int | None = None,
    context_window_tokens: int | None = None,
    max_consecutive_refusals: int = 0,
    finalize_requests_submission: bool = False,
    submission_due_fraction: float | None = None,
) -> SolverRuntime:
    world = world_repository_factory(run_dir / "world.events.jsonl")
    if not resume_existing and seed_world:
        world.upsert("goal", goal)
    target_list = list(targets)
    if seed_world:
        actions = _client.call(
            "bootstrap.plan_targets",
            {
                "targets": [target.model_dump(mode="json") for target in target_list],
                "actor": actor,
                "target_actor": target_actor,
            },
        )
        for action in actions:
            index = int(action["index"])
            if action["kind"] == "entity":
                world.upsert("entity", target_list[index], actor=action["actor"])
            else:
                world.upsert(
                    "capability",
                    Capability.model_validate(action["capability"]),
                    actor=action["actor"],
                )

    context_builder = WorldContextBuilder(token_budget=context_token_budget)
    snapshot = world.snapshot
    focus = context_builder.build_focus(snapshot, reference=context_query)
    initial_context = context_builder.render(snapshot, query=context_query, focus=focus)
    (run_dir / "world.context.txt").write_text(initial_context, encoding="utf-8")
    progress = (
        ProgressLedger.model_validate_json(
            read_regular_text(run_dir / "progress.json", max_bytes=8 * 1024 * 1024)
        )
        if resume_existing
        else ProgressLedger(
            active_goal=goal.id,
            budget_limits=budget_limits or {},
            wall_time_grace_seconds=FINALIZE_GRACE_SECONDS,
        )
    )
    verifier_registry = verifier_registry or VerifierRegistry()
    if context_window_tokens is not None and context_window_tokens > 0:
        progress.context_window_tokens = context_window_tokens
    progress.max_consecutive_refusals = max(0, max_consecutive_refusals)
    progress.write(run_dir / "progress.json")

    def sync_workspace() -> None:
        if agent_workspace is not None:
            sync_agent_workspace(run_dir=run_dir, workspace=agent_workspace)

    loop = SolverLoop(
        world=world,
        progress=progress,
        run_dir=run_dir,
        trace=trace,
        actor=actor,
        context_query=context_query,
        planned_world_revision=snapshot.revision,
        context_builder=context_builder,
        verifier_registry=verifier_registry,
        world_inbox_path=(agent_workspace / "world.inbox.jsonl")
        if agent_workspace is not None
        else None,
        summary_path=(agent_workspace / "agent.summary.md")
        if agent_workspace is not None
        else None,
        notes_dir=(agent_workspace / "notes") if agent_workspace is not None else None,
        sync_agent_views=sync_workspace,
        finalize_requests_submission=finalize_requests_submission,
        submission_due_fraction=submission_due_fraction,
        processed_event_ids=processed_event_ids,
    )
    return SolverRuntime(
        world=world,
        context_builder=context_builder,
        progress=progress,
        verifier_registry=verifier_registry,
        loop=loop,
    )


def _install_compat_submodules() -> None:
    import sys

    module = sys.modules[__name__]
    for name in (
        "bootstrap",
        "checkpoint",
        "evidence",
        "executors",
        "lifecycle",
        "projections",
        "results",
    ):
        sys.modules[f"harness.runtime.{name}"] = module
        setattr(module, name, module)


_install_compat_submodules()
