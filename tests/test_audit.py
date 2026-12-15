from __future__ import annotations

import json
from pathlib import Path

from typer.testing import CliRunner

import harness.audit as audit_module
from harness.audit import audit_run
from harness.cli import app
from harness.progress import ProgressLedger
from harness.runtime.evidence import persist_objective_verdict
from harness.trace import TraceRecorder
from harness.verification import VerifierRegistry


def _event(kind: str, data: dict, event_id: str, **extra: object) -> dict:
    return {"event_id": event_id, "type": kind, "data": data, **extra}


def _write_run(
    directory: Path,
    *,
    result: dict | None = None,
    events: list[dict] | None = None,
    progress: dict | None = None,
    snapshot: dict | None = None,
) -> None:
    directory.mkdir(parents=True, exist_ok=True)
    result = result or {"run_id": "run_audit", "status": "finished", "success": True, "score": 1.0}
    events = events or [
        _event("run.finished", {"status": "finished", "success": True, "score": 1.0}, "end")
    ]
    (directory / "result.json").write_text(json.dumps(result), encoding="utf-8")
    (directory / "trace.jsonl").write_text(
        "".join(json.dumps(item) + "\n" for item in events), encoding="utf-8"
    )
    if progress is not None:
        (directory / "progress.json").write_text(json.dumps(progress), encoding="utf-8")
    if snapshot is not None:
        (directory / "world.snapshot.json").write_text(json.dumps(snapshot), encoding="utf-8")


def test_audit_classifies_claims_and_untraceable_verdicts(tmp_path: Path) -> None:
    _write_run(
        tmp_path,
        events=[
            _event("progress.updated", {"confirmed_fact": "claimed fact"}, "claim"),
            _event("tool.result", {"is_error": False}, "tool"),
            _event("action.verified", {"status": "pending"}, "pending"),
            _event("action.verified", {"status": "verified"}, "verified"),
            _event("tool.call", {}, "call", action_id="action-1"),
            _event("run.finished", {"status": "finished", "success": True, "score": 1.0}, "end"),
        ],
    )
    report = audit_run(tmp_path)
    assert report.status == "contradictory"
    # Only the progress fact is a claim; the successful tool.result is
    # execution evidence and is not counted.
    assert report.counts["claims"] == 1
    assert report.counts["pending"] == report.counts["verified"] == 1
    assert report.counts["untraceable_verdicts"] == 2
    assert {i.code for i in report.issues} >= {
        "claim_without_linked_evidence",
        "verdict_untraceable",
        "verdict_evidence_missing",
    }


def test_audit_detects_terminal_and_world_conflicts(tmp_path: Path) -> None:
    _write_run(
        tmp_path,
        result={"run_id": "run_audit", "status": "error", "success": False, "score": 0},
        events=[_event("run.finished", {"status": "finished", "success": True, "score": 1}, "end")],
        progress={"objective_completed": False},
        snapshot={"goals": {"goal": {"status": "completed", "parent_id": None}}},
    )
    report = audit_run(tmp_path)
    assert report.status == "contradictory"
    assert {i.code for i in report.issues} >= {
        "terminal_result_mismatch",
        "world_goal_result_mismatch",
    }


def test_accepted_submission_does_not_mean_objective_complete(tmp_path: Path) -> None:
    _write_run(
        tmp_path,
        result={
            "run_id": "run_audit",
            "status": "finished",
            "success": False,
            "score": 0,
            "submissions": [{"accepted": True, "completed": False}],
        },
        events=[
            _event("run.finished", {"status": "finished", "success": False, "score": 0}, "end")
        ],
        progress={"objective_completed": False},
    )
    assert audit_run(tmp_path).status == "consistent"


