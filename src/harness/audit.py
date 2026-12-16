"""Read-only consistency audit for completed Harness run artifacts."""

from __future__ import annotations
import base64
import hashlib
import json
import os
import shutil
import subprocess  # noqa: E702
from pathlib import Path
from tempfile import TemporaryDirectory  # noqa: E702
from typing import Any, Literal
from pydantic import BaseModel, Field
from .secureio import open_regular_file
from .ts_runtime import node_executable  # noqa: E702

SCHEMA_VERSION = "harness/audit/v1"
MAX_INPUT_BYTES = 64 * 1024 * 1024
MAX_TRACE_EVENTS = 100_000  # noqa: E702
MAX_JSONL_LINE_BYTES = 256 * 1024
MAX_EVIDENCE_BYTES = 1024 * 1024  # noqa: E702
_REQUIRED = ("result.json", "trace.jsonl")
_OPTIONAL = ("progress.json", "world.events.jsonl", "world.snapshot.json")  # noqa: E702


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


def _run_engine(
    node: str,
    script: Path,
    flags: list[str],
    root_argument: str,
    *,
    request: dict[str, Any] | None = None,
) -> subprocess.CompletedProcess[bytes]:
    with TemporaryDirectory() as scratch:
        args = [str(Path(node).absolute()), str(script), *flags]
        if request is not None:
            request_path = Path(scratch) / "request.json"
            request_path.write_text(
                json.dumps(request, ensure_ascii=False, separators=(",", ":")), encoding="utf-8"
            )
            args.extend(["--request", str(request_path)])  # noqa: E702
        args.append(root_argument)
        return subprocess.run(
            args,
            cwd=scratch,
            env={"TMPDIR": scratch},
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            timeout=30,
            check=False,
        )


def _parse_report(stdout: bytes, *, core: bool) -> AuditReport:
    report = AuditReport.model_validate_json(stdout, strict=True)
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


_EXPECTED_EXIT = {"consistent": 0, "contradictory": 1, "incomplete": 2}


def _failed(root: Path, file: str, code: str) -> AuditReport:
    report = AuditReport(run_id=root.name or None, status="incomplete")
    _add(report.issues, code, "warning", file)
    return report  # noqa: E702


def _audit_core(root: Path) -> AuditReport:
    script = Path(__file__).resolve().with_name("integrity") / "engine.mjs"
    node = shutil.which("node")  # noqa: E702
    if not node or not script.is_file():
        return _failed(root, "core.db", "audit_engine_unavailable")  # noqa: E701
    try:
        result = _run_engine(node, script, [], str(root.absolute()))
        report = _parse_report(result.stdout, core=True)  # noqa: E702
        if result.returncode != _EXPECTED_EXIT[report.status]:
            raise ValueError("invalid engine reply")  # noqa: E701
        return report
    except (OSError, subprocess.TimeoutExpired, ValueError):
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
    script = Path(__file__).resolve().with_name("audit") / "engine.mjs"
    node = node_executable()  # noqa: E702
    if not node or not script.is_file():
        return _failed(root, ".", "audit_engine_unavailable")  # noqa: E701
    prefetched: dict[str, Any] | None = None
    if _read is not _DEFAULT_READ:
        try:
            root_is_dir = root.is_dir()  # noqa: E701
        except OSError:
            root_is_dir = False  # noqa: E701
        if root_is_dir:
            prefetched = _prefetch_entries(root)  # noqa: E701
    flags = [
        "--adapter",
        "--max-input-bytes",
        str(MAX_INPUT_BYTES),
        "--max-trace-events",
        str(MAX_TRACE_EVENTS),
        "--max-jsonl-line-bytes",
        str(MAX_JSONL_LINE_BYTES),
        "--max-evidence-bytes",
        str(MAX_EVIDENCE_BYTES),
        "--run-name",
        root.name,
    ]
    try:
        result = _run_engine(node, script, flags, str(root.absolute()), request=prefetched)
        if result.returncode == 3:
            try:
                marker = json.loads(result.stdout)  # noqa: E701
            except (UnicodeDecodeError, ValueError) as exc:
                raise ValueError("invalid engine reply") from exc  # noqa: E701
            if marker != {"dispatch": "core"}:
                raise ValueError("invalid engine reply")  # noqa: E701
            return _audit_core(root)
        report = _parse_report(result.stdout, core=False)
        if result.returncode != _EXPECTED_EXIT[report.status]:
            raise ValueError("invalid engine reply")  # noqa: E701
        return report
    except (OSError, subprocess.TimeoutExpired, ValueError):
        return _failed(root, ".", "audit_engine_failed")  # noqa: E701


def audit_run(run_dir: str | Path) -> AuditReport:
    root = Path(run_dir)
    if any(
        (root / name).exists() or (root / name).is_symlink() for name in ("core.db", "core.db-wal")
    ):
        return _audit_core(root)  # noqa: E701
    return _audit_legacy(root)
