from __future__ import annotations
import json
import logging
import math
import os
import stat
import sys
import tempfile
from contextlib import contextmanager
from dataclasses import asdict, make_dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Iterable, Literal
from pydantic import BaseModel, Field, create_model, model_validator  # noqa: E702
from .agent_workspace import sync_agent_workspace
from .budget import FINALIZE_GRACE_SECONDS
from .models import MAX_EXECUTOR_SESSIONS, AgentSpec, BudgetSpec
from .progress import ProgressLedger
from .secureio import fsync_directory, read_regular_text
from .solver_loop import SolverLoop
from .trace import TraceRecorder
from .ts_runtime import RpcClient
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
)  # noqa: E702

_logger = logging.getLogger("harness.runtime.checkpoint")
_ENGINE = Path(__file__).resolve().with_name("runtime") / "engine.mjs"
_client = RpcClient(_ENGINE, label="runtime core")
_call = _client.call  # noqa: E702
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
SESSION_STREAK_FIELDS = ("no_progress_count", "unconfirmed_progress")  # noqa: E702
SHARED_FINDINGS_HEADER = "# Shared findings\n\nAppend findings other competing sessions should see. The Harness archives\nsnapshots of this file. Never write credentials or raw target data here.\n"
MAX_SUMMARY_ITEMS = 40
MAX_SUMMARY_TEXT = 200
MAX_AGENT_REPORT_CHARS = 4000
MAX_AGENT_REPORT_READ_BYTES = 256 * 1024
_USAGE_COUNTERS = frozenset(
    {"input_tokens", "output_tokens", "total_tokens", "model_calls", "tool_calls"}
)
RunStatus = Literal[
    "objective_completed", "timeout", "budget_exceeded", "finished", "error", "cancelled"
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
]  # noqa: E702


class RunLifecycle:
    def __init__(self) -> None:
        self._phase: RunPhase = "created"

    phase = property(lambda self: self._phase)
    terminal = property(lambda self: bool(_call("lifecycle.terminal", {"phase": self._phase})))  # noqa: E702

    def transition(self, target: RunPhase) -> RunPhase:
        self._phase = _call("lifecycle.transition", {"phase": self._phase, "target": target})
        return self._phase  # noqa: E702

    def settle(
        self, *, succeeded: bool, exhausted: bool = False, cancelled: bool = False
    ) -> RunPhase:
        self._phase = _call(
            "lifecycle.settle",
            {
                "phase": self._phase,
                "succeeded": succeeded,
                "exhausted": exhausted,
                "cancelled": cancelled,
            },
        )
        return self._phase  # noqa: E702

    def settle_for_status(self, status: RunStatus, *, success: bool = False) -> RunPhase:
        self._phase = _call(
            "lifecycle.settle_for_status",
            {"phase": self._phase, "status": status, "success": success},
        )
        return self._phase  # noqa: E702


def resolve_run_status(
    *, timed_out: bool, budget_exceeded: bool, objective_completed: bool = False
) -> RunStatus:
    return _call(
        "lifecycle.resolve_status",
        {
            "timed_out": timed_out,
            "budget_exceeded": budget_exceeded,
            "objective_completed": objective_completed,
        },
    )


def resolve_run_phase(status: RunStatus, *, success: bool = False) -> RunPhase:
    return _call("lifecycle.resolve_phase", {"status": status, "success": success})


def transition_with_trace(
    lifecycle: RunLifecycle, trace: TraceRecorder, target: RunPhase
) -> RunPhase:
    previous, phase = lifecycle.phase, lifecycle.transition(target)
    trace.emit("run.phase", data={"previous": previous, "phase": phase})
    return phase  # noqa: E702


def settle_with_trace(
    lifecycle: RunLifecycle, trace: TraceRecorder, status: RunStatus, *, success: bool = False
) -> RunPhase:
    previous, phase = lifecycle.phase, lifecycle.settle_for_status(status, success=success)
    trace.emit("run.phase", data={"previous": previous, "phase": phase, "status": status})
    return phase  # noqa: E702


def find_empty_run_dirs(runs_root: Path) -> list[Path]:
    return [
        Path(item)
        for item in _call("results.find_empty_run_dirs", {"runs_root": str(runs_root)}) or []
    ]


def steer_counts(records: Iterable[dict[str, Any]]) -> dict[str, int]:
    return _call("results.steer_counts", {"records": list(records) if records is not None else []})