def _write_verified_v2_run(directory: Path) -> Path:
    directory.mkdir(parents=True, exist_ok=True)
    run_id = "run_verified"
    trace = TraceRecorder(directory / "trace.jsonl", run_id, "task-1")
    registry = VerifierRegistry()
    authority = registry.register("task_verifier")
    progress = ProgressLedger()
    persist_objective_verdict(
        run_dir=directory,
        run_id=run_id,
        world_revision=3,
        producer_authority=authority,
        registry=registry,
        progress=progress,
        trace=trace,
        success=True,
        score=100.0,
        milestones={"proof": True},
    )
    progress.write(directory / "progress.json")
    result = {
        "schema_version": "harness/result/v2",
        "run_id": run_id,
        "status": "objective_completed",
        "success": True,
        "score": 100.0,
        "progress": progress.model_dump(mode="json"),
    }
    trace.emit(
        "run.finished",
        data={"status": result["status"], "success": True, "score": 100.0},
    )
    (directory / "result.json").write_text(json.dumps(result), encoding="utf-8")
    return directory / progress.objective_verdict["evidence"][0]["artifact_ref"]


def test_audit_requires_durable_objective_verdict_for_v2_success(tmp_path: Path) -> None:
    _write_run(
        tmp_path,
        result={
            "schema_version": "harness/result/v2",
            "run_id": "run_audit",
            "status": "objective_completed",
            "success": True,
            "score": 100.0,
        },
        events=[
            _event(
                "run.finished",
                {"status": "objective_completed", "success": True, "score": 100.0},
                "end",
            )
        ],
    )

    report = audit_run(tmp_path)

    assert report.status == "contradictory"
    assert "objective_verdict_missing_or_untraceable" in {i.code for i in report.issues}


def test_audit_verifies_objective_artifact_hash_and_provenance(tmp_path: Path) -> None:
    artifact = _write_verified_v2_run(tmp_path)

    assert audit_run(tmp_path).status == "consistent"

    artifact.write_text('{"status":"verified"}\n', encoding="utf-8")
    report = audit_run(tmp_path)
    assert report.status == "contradictory"
    assert {
        "objective_evidence_hash_mismatch",
        "objective_verdict_missing_or_untraceable",
    } <= {i.code for i in report.issues}


def test_audit_rejects_symlinked_objective_evidence(tmp_path: Path) -> None:
    artifact = _write_verified_v2_run(tmp_path)
    content = artifact.read_bytes()
    outside = tmp_path / "outside-evidence.json"
    outside.write_bytes(content)
    artifact.unlink()
    artifact.symlink_to(outside)

    report = audit_run(tmp_path)

    assert report.status == "contradictory"
    assert "objective_evidence_missing_or_unsafe" in {i.code for i in report.issues}
    assert outside.read_bytes() == content


def test_audit_rejects_oversized_objective_evidence(tmp_path: Path, monkeypatch) -> None:
    artifact = _write_verified_v2_run(tmp_path)
    monkeypatch.setattr(audit_module, "MAX_EVIDENCE_BYTES", len(artifact.read_bytes()) - 1)

    report = audit_run(tmp_path)

    assert report.status == "contradictory"
    assert "objective_evidence_missing_or_unsafe" in {i.code for i in report.issues}


def test_newer_revision_objective_verdict_supersedes_earlier_success(tmp_path: Path) -> None:
    _write_verified_v2_run(tmp_path)
    trace = TraceRecorder(tmp_path / "trace.jsonl", "run_verified", "task-1")
    registry = VerifierRegistry()
    authority = registry.register("task_verifier")
    persist_objective_verdict(
        run_dir=tmp_path,
        run_id="run_verified",
        world_revision=4,
        producer_authority=authority,
        registry=registry,
        progress=ProgressLedger(),
        trace=trace,
        success=False,
        score=0,
        milestones={},
    )
    events = [json.loads(line) for line in (tmp_path / "trace.jsonl").read_text().splitlines()]
    verdict_event = events.pop()
    terminal_index = next(
        index for index, event in enumerate(events) if event["type"] == "run.finished"
    )
    events.insert(terminal_index, verdict_event)
    (tmp_path / "trace.jsonl").write_text(
        "".join(json.dumps(event) + "\n" for event in events), encoding="utf-8"
    )

    report = audit_run(tmp_path)

    assert report.status == "contradictory"
    codes = {issue.code for issue in report.issues}
    assert "objective_verdict_conflict" not in codes
    assert "objective_verdict_superseded" in codes
    assert "objective_verdict_missing_or_untraceable" in codes


