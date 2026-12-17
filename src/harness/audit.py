"""Read-only consistency audit for completed Harness run artifacts.

The audit decisions and secure file reads live in the TypeScript audit and
integrity engines. Python keeps the public report schema, the bounded prefetch
seam used by durability race tests, and the fail-closed boundary around the
engine response.
"""

from __future__ import annotations
import base64
import hashlib
import os
from pathlib import Path
from typing import Any, Literal
from pydantic import BaseModel, Field
from .secureio import open_regular_file
from .ts_runtime import RpcClient, node_executable  # noqa: E702

SCHEMA_VERSION = "harness/audit/v1"
MAX_INPUT_BYTES = 64 * 1024 * 1024
MAX_TRACE_EVENTS = 100_000  # noqa: E702
MAX_JSONL_LINE_BYTES = 256 * 1024
MAX_EVIDENCE_BYTES = 1024 * 1024  # noqa: E702
_REQUIRED = ("result.json", "trace.jsonl")
_OPTIONAL = ("progress.json", "world.events.jsonl", "world.snapshot.json")  # noqa: E702
_ENGINE = Path(__file__).resolve().with_name("audit") / "engine.mjs"
_AUDIT_TIMEOUT_SECONDS = 30.0
_client = RpcClient(_ENGINE, label="audit", engine_args=("--rpc",))


def _call(op: str, /, **args: Any) -> Any:
    return _client.call(op, args, timeout=_AUDIT_TIMEOUT_SECONDS)


class AuditIssue(BaseModel):
    code: str
    severity: Literal["error", "warning"]
    file: str
    line: int | None = None
    field: str | None = None
    event_id: str | None = None  # noqa: E701, E702


class AuditReport(BaseModel):
    schema_version: str = SCHEMA_VERSION
    run_id: str | None = None
    status: Literal["consistent", "contradictory", "incomplete"]
    inputs: dict[str, dict[str, Any]] = Field(default_factory=dict)
    counts: dict[str, int] = Field(default_factory=dict)
    issues: list[AuditIssue] = Field(default_factory=list)
    statement: str = "Consistency only; source labels do not prove authenticity."  # noqa: E701, E702


class _AuditInputError(Exception):
    def __init__(self, code: str, file: str) -> None:
        self.code, self.file = code, file


def _add(
    issues: list[AuditIssue],
    code: str,
    severity: Literal["error", "warning"],
    file: str,
    *,
    line: int | None = None,
    field: str | None = None,
    event_id: str | None = None,
) -> None:
    issues.append(
        AuditIssue(
            code=code,
            severity=severity,
            file=file,
            line=line,
            field=field,
            event_id=event_id if isinstance(event_id, str) else None,
        )
    )


def _read(path: Path, name: str, remaining: int) -> tuple[bytes, dict[str, Any]]:
    try:
        handle = open_regular_file(path, "rb")  # noqa: E701
    except FileNotFoundError as exc:
        raise _AuditInputError("missing_required_file", name) from exc  # noqa: E701
    except OSError as exc:
        raise _AuditInputError("unsafe_or_invalid_input", name) from exc  # noqa: E701
    with handle:
        before = os.fstat(handle.fileno())
        if before.st_size > remaining:
            raise _AuditInputError("input_size_limit_exceeded", name)  # noqa: E701
        try:
            data = handle.read(remaining + 1)
            after = os.fstat(handle.fileno())  # noqa: E701, E702
        except OSError as exc:
            raise _AuditInputError("input_read_error", name) from exc  # noqa: E701
    if len(data) > remaining:
        raise _AuditInputError("input_size_limit_exceeded", name)  # noqa: E701
    changed = (before.st_size, before.st_mtime_ns, before.st_ctime_ns, before.st_ino) != (
        after.st_size,
        after.st_mtime_ns,
        after.st_ctime_ns,
        after.st_ino,
    ) or len(data) != after.st_size
    return data, {
        "size_bytes": len(data),
        "sha256": hashlib.sha256(data).hexdigest(),
        "changed_during_read": changed,
    }


_DEFAULT_READ = _read


