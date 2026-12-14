from __future__ import annotations

import pytest
from typer.testing import CliRunner

from harness import cli


@pytest.mark.parametrize(
    "flag",
    [
        "--allow-host-agent",
        "--gateway-mode",
        "--gateway-image",
        "--gateway-runtime",
    ],
)
def test_retired_cli_options_are_rejected(flag: str) -> None:
    result = CliRunner().invoke(
        cli.app,
        [
            "run",
            "benchmarks/examples/hello/task.yaml",
            "--agent",
            "tests/fixtures/pi-rpc/agent.yaml",
            flag,
            "value",
        ],
    )

    assert result.exit_code == 2
    assert "No such option" in result.output or "no such option" in result.output.lower()


@pytest.mark.parametrize("flag", ["--max-unconfirmed-progress", "--hint-threshold"])
def test_retired_tsec_heuristic_options_are_rejected(flag: str) -> None:
    result = CliRunner().invoke(
        cli.app,
        [
            "tsec",
            "--agent",
            "agents/examples/pi.yaml",
            flag,
            "5",
        ],
    )

    assert result.exit_code == 2
    assert "No such option" in result.output or "no such option" in result.output.lower()


def test_report_uses_shared_typescript_formatter_and_preserves_raw_json(tmp_path, monkeypatch):
    import json
    import subprocess
    from pathlib import Path

    result = {
        "run_id": "fixture", "case_id": "demo", "score": 0.0, "submissions_attempted": 2,
        "metrics": {"tokens": 42, "cost_usd": 1e-7},
        "executor_summary": [{"prompt": "one", "provider": "local", "model": "demo"}],
    }
    raw = json.dumps(result, ensure_ascii=False, indent=2) + "\n"
    (tmp_path / "result.json").write_text(raw, encoding="utf-8")
    script = Path(cli.__file__).parent / "offline" / "engine.mjs"
    expected = subprocess.check_output(
        ["node", str(script), "report", "--full", str(tmp_path)], text=True
    )
    monkeypatch.setenv("NODE_OPTIONS", "--invalid-argument")
    report = CliRunner().invoke(cli.app, ["report", str(tmp_path)])
    assert report.exit_code == 0
    assert report.stdout == expected
    assert "one / local / demo" in report.stdout
    assert "candidates attempted: 2" in report.stdout
    assert "submitted: never" not in report.stdout
    assert raw in report.stdout


def test_report_rejects_linked_results(tmp_path):
    data = tmp_path / "data"
    data.write_text('{"run_id":"private"}')
    (tmp_path / "result.json").symlink_to(data)
    report = CliRunner().invoke(cli.app, ["report", str(tmp_path)])
    assert report.exit_code == 2
    assert "private" not in report.output


def test_report_missing_node_is_actionable(tmp_path, monkeypatch):
    (tmp_path / "result.json").write_text('{"run_id":"demo"}')
    monkeypatch.setenv("PATH", "")
    report = CliRunner().invoke(cli.app, ["report", str(tmp_path)])
    assert report.exit_code == 2
    assert "Node.js" in report.output
