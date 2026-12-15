"""Cross-language checks for the shared TypeScript saved-result contract."""

from __future__ import annotations

import hashlib
import json
import shutil
import subprocess
from pathlib import Path

import pytest

from harness.audit import audit_run

ROOT = Path(__file__).resolve().parents[1]
MANIFEST = ROOT / "src" / "harness" / "typescript-sources.json"
OFFLINE = ROOT / "src" / "harness" / "offline" / "engine.mjs"


def _sha(path: Path) -> str:
    return hashlib.sha256(path.read_bytes()).hexdigest()


def test_typescript_bundles_match_the_source_manifest() -> None:
    assert MANIFEST.is_file(), "run npm run build to generate typescript-sources.json"
    manifest = json.loads(MANIFEST.read_text(encoding="utf-8"))
    assert manifest["version"] == 1
    actual = {
        path.relative_to(ROOT).as_posix(): _sha(path)
        for path in sorted((ROOT / "src" / "harness").rglob("*.mts"))
    }
    assert manifest["sources"] == actual, "TypeScript source changed; run npm run build"
    for reference, digest in manifest["bundles"].items():
        path = ROOT / reference
        assert path.is_file(), f"missing built bundle: {reference}"
        assert _sha(path) == digest, f"stale built bundle: {reference}; run npm run build"


def test_typescript_manifest_files_are_tracked_by_git() -> None:
    if not (ROOT / ".git").exists():
        pytest.skip("git checkout metadata is not present")
    manifest = json.loads(MANIFEST.read_text(encoding="utf-8"))
    expected = sorted({*manifest["sources"], *manifest["bundles"]})
    listed = subprocess.run(
        ["git", "ls-files", "-z"],
        cwd=ROOT,
        capture_output=True,
        text=True,
        timeout=30,
        check=True,
    )
    tracked = set(listed.stdout.split("\0"))
    missing = [path for path in expected if path not in tracked]
    assert not missing, "TypeScript sources/bundles are not tracked by git:\n" + "\n".join(
        missing
    )


def _report(directory: Path) -> subprocess.CompletedProcess[str]:
    node = shutil.which("node")
    if node is None:
        pytest.skip("Node.js is required for the TypeScript offline reader")
    return subprocess.run(
        [node, "--disable-warning=ExperimentalWarning", str(OFFLINE), "report", str(directory)],
        capture_output=True,
        text=True,
        timeout=30,
        check=False,
    )


def _write_legacy_run(directory: Path, result: dict, terminal: dict | None = None) -> None:
    directory.mkdir(parents=True)
    terminal_data = terminal or {
        key: result[key] for key in ("status", "success", "score") if key in result
    }
    (directory / "result.json").write_text(json.dumps(result), encoding="utf-8")
    (directory / "trace.jsonl").write_text(
        json.dumps({"event_id": "end", "type": "run.finished", "data": terminal_data}) + "\n",
        encoding="utf-8",
    )


@pytest.mark.parametrize(
    ("field", "value"),
    [("success", 1), ("score", "1"), ("status", 1), ("metrics", [])],
)
def test_python_audit_and_typescript_report_reject_the_same_fields(
    tmp_path: Path, field: str, value: object
) -> None:
    base = {"run_id": "run_contract", "status": "finished", "success": True, "score": 1.0}
    directory = tmp_path / "run"
    result = {**base, field: value}
    _write_legacy_run(directory, result)

    report = audit_run(directory)
    assert report.status == "contradictory"
    assert [(item.code, item.field, item.severity) for item in report.issues] == [
        ("invalid_result_field", field, "error")
    ]

    offline = _report(directory)
    assert offline.returncode == 2
    assert offline.stdout == ""
    assert "Invalid" in offline.stderr


@pytest.mark.parametrize("success", [True, False])
def test_valid_boolean_results_agree_across_languages(tmp_path: Path, success: bool) -> None:
    directory = tmp_path / "run"
    result = {
        "run_id": "run_contract",
        "status": "finished" if success else "error",
        "success": success,
        "score": 1.0 if success else 0.0,
    }
    _write_legacy_run(directory, result)
    assert audit_run(directory).status == "consistent"
    offline = _report(directory)
    assert offline.returncode == 0, offline.stderr
    summary = json.loads(offline.stdout)
    assert summary["run_id"] == "run_contract"
    assert summary["success"] is success


@pytest.mark.parametrize(
    "result",
    [
        {"run_id": " ", "status": "finished", "success": True, "score": 1.0},
        {
            "run_id": "run_contract",
            "status": "finished",
            "success": True,
            "score": 1.0,
            "metrics": {"tool_calls": 1, "tool_failures": 3},
        },
        {"run_id": "run_contract", "status": "finished", "success": True, "score": 10**400},
    ],
    ids=["blank-run-id", "tool-failures-exceed-calls", "huge-integer-score"],
)
def test_python_audit_and_typescript_report_reject_the_same_contract_samples(
    tmp_path: Path, result: dict
) -> None:
    directory = tmp_path / "run"
    _write_legacy_run(directory, result)

    report = audit_run(directory)
    assert report.status == "contradictory", report.issues

    offline = _report(directory)
    assert offline.returncode == 2
    assert offline.stdout == ""