def derive_run_metrics(
    *, trace: Iterable[dict[str, Any]] = (), feedback: Iterable[dict[str, Any]] = ()
) -> dict[str, Any]:
    return _call(
        "results.derive_metrics",
        {
            "trace": list(trace) if trace is not None else [],
            "feedback": list(feedback) if feedback is not None else [],
        },
    )


def submission_fraction(first_submission_ms: int | None, duration_ms: int | None) -> float | None:
    return _call(
        "results.submission_fraction",
        {"first_submission_ms": first_submission_ms, "duration_ms": duration_ms},
    )


def persist_run_result(*, run_dir: Path, trace: TraceRecorder, result: dict[str, Any]) -> None:
    payload = json.dumps(result, ensure_ascii=False, indent=2) + "\n"
    created = _call("results.write_result", {"run_dir": str(run_dir), "payload": payload})
    created and trace.emit(
        "run.finished", data={key: result[key] for key in ("status", "success", "score", "metrics")}
    )  # noqa: E702


ExecutorSessionPlan = make_dataclass(
    "ExecutorSessionPlan",
    [
        ("index", int),
        ("executor_id", str),
        ("session_id", str),
        ("agent", AgentSpec),
        ("budgets", BudgetSpec),
        ("root", Path),
        ("workspace", Path),
    ],
    frozen=True,
    namespace={
        "__module__": __name__,
        "__doc__": "Everything one competing session needs to stay isolated.",
    },
)
ExecutorPlan = make_dataclass(
    "ExecutorPlan",
    [
        ("sessions", tuple[Any, ...]),
        ("shared_dir", Path | None, None),
        ("findings_path", Path | None, None),
    ],
    frozen=True,
    namespace={
        "__module__": __name__,
        "__doc__": "Sessions for one case plus the optional shared findings channel.",
        "competing": property(lambda self: len(self.sessions) > 1),
    },
)  # noqa: E702


def split_budgets(budgets: BudgetSpec, sessions: int) -> BudgetSpec:
    updated = _call(
        "executors.split_budgets", {"budgets": budgets.model_dump(), "sessions": sessions}
    )
    return budgets if sessions == 1 else BudgetSpec.model_validate(updated)  # noqa: E702


