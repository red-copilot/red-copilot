"""Read-only consistency audit for completed Harness run artifacts.

The legacy trace-only audit now lives in ``harness/audit/*.mts`` and is
bundled to ``harness/audit/engine.mjs``. This module keeps the historical
Python API, the saved-result models and constants, and the compatibility
adapter that validates engine replies. Runs with a core ledger still delegate
to the integrity engine; everything else is decided by the TypeScript engine.
"""
from __future__ import annotations
import base64
import hashlib
import json
import os
import shutil
import subprocess
from pathlib import Path
from tempfile import TemporaryDirectory
from typing import Any, Literal
from pydantic import BaseModel, Field
from .secureio import open_regular_file
from .ts_runtime import node_executable
SCHEMA_VERSION = "harness/audit/v1"
MAX_INPUT_BYTES = 64 * 1024 * 1024
MAX_TRACE_EVENTS = 100_000
MAX_JSONL_LINE_BYTES = 256 * 1024
MAX_EVIDENCE_BYTES = 1024 * 1024
_REQUIRED = ("result.json", "trace.jsonl")
_OPTIONAL = ("progress.json", "world.events.jsonl", "world.snapshot.json")
class AuditIssue(BaseModel):
    code: str
    severity: Literal["error", "warning"]
    file: str
    line: int | None = None
    field: str | None = None
    event_id: str | None = None
class AuditReport(BaseModel):
    schema_version: str = SCHEMA_VERSION
    run_id: str | None = None
    status: Literal["consistent", "contradictory", "incomplete"]
    inputs: dict[str, dict[str, Any]] = Field(default_factory=dict)
    counts: dict[str, int] = Field(default_factory=dict)
    issues: list[AuditIssue] = Field(default_factory=list)
    statement: str = "Consistency only; source labels do not prove authenticity."
class _AuditInputError(Exception):
    def __init__(self, code: str, file: str) -> None:
        self.code = code
        self.file = file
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
            code=code, severity=severity, file=file, line=line, field=field,
            event_id=event_id if isinstance(event_id, str) else None,
        )
    )