def test_objective_verdict_audit_replay_is_deterministic(tmp_path: Path) -> None:
    _write_verified_v2_run(tmp_path)

    first = audit_run(tmp_path).model_dump(mode="json")
    replayed = audit_run(tmp_path).model_dump(mode="json")

    assert replayed == first


def test_audit_deduplicates_events_and_reports_id_conflicts(tmp_path: Path) -> None:
    event = _event("run.finished", {"status": "finished", "success": True, "score": 1.0}, "end")
    _write_run(tmp_path, events=[event, event, {**event, "data": {"success": False}}])
    report = audit_run(tmp_path)
    assert report.status == "contradictory"
    assert report.counts["events"] == 2
    assert {i.code for i in report.issues} >= {"duplicate_event", "event_id_conflict"}


def test_audit_reports_missing_and_truncated_inputs(tmp_path: Path) -> None:
    assert audit_run(tmp_path).status == "incomplete"
    _write_run(tmp_path)
    with (tmp_path / "trace.jsonl").open("a", encoding="utf-8") as stream:
        stream.write('{"event_id":')
    report = audit_run(tmp_path)
    assert report.status == "incomplete"
    assert "truncated_event" in {i.code for i in report.issues}


def test_audit_classifies_interrupted_run_without_terminal_as_incomplete(tmp_path: Path) -> None:
    _write_run(
        tmp_path,
        result={
            "run_id": "run_audit",
            "status": "error",
            "success": False,
            "score": 0,
        },
        events=[
            _event("run.started", {}, "start"),
            _event("run.interrupted", {"checkpoint_preserved": True}, "interrupt"),
        ],
    )

    report = audit_run(tmp_path)

    assert report.status == "incomplete"
    assert "terminal_event_missing" in {issue.code for issue in report.issues}


def test_audit_enforces_size_and_event_limits(tmp_path: Path, monkeypatch) -> None:
    _write_run(
        tmp_path,
        events=[
            _event("run.started", {}, "start"),
            _event("run.finished", {"status": "finished", "success": True, "score": 1}, "end"),
        ],
    )
    monkeypatch.setattr("harness.audit.MAX_INPUT_BYTES", 8)
    report = audit_run(tmp_path)
    assert report.status == "incomplete"
    assert "input_size_limit_exceeded" in {i.code for i in report.issues}

    monkeypatch.setattr("harness.audit.MAX_INPUT_BYTES", 1024 * 1024)
    monkeypatch.setattr("harness.audit.MAX_TRACE_EVENTS", 1)
    report = audit_run(tmp_path)
    assert report.status == "incomplete"
    assert "event_count_limit_exceeded" in {i.code for i in report.issues}


def test_audit_bounds_jsonl_physical_lines_including_blank_lines(
    tmp_path: Path, monkeypatch
) -> None:
    _write_run(tmp_path)
    (tmp_path / "trace.jsonl").write_text("\n\n\n\n", encoding="utf-8")
    monkeypatch.setattr("harness.audit.MAX_INPUT_BYTES", 1024 * 1024)
    monkeypatch.setattr("harness.audit.MAX_TRACE_EVENTS", 2)

    report = audit_run(tmp_path)

    assert "line_count_limit_exceeded" in {issue.code for issue in report.issues}


def test_audit_rejects_oversized_jsonl_line(tmp_path: Path, monkeypatch) -> None:
    _write_run(tmp_path)
    monkeypatch.setattr("harness.audit.MAX_INPUT_BYTES", 1024 * 1024)
    monkeypatch.setattr("harness.audit.MAX_JSONL_LINE_BYTES", 16)

    report = audit_run(tmp_path)

    assert "event_size_limit_exceeded" in {issue.code for issue in report.issues}