def _parse_report(raw: Any, *, core: bool) -> AuditReport:
    report = AuditReport.model_validate(raw, strict=True)
    if not set(AuditReport.model_fields).issubset(report.model_fields_set):
        raise ValueError("missing report fields")  # noqa: E701
    if report.status == "consistent":
        if core:
            valid = (
                not report.issues
                and bool(report.run_id)
                and {"core.db", "result.json"} <= report.inputs.keys()
                and report.counts.get("events", 0) >= 3
                and report.counts.get("objective_verdicts") == 1
            )
        else:
            valid = (
                not report.issues
                and {"result.json", "trace.jsonl"} <= report.inputs.keys()
                and report.counts.get("events", 0) >= 1
            )
        if not valid:
            raise ValueError("unsupported consistency claim")  # noqa: E701
    if report.schema_version != SCHEMA_VERSION:
        raise ValueError("invalid engine reply")  # noqa: E701
    return report


def _failed(root: Path, file: str, code: str) -> AuditReport:
    report = AuditReport(run_id=root.name or None, status="incomplete")
    _add(report.issues, code, "warning", file)
    return report  # noqa: E702


def _audit_core(root: Path) -> AuditReport:
    node = node_executable()  # noqa: E702
    if not node or not _ENGINE.is_file():
        return _failed(root, "core.db", "audit_engine_unavailable")  # noqa: E701
    try:
        return _parse_report(_call("run_core", run_dir=str(root.absolute())), core=True)
    except Exception:  # noqa: BLE001 - fail closed on any engine or reply failure
        return _failed(root, "core.db", "audit_engine_failed")  # noqa: E701


def _prefetch_entries(root: Path) -> dict[str, Any]:
    entries: list[dict[str, Any]] = []
    total = 0  # noqa: E702
    for name in (*_REQUIRED, *_OPTIONAL):
        path = root / name
        try:
            if name in _OPTIONAL and not path.exists() and not path.is_symlink():
                entries.append({"name": name, "kind": "skipped"})
                continue  # noqa: E701, E702
            try:
                raw, summary = _read(path, name, MAX_INPUT_BYTES - total)  # noqa: E701
            except _AuditInputError as exc:
                entries.append({"name": name, "kind": "error", "code": exc.code, "file": exc.file})
                continue  # noqa: E701, E702
        except OSError:
            entries.append({"name": name, "kind": "os_error"})
            break  # noqa: E701, E702
        total += len(raw)
        entries.append(
            {
                "name": name,
                "kind": "data",
                "raw": base64.b64encode(raw).decode("ascii"),
                "summary": summary,
            }
        )  # noqa: E702
    return {"entries": entries}


def _audit_legacy(root: Path) -> AuditReport:
    node = node_executable()  # noqa: E702
    if not node or not _ENGINE.is_file():
        return _failed(root, ".", "audit_engine_unavailable")  # noqa: E701
    prefetched: dict[str, Any] | None = None
    if _read is not _DEFAULT_READ:
        try:
            root_is_dir = root.is_dir()  # noqa: E701
        except OSError:
            root_is_dir = False  # noqa: E701
        if root_is_dir:
            prefetched = _prefetch_entries(root)  # noqa: E701
    limits = {
        "max_input_bytes": MAX_INPUT_BYTES,
        "max_trace_events": MAX_TRACE_EVENTS,
        "max_jsonl_line_bytes": MAX_JSONL_LINE_BYTES,
        "max_evidence_bytes": MAX_EVIDENCE_BYTES,
    }
    try:
        result = _call(
            "run_legacy",
            run_dir=str(root.absolute()),
            limits=limits,
            run_name=root.name,
            prefetched=None if prefetched is None else prefetched["entries"],
        )
        if not isinstance(result, dict):
            raise ValueError("invalid engine reply")  # noqa: E701
        if result.get("dispatch") == "core":
            return _audit_core(root)
        if result.get("dispatch") not in (None, "core"):
            raise ValueError("invalid engine reply")  # noqa: E701
        return _parse_report(result.get("report"), core=False)
    except Exception:  # noqa: BLE001 - fail closed on any engine or reply failure
        return _failed(root, ".", "audit_engine_failed")  # noqa: E701


def audit_run(run_dir: str | Path) -> AuditReport:
    root = Path(run_dir)
    if any(
        (root / name).exists() or (root / name).is_symlink() for name in ("core.db", "core.db-wal")
    ):
        return _audit_core(root)  # noqa: E701
    return _audit_legacy(root)