def _read(path: Path, name: str, remaining: int) -> tuple[bytes, dict[str, Any]]:
    """Compatibility read seam kept for callers that monkeypatch it."""
    try:
        handle = open_regular_file(path, "rb")
    except FileNotFoundError as exc:
        raise _AuditInputError("missing_required_file", name) from exc
    except OSError as exc:
        raise _AuditInputError("unsafe_or_invalid_input", name) from exc
    with handle:
        before = os.fstat(handle.fileno())
        if before.st_size > remaining:
            raise _AuditInputError("input_size_limit_exceeded", name)
        try:
            data = handle.read(remaining + 1)
            after = os.fstat(handle.fileno())
        except OSError as exc:
            raise _AuditInputError("input_read_error", name) from exc
    if len(data) > remaining:
        raise _AuditInputError("input_size_limit_exceeded", name)
    changed = (before.st_size, before.st_mtime_ns, before.st_ctime_ns, before.st_ino) != (
        after.st_size, after.st_mtime_ns, after.st_ctime_ns, after.st_ino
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
            args.extend(["--request", str(request_path)])
        args.append(root_argument)
        return subprocess.run(
            args, cwd=scratch, env={"TMPDIR": scratch}, stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=30, check=False,
        )
def _parse_report(stdout: bytes, *, core: bool) -> AuditReport:
    report = AuditReport.model_validate_json(stdout, strict=True)
    if not set(AuditReport.model_fields).issubset(report.model_fields_set):
        raise ValueError("missing report fields")
    if report.status == "consistent":
        if core:
            valid = (
                not report.issues and bool(report.run_id)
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
            raise ValueError("unsupported consistency claim")
    if report.schema_version != SCHEMA_VERSION:
        raise ValueError("invalid engine reply")
    return report
_EXPECTED_EXIT = {"consistent": 0, "contradictory": 1, "incomplete": 2}
def _audit_core(root: Path) -> AuditReport:
    """Compatibility adapter. The TypeScript core owns the complete ledger audit."""
    script = Path(__file__).resolve().with_name("integrity") / "engine.mjs"
    node = shutil.which("node")
    failure = AuditReport(run_id=root.name or None, status="incomplete")
    if not node or not script.is_file():
        _add(failure.issues, "audit_engine_unavailable", "warning", "core.db")
        return failure
    try:
        result = _run_engine(node, script, [], str(root.absolute()))
        report = _parse_report(result.stdout, core=True)
        if result.returncode != _EXPECTED_EXIT[report.status]:
            raise ValueError("invalid engine reply")
        return report
    except (OSError, subprocess.TimeoutExpired, ValueError):
        _add(failure.issues, "audit_engine_failed", "warning", "core.db")
        return failure
def _prefetch_entries(root: Path) -> dict[str, Any]:
    """Read inputs through the module-level _read seam for the TS engine."""
    entries: list[dict[str, Any]] = []
    total = 0
    for name in (*_REQUIRED, *_OPTIONAL):
        path = root / name
        try:
            if name in _OPTIONAL and not path.exists() and not path.is_symlink():
                entries.append({"name": name, "kind": "skipped"})
                continue
            try:
                raw, summary = _read(path, name, MAX_INPUT_BYTES - total)
            except _AuditInputError as exc:
                entries.append(
                    {"name": name, "kind": "error", "code": exc.code, "file": exc.file}
                )
                continue
        except OSError:
            entries.append({"name": name, "kind": "os_error"})
            break
        total += len(raw)
        entries.append(
            {
                "name": name,
                "kind": "data",
                "raw": base64.b64encode(raw).decode("ascii"),
                "summary": summary,
            }
        )
    return {"entries": entries}
def _audit_legacy(root: Path) -> AuditReport:
    """Run the legacy trace-only audit in the TypeScript engine."""
    script = Path(__file__).resolve().with_name("audit") / "engine.mjs"
    node = node_executable()
    failure = AuditReport(run_id=root.name or None, status="incomplete")
    if not node or not script.is_file():
        _add(failure.issues, "audit_engine_unavailable", "warning", ".")
        return failure
    prefetched: dict[str, Any] | None = None
    if _read is not _DEFAULT_READ:
        try:
            root_is_dir = root.is_dir()
        except OSError:
            root_is_dir = False
        if root_is_dir:
            prefetched = _prefetch_entries(root)
    flags = [
        "--adapter", "--max-input-bytes", str(MAX_INPUT_BYTES),
        "--max-trace-events", str(MAX_TRACE_EVENTS),
        "--max-jsonl-line-bytes", str(MAX_JSONL_LINE_BYTES),
        "--max-evidence-bytes", str(MAX_EVIDENCE_BYTES), "--run-name", root.name,
    ]
    try:
        result = _run_engine(
            node, script, flags, str(root.absolute()), request=prefetched
        )
        if result.returncode == 3:
            try:
                marker = json.loads(result.stdout)
            except (UnicodeDecodeError, ValueError) as exc:
                raise ValueError("invalid engine reply") from exc
            if marker != {"dispatch": "core"}:
                raise ValueError("invalid engine reply")
            return _audit_core(root)
        report = _parse_report(result.stdout, core=False)
        if result.returncode != _EXPECTED_EXIT[report.status]:
            raise ValueError("invalid engine reply")
        return report
    except (OSError, subprocess.TimeoutExpired, ValueError):
        _add(failure.issues, "audit_engine_failed", "warning", ".")
        return failure
def audit_run(run_dir: str | Path) -> AuditReport:
    """Audit fixed run artifacts without modifying them or following references."""
    root = Path(run_dir)
    if any(
        (root / name).exists() or (root / name).is_symlink()
        for name in ("core.db", "core.db-wal")
    ):
        return _audit_core(root)
    return _audit_legacy(root)