def plan_executor_sessions(*, agent: AgentSpec, budgets: BudgetSpec, run_dir: Path) -> Any:
    specs = agent.with_executors()
    executor_ids = [specs[0].id] if len(specs) == 1 else [item.id for item in agent.executors]
    result = _call(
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
    share = budgets if budget_share is None else BudgetSpec.model_validate(budget_share)
    sessions = tuple(
        ExecutorSessionPlan(
            index=int(item["index"]),
            executor_id=str(item["executor_id"]),
            session_id=str(item["session_id"]),
            agent=specs[int(item["index"])],
            budgets=share,
            root=Path(item["root"]),
            workspace=Path(item["workspace"]),
        )
        for item in result.get("sessions", [])
    )
    shared, findings = result.get("shared_dir"), result.get("findings_path")
    return ExecutorPlan(
        sessions=sessions,
        shared_dir=None if shared is None else Path(shared),
        findings_path=None if findings is None else Path(findings),
    )  # noqa: E702


def prepare_shared_findings(plan: Any) -> Path | None:
    result = _call(
        "executors.prepare_shared",
        {
            "shared_dir": None if plan.shared_dir is None else str(plan.shared_dir),
            "findings_path": None if plan.findings_path is None else str(plan.findings_path),
        },
    )
    return None if result is None else Path(result)  # noqa: E702


def prepare_executor_directories(plan: Any) -> None:
    _call("executors.prepare_directories", {"roots": [str(item.root) for item in plan.sessions]})


class FindingsArchive:
    def __init__(self, *, run_dir: Path, limit: int = MAX_FINDINGS_ARCHIVES) -> None:
        self.findings = run_dir / SHARED_DIRNAME / SHARED_FINDINGS_NAME
        self.root = run_dir / SHARED_DIRNAME / ARCHIVE_DIRNAME
        self.limit, self.sequence = max(limit, 1), 0
        self.digest: str | None = None  # noqa: E702

    def snapshot(self) -> Path | None:
        if (
            result := _call(
                "executors.findings_snapshot",
                {
                    "run_dir": str(self.findings.parent.parent),
                    "limit": self.limit,
                    "sequence": self.sequence,
                    "digest": self.digest,
                },
            )
        ) is None:
            return None  # noqa: E701
        self.sequence, self.digest = int(result["sequence"]), str(result["digest"])
        return Path(result["path"])  # noqa: E702


def fold_session_progress(run_progress: ProgressLedger, sessions: Iterable[ProgressLedger]) -> None:
    updates = _call(
        "executors.fold_progress",
        {
            "run": run_progress.model_dump(mode="json"),
            "sessions": [ledger.model_dump(mode="json") for ledger in sessions],
        },
    )["updates"]
    names = (*SESSION_COUNTER_FIELDS, *SESSION_STREAK_FIELDS)
    for name in names:
        setattr(run_progress, name, int(updates[name]))
    run_progress.budget_used = {str(k): float(v) for k, v in updates["budget_used"].items()}
    run_progress.failed_skill_counts = {
        str(k): int(v) for k, v in updates["failed_skill_counts"].items()
    }


def _validate_budget_types(cls: Any, value: Any) -> Any:
    used = value.get("budget_used", {}) if isinstance(value, dict) else None
    _call(
        "checkpoint.validate_budget_usage",
        {
            "entries": [
                [str(k), isinstance(v, bool) or not isinstance(v, (int, float)), type(v) is not int]
                for k, v in used.items()
            ]
            if isinstance(used, dict)
            else None,
            "counters": sorted(_USAGE_COUNTERS),
        },
    )
    return value  # noqa: E702, E704


def _validate_recovery_data(self: Any) -> Any:
    _call(
        "checkpoint.validate_recovery_data",
        {
            "finite": [[math.isfinite(v), v < 0] for v in self.budget_used.values()],
            "action_ids": [
                None
                if (item := action.get("tool_call_id")) is None
                else item
                if isinstance(item, str)
                else False
                for action in self.pending_actions
            ],
        },
    )
    return self  # noqa: E702, E704


RunCheckpoint = create_model(
    "RunCheckpoint",
    __base__=BaseModel,
    __module__=__name__,
    schema_version=(
        Literal["harness/checkpoint/v2", "harness/checkpoint/v3"],
        "harness/checkpoint/v2",
    ),  # type: ignore[arg-type]
    run_id=(str, ...),
    world_revision=(int, Field(ge=0)),
    event_offset=(int, Field(ge=0)),
    feedback_offset=(int, Field(ge=0)),
    gateway_event_offset=(int, Field(default=0, ge=0)),
    budget_used=(dict[str, int | float], Field(default_factory=dict)),
    pending_actions=(list[dict[str, Any]], Field(default_factory=list)),
    agent_session_id=(
        str | None,
        Field(default=None, min_length=1, max_length=256),
    ),  # type: ignore[arg-type]
    session_checkpoint_id=(str | None, None),  # type: ignore[arg-type]
    processed_event_ids=(dict[str, str], Field(default_factory=dict)),
    progress_event_count=(int | None, Field(default=None, ge=0)),  # type: ignore[arg-type]
    __validators__={
        "validate_budget_usage_types": model_validator(mode="before")(  # type: ignore[dict-item]
            classmethod(_validate_budget_types)  # type: ignore[arg-type]
        ),
        "validate_recovery_data": model_validator(mode="after")(  # type: ignore[dict-item]
            _validate_recovery_data
        ),
    },
)
ActionReconciliation = create_model(
    "ActionReconciliation",
    __base__=BaseModel,
    __module__=__name__,
    run_id=(str, ...),
    reconciled_at=(datetime, Field(default_factory=lambda: datetime.now(UTC))),
    outcomes=(dict[str, Literal["succeeded", "failed", "unknown"]], ...),
)


def _atomic_write(path: Path, payload: bytes) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    descriptor, temporary = tempfile.mkstemp(
        dir=path.parent, prefix=f".{path.name}.", suffix=".tmp"
    )  # noqa: E702
    try:
        with os.fdopen(descriptor, "wb") as stream:
            stream.write(payload)
            stream.flush()
            os.fsync(stream.fileno())  # noqa: E701, E702
        os.replace(temporary, path)
        fsync_directory(path.parent)  # noqa: E702
    finally:
        os.path.exists(temporary) and os.unlink(temporary)  # type: ignore[func-returns-value]  # noqa: E701


class FileCheckpointStore:
    def __init__(self, path: str | Path) -> None:
        self.path = Path(path)

    def save(self, checkpoint: Any) -> None:
        self.path.parent.mkdir(parents=True, exist_ok=True)
        payload = _call("checkpoint.encode", {"record": checkpoint.model_dump(mode="json")}).encode(
            "utf-8"
        )
        _atomic_write(self.path, payload)  # noqa: E702

    def load(self) -> Any | None:
        try:
            path_stat = self.path.stat(follow_symlinks=False)  # noqa: E701
        except FileNotFoundError:
            return None  # noqa: E701
        if not stat.S_ISREG(path_stat.st_mode):
            raise ValueError("checkpoint path must be a regular file")  # noqa: E701
        data = json.loads(read_regular_text(self.path, max_bytes=MAX_CHECKPOINT_BYTES))
        return RunCheckpoint.model_validate(_call("checkpoint.migrate", {"data": data}))  # noqa: E702


def _write_reconciliation_report(path: Path, reconciliation: Any) -> None:
    _atomic_write(path, (reconciliation.model_dump_json(indent=2) + "\n").encode("utf-8"))


def _load_progress(path: Path) -> ProgressLedger:
    return ProgressLedger.model_validate_json(read_regular_text(path, max_bytes=8 * 1024 * 1024))


async def save_session_checkpoint(
    *,
    run_dir: Path,
    session: Any,
    world_revision: int,
    progress: Any,
    budget_used: dict[str, float] | None = None,
    processed_event_ids: dict[str, str] | None = None,
) -> Any | None:
    if not callable(get_checkpoint := getattr(session, "checkpoint", None)):
        return None  # noqa: E701
    cursor = await get_checkpoint()
    active, last = getattr(progress, "active_actions", {}), getattr(progress, "last_action", None)
    usage = getattr(session, "usage_metrics", {})
    record_data = _call(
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
            "active_actions": {str(key): dict(value) for key, value in active.items()}
            if isinstance(active, dict)
            else None,
            "last_action": dict(last) if isinstance(last, dict) else None,
            "budget_used": dict(budget_used) if budget_used is not None else None,
            "usage_metrics": usage if isinstance(usage, dict) else None,
            "processed_event_ids": dict(processed_event_ids)
            if processed_event_ids is not None
            else None,
            "progress_event_count": getattr(progress, "event_count", None),
        },
    )
    record = RunCheckpoint.model_validate(record_data)
    FileCheckpointStore(run_dir / "checkpoint.json").save(record)
    return record  # noqa: E702