def test_audit_marks_unsupported_versions_and_read_races_incomplete(
    tmp_path: Path, monkeypatch
) -> None:
    _write_run(
        tmp_path,
        result={
            "run_id": "run_audit",
            "schema_version": "future/result/v9",
            "status": "finished",
            "success": True,
            "score": 1.0,
        },
    )
    report = audit_run(tmp_path)
    assert report.status == "incomplete"
    assert "unsupported_result_version" in {i.code for i in report.issues}

    original_read = audit_module._read

    def changed_read(path: Path, name: str, remaining: int):
        raw, summary = original_read(path, name, remaining)
        summary["changed_during_read"] = True
        return raw, summary

    monkeypatch.setattr("harness.audit._read", changed_read)
    report = audit_run(tmp_path)
    assert report.status == "incomplete"
    assert "input_changed_during_read" in {i.code for i in report.issues}


def test_audit_read_only_and_cli_exit_code(tmp_path: Path) -> None:
    _write_run(tmp_path)
    paths = [tmp_path / "result.json", tmp_path / "trace.jsonl"]
    before = [(path.read_bytes(), path.stat().st_mtime_ns) for path in paths]
    cli = CliRunner().invoke(app, ["audit-run", str(tmp_path)])
    assert cli.exit_code == 0
    assert json.loads(cli.stdout)["status"] == "consistent"
    assert [(path.read_bytes(), path.stat().st_mtime_ns) for path in paths] == before
    assert not (tmp_path / "world.db").exists()

    (tmp_path / "trace.jsonl").write_text(
        json.dumps(
            _event("run.finished", {"status": "error", "success": False, "score": 0}, "end")
        ),
        encoding="utf-8",
    )
    contradictory = CliRunner().invoke(app, ["audit-run", str(tmp_path)])
    assert contradictory.exit_code == 1


def test_audit_treats_successful_tool_exits_as_execution_not_claims(
    tmp_path: Path,
) -> None:
    """A successful tool exit is execution evidence, not a claim.

    Counting every is_error=False tool.result as an unlinked claim warned
    on every real run and pinned the audit status at "incomplete", which
    made the 0/1/2 exit-code contract meaningless for anything that ran a
    tool. Only Agent-authored statements (progress facts, completion
    claims) stay claims.
    """
    _write_run(
        tmp_path,
        events=[
            _event("tool.call", {"tool": "bash", "tool_call_id": "c1"}, "call"),
            _event(
                "tool.result",
                {"tool": "bash", "tool_call_id": "c1", "is_error": False},
                "result",
            ),
            _event(
                "run.finished",
                {"status": "finished", "success": True, "score": 1.0},
                "end",
            ),
        ],
    )

    report = audit_run(tmp_path)

    assert report.status == "consistent", (
        f"expected a clean tool-only run to audit consistent; got "
        f"{report.status}: {[i.code for i in report.issues]}"
    )
    assert report.counts["claims"] == 0
    assert not any(
        issue.code == "claim_without_linked_evidence" for issue in report.issues
    )

def test_audit_rejects_non_boolean_result_fields(tmp_path: Path) -> None:
    """The Python legacy audit shares the TypeScript saved-result contract."""
    base = {
        "run_id": "run_audit",
        "status": "finished",
        "success": True,
        "score": 1.0,
    }
    for field, value in (
        ("success", 1),
        ("score", "1"),
        ("status", 1),
        ("metrics", []),
    ):
        directory = tmp_path / field
        result = {**base, field: value}
        _write_run(
            directory,
            result=result,
            events=[
                _event(
                    "run.finished",
                    {key: result[key] for key in ("status", "success", "score")},
                    "end",
                )
            ],
        )
        report = audit_run(directory)
        assert report.status == "contradictory", (field, report.issues)
        issues = [item for item in report.issues if item.code == "invalid_result_field"]
        assert [(item.field, item.severity) for item in issues] == [(field, "error")]


def test_audit_does_not_equate_boolean_and_numeric_success(tmp_path: Path) -> None:
    result = {"run_id": "run_audit", "status": "finished", "success": True, "score": 1.0}
    _write_run(
        tmp_path,
        result=result,
        events=[
            _event("run.finished", {"status": "finished", "success": 1, "score": 1.0}, "end")
        ],
    )
    report = audit_run(tmp_path)
    assert report.status == "contradictory"
    assert any(
        item.code == "terminal_result_mismatch" and item.field == "success"
        for item in report.issues
    )
