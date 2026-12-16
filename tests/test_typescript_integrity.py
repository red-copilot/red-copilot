"""Offline contract tests for the packaged TypeScript ledger reader."""

import json
import subprocess
from pathlib import Path
from types import SimpleNamespace

import pytest

from harness import audit
from harness.core import CoreLoop, Effects, EventLog, VerdictAuthority


def _fixture(root: Path) -> dict:
    log = EventLog(root / "core.db", run_id="r")
    try:
        effects = Effects(log)
        authority = VerdictAuthority("harness.evaluator")
        objective = "demo:objective-complete"
        loop = CoreLoop(log=log, effects=effects, authority=authority, objective=objective)
        loop.open()
        loop.ingest(SimpleNamespace(
            type="model.usage", event_id="usage",
            data={"tokens": 10, "model_calls": 1, "cost_usd": 1e-7},
        ))
        assert loop.lease_id
        first = effects.admit(loop.lease_id, effect="sample", requested={"tokens": 3})
        assert first.action_id
        effects.settle(first.action_id, actual={"tokens": 2})
        second = effects.admit(loop.lease_id, effect="sample2", requested={"tokens": 5})
        assert second.action_id
        effects.mark_unknown(second.action_id, "fixture")
        effects.reconcile(second.action_id, outcome="not_applied")
        loop.record_verdict(authority.decide(objective, [], {}))
        loop.terminate("session_ended")
        result = {
            "run_id": "r", "case_id": "demo", "verdict": "inconclusive",
            "success": False, "score": 0.0, "status": "ended", "reason": "session_ended",
            "terminal_reason": "session_ended", "submissions_attempted": 0,
            "submissions_accepted": 0, "metrics": effects.charged.as_dict(),
        }
        (root / "result.json").write_text(json.dumps(result))
        return result
    finally:
        log.close()


def test_python_ledger_and_node_reader_agree(tmp_path: Path):
    result = _fixture(tmp_path)
    assert result["metrics"]["tokens"] == 12
    report = audit.audit_run(tmp_path)
    assert report.status == "consistent", report.issues
    assert report.counts["objective_verdicts"] == 1
    result["metrics"]["tokens"] = 17
    (tmp_path / "result.json").write_text(json.dumps(result))
    report = audit.audit_run(tmp_path)
    assert report.status == "contradictory"
    assert [item.field for item in report.issues] == ["metrics"]


@pytest.mark.parametrize("score", ["1e999", "0", "false"])
def test_invalid_score_cannot_match(tmp_path: Path, score: str):
    _fixture(tmp_path)
    path = tmp_path / "result.json"
    path.write_text(path.read_text().replace('"score": 0.0', '"score": ' + score))
    report = audit.audit_run(tmp_path)
    assert report.status == "contradictory"
    assert [item.field for item in report.issues] == ["score"]


@pytest.mark.parametrize("name", ["core.db", "core.db-wal", "result.json"])
def test_engine_rejects_symlinks(tmp_path: Path, name: str):
    _fixture(tmp_path)
    path = tmp_path / name
    path.unlink(missing_ok=True)
    path.symlink_to(tmp_path / "unreadable")
    report = audit.audit_run(tmp_path)
    assert report.status == "incomplete"
    assert report.issues[0].code == "unsafe_or_invalid_input"
    assert report.issues[0].file == name


def test_oversized_snapshot_is_incomplete(tmp_path: Path):
    (tmp_path / "result.json").write_text('{"run_id":"r"}')
    with (tmp_path / "core.db").open("wb") as stream:
        stream.truncate(audit.MAX_INPUT_BYTES)
    report = audit.audit_run(tmp_path)
    assert report.status == "incomplete"
    assert report.issues[0].code == "input_size_limit_exceeded"


def test_invalid_sqlite_is_contradictory(tmp_path: Path):
    (tmp_path / "result.json").write_text('{"run_id":"r"}')
    (tmp_path / "core.db").write_bytes(b"corrupt database")
    report = audit.audit_run(tmp_path)
    assert report.status == "contradictory"
    assert report.issues[0].code == "invalid_core_ledger"


def test_no_fallback_if_engine_missing(tmp_path: Path, monkeypatch):
    (tmp_path / "core.db").touch()
    monkeypatch.setattr(audit, "node_executable", lambda: None)
    report = audit.audit_run(tmp_path)
    assert report.status == "incomplete"
    assert report.issues[0].code == "audit_engine_unavailable"


@pytest.mark.parametrize("mode", ["timeout", "garbage", "wrong_status", "wrong_schema", "empty"])
def test_adapter_rejects_bad_reply(tmp_path: Path, mode: str, monkeypatch):
    (tmp_path / "core.db").touch()
    monkeypatch.setenv("NODE_OPTIONS", "--invalid-argument")
    monkeypatch.setattr(audit, "node_executable", lambda: "/usr/bin/node")

    def fake(args, **kwargs):
        assert kwargs["env"] == {"TMPDIR": kwargs["cwd"]}
        assert kwargs["stdin"] == subprocess.DEVNULL
        if mode == "timeout":
            raise subprocess.TimeoutExpired(args, 30)
        payload = audit.AuditReport(run_id="r", status="consistent")
        if mode != "empty":
            payload.inputs = {"result.json": {}, "core.db": {}}
            payload.counts = {"events": 5, "objective_verdicts": 1}
        if mode == "wrong_schema":
            payload.schema_version = "unknown"
        return subprocess.CompletedProcess(
            args, int(mode == "wrong_status"),
            stdout=b"invalid" if mode == "garbage" else payload.model_dump_json().encode(),
        )

    monkeypatch.setattr(audit.subprocess, "run", fake)
    report = audit.audit_run(tmp_path)
    assert report.status == "incomplete"
    assert report.issues[0].code == "audit_engine_failed"


def test_contract_rejects_numeric_success_for_core_ledger(tmp_path: Path):
    result = _fixture(tmp_path)
    result["success"] = 1
    (tmp_path / "result.json").write_text(json.dumps(result))
    report = audit.audit_run(tmp_path)
    assert report.status == "contradictory"
    assert [(item.code, item.field) for item in report.issues] == [
        ("invalid_result_field", "success")
    ]