async def persist_control_state(
    *,
    run_dir: Path,
    session: Any,
    world_revision: int,
    progress: Any,
    budget_used: dict[str, float] | None = None,
    processed_event_ids: dict[str, str] | None = None,
) -> Any | None:
    record = await save_session_checkpoint(
        run_dir=run_dir,
        session=session,
        world_revision=world_revision,
        progress=progress,
        budget_used=budget_used,
        processed_event_ids=processed_event_ids,
    )
    progress.write(run_dir / "progress.json")
    return record  # noqa: E702


def load_recovery_state(
    run_dir: Path, *, current_world_revision: int | None = None, trace: Any | None = None
) -> tuple[Any, Any]:
    with _reconciliation_lock(run_dir):
        if (record := FileCheckpointStore(run_dir / "checkpoint.json").load()) is None:
            raise FileNotFoundError(run_dir / "checkpoint.json")  # noqa: E701
        checkpoint_json = record.model_dump(mode="json")
        _call(
            "checkpoint.recovery_checkpoint",
            {
                "checkpoint": checkpoint_json,
                "run_id_expected": run_dir.name,
                "current_world_revision": current_world_revision,
            },
        )
        ledger = _load_progress(run_dir / "progress.json")
        result = _call(
            "checkpoint.recovery_progress",
            {"checkpoint": checkpoint_json, "progress": ledger.model_dump(mode="json")},
        )  # noqa: E702
        if int(result["skew"]) == 1:
            _logger.warning(
                "recovery progress skew checkpoint=%s progress=%s",
                record.progress_event_count,
                ledger.event_count,
            )
            trace is not None and trace.emit(
                "run.recovery.skew",
                actor="harness",
                data={
                    "skew": 1,
                    "checkpoint_event_count": record.progress_event_count,
                    "progress_event_count": ledger.event_count,
                },
            )  # noqa: E701, E702
        return record, ledger


def reconcile_pending_actions(
    run_dir: str | Path, *, outcomes: dict[str, Literal["succeeded", "failed", "unknown"]]
) -> Any:
    with _run_action_owner(path := Path(run_dir)), _reconciliation_lock(path):  # noqa: E702
        if not outcomes:
            raise ValueError("at least one pending action outcome is required")  # noqa: E701
        try:
            terminal = (path / "result.json").lstat() is not None  # noqa: E701
        except FileNotFoundError:
            terminal = False  # noqa: E701
        if terminal:
            raise ValueError("terminal runs cannot be reconciled")  # noqa: E701
        store = FileCheckpointStore(path / "checkpoint.json")
        checkpoint = store.load()  # noqa: E702
        if checkpoint is None:
            raise FileNotFoundError(path / "checkpoint.json")  # noqa: E701
        if checkpoint.run_id != path.name:
            raise ValueError("checkpoint run ID mismatch")  # noqa: E701
        progress_path = path / "progress.json"
        progress = _load_progress(progress_path)
        report_path = path / "action.reconciliation.json"
        report_exists = report_path.is_file()
        prior = (
            ActionReconciliation.model_validate_json(
                read_regular_text(report_path, max_bytes=1024 * 1024)
            )
            if report_exists
            else None
        )  # noqa: E702
        result = _call(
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
        if mode == "recorded":
            _write_reconciliation_report(report_path, reconciliation)
        if mode in ("prior", "recorded"):
            return reconciliation
        updates = result["updates"]
        progress.active_actions = dict(updates["active_actions"])
        progress.reconciled_actions = dict(updates["reconciled_actions"])
        progress.last_action = (
            updates["last_action"] if "last_action" in updates else progress.last_action
        )
        for name in ("execution_succeeded", "no_progress_count", "failure_count"):
            setattr(progress, name, int(updates[name]))
        progress.write(progress_path)
        unresolved = list(result["unresolved"] or [])
        store.save(checkpoint.model_copy(update={"pending_actions": unresolved}))
        _write_reconciliation_report(report_path, reconciliation)
        return reconciliation


@contextmanager
def run_action_owner(run_dir: str | Path):
    with _run_action_owner(Path(run_dir)):
        yield  # noqa: E701


@contextmanager
def _directory_lock(
    run_dir: Path, filename: str, *, blocking: bool, unsupported: str, invalid: str
):
    if not hasattr(os, "O_NOFOLLOW") or not hasattr(os, "O_DIRECTORY"):
        raise OSError(unsupported)  # noqa: E701
    directory_fd = os.open(run_dir, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        lock_fd = os.open(
            filename,
            os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | getattr(os, "O_CLOEXEC", 0),
            0o600,
            dir_fd=directory_fd,
        )  # noqa: E701
    finally:
        os.close(directory_fd)  # noqa: E701
    try:
        if not stat.S_ISREG(os.fstat(lock_fd).st_mode):
            raise OSError(invalid)  # noqa: E701
        import fcntl

        try:
            if blocking:
                while True:
                    try:
                        fcntl.flock(lock_fd, fcntl.LOCK_EX)
                        break  # noqa: E701, E702
                    except InterruptedError:
                        continue  # noqa: E701
            else:
                try:
                    fcntl.flock(lock_fd, fcntl.LOCK_EX | fcntl.LOCK_NB)  # noqa: E701
                except BlockingIOError as exc:
                    raise RuntimeError("run has an active action owner") from exc  # noqa: E701
            yield
        finally:
            fcntl.flock(lock_fd, fcntl.LOCK_UN)  # noqa: E701
    finally:
        os.close(lock_fd)  # noqa: E701


def _lock_owner(filename: str, blocking: bool, unsupported: str, invalid: str):
    @contextmanager
    def owner(run_dir: Path):
        with _directory_lock(
            run_dir, filename, blocking=blocking, unsupported=unsupported, invalid=invalid
        ):
            yield  # noqa: E701

    return owner


_run_action_owner = _lock_owner(
    ".run-action-owner.lock",
    False,
    "platform does not support safe action ownership locking",
    "run action owner lock must be a regular file",
)
_reconciliation_lock = _lock_owner(
    ".action-reconciliation.lock",
    True,
    "platform does not support safe action reconciliation locking",
    "action reconciliation lock must be a regular file",
)  # noqa: E702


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
    result = _call(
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
    trace.emit("objective.verdict", actor="harness", data=verdict.model_dump(mode="json"))
    return authorized  # noqa: E702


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
        context_builder.render(snapshot, focus=focus), encoding="utf-8"
    )  # noqa: E702


def world_result(
    *,
    world: WorldRepository,
    solver_loop: SolverLoop,
    agent_id: str,
    agent_ids: Iterable[str] | None = None,
    extra_solver_loops: Iterable[SolverLoop] = (),
) -> dict:
    return _call(
        "projections.world_result",
        {
            "revision": world.revision,
            "events": [{"actor": getattr(event, "actor")} for event in world.events()],
            "agent_ids": list(agent_ids) if agent_ids is not None else [agent_id],
            "loops": [asdict(loop.stats) for loop in (solver_loop, *extra_solver_loops)],
        },
    )


def network_result(agent: AgentSpec) -> dict:
    return _call("projections.network_result", {"profile": agent.network_profile})


def run_summary(
    *,
    world: WorldRepository,
    progress: ProgressLedger,
    run_dir: Path,
    outcome: dict,
    agent_report_path: Path | None = None,
) -> dict:
    progress_fields = progress.model_dump(mode="json")
    progress_fields["wall_time_expired"] = progress.wall_time_expired
    return _call(
        "projections.run_summary",
        {
            "world": world.snapshot.model_dump(mode="json"),
            "progress": progress_fields,
            "run_dir": str(run_dir),
            "outcome": outcome,
            "agent_report_path": None if agent_report_path is None else str(agent_report_path),
        },
    )  # noqa: E702


SolverRuntime = make_dataclass(
    "SolverRuntime",
    [
        ("world", WorldRepository),
        ("context_builder", WorldContextBuilder),
        ("progress", ProgressLedger),
        ("verifier_registry", VerifierRegistry),
        ("loop", SolverLoop),
    ],
    frozen=True,
    namespace={"__module__": __name__},
)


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
) -> Any:
    world = world_repository_factory(run_dir / "world.events.jsonl")
    if not resume_existing and seed_world:
        world.upsert("goal", goal)  # noqa: E701
    target_list = list(targets)
    if seed_world:
        actions = _call(
            "bootstrap.plan_targets",
            {
                "targets": [target.model_dump(mode="json") for target in target_list],
                "actor": actor,
                "target_actor": target_actor,
            },
        )
        [
            world.upsert(
                action["kind"],
                target_list[int(action["index"])]
                if action["kind"] == "entity"
                else Capability.model_validate(action["capability"]),
                actor=action["actor"],
            )
            for action in actions
        ]  # noqa: E701, E702
    context_builder = WorldContextBuilder(token_budget=context_token_budget)
    snapshot = world.snapshot
    focus = context_builder.build_focus(snapshot, reference=context_query)
    (run_dir / "world.context.txt").write_text(
        context_builder.render(snapshot, query=context_query, focus=focus), encoding="utf-8"
    )
    progress = (
        _load_progress(run_dir / "progress.json")
        if resume_existing
        else ProgressLedger(
            active_goal=goal.id,
            budget_limits=budget_limits or {},
            wall_time_grace_seconds=FINALIZE_GRACE_SECONDS,
        )
    )
    verifier_registry = verifier_registry or VerifierRegistry()  # noqa: E702
    if context_window_tokens is not None and context_window_tokens > 0:
        progress.context_window_tokens = context_window_tokens  # noqa: E701, E702
    progress.max_consecutive_refusals = max(0, max_consecutive_refusals)
    progress.write(run_dir / "progress.json")

    def sync_workspace():
        return (
            sync_agent_workspace(run_dir=run_dir, workspace=agent_workspace)
            if agent_workspace is not None
            else None
        )

    workspace = agent_workspace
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
        world_inbox_path=workspace / "world.inbox.jsonl" if workspace is not None else None,
        summary_path=workspace / "agent.summary.md" if workspace is not None else None,
        notes_dir=workspace / "notes" if workspace is not None else None,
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
    )  # noqa: E702, E731


def _install_compat_submodules() -> None:
    for name in (
        "bootstrap",
        "checkpoint",
        "evidence",
        "executors",
        "lifecycle",
        "projections",
        "results",
    ):
        module = sys.modules[__name__]
        sys.modules[f"harness.runtime.{name}"] = module
        setattr(module, name, module)  # noqa: E701, E702


_install_compat_submodules()
