"""Static contracts for the hosted Arena image and its TypeScript driver."""

from __future__ import annotations

import importlib.util
import socket
import subprocess
import sys
import threading
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
HOSTED = ROOT / "docker" / "arena-hosted"
SOURCE = ROOT / "src" / "harness" / "hosted"
DIRECTIONS = (
    "crypto",
    "reverse",
    "pwn",
    "vuln",
    "web",
    "e2e",
    "social",
    "ai",
    "general",
)


def test_worker_protocol_reserves_attempt_lifecycle_for_driver():
    prompt = (HOSTED / "prompt.md").read_text()
    assert "/challenges/finish" not in prompt
    assert "/challenges/close" not in prompt
    assert "Only the driver may finish" in prompt
    assert "final-report.md" not in prompt


def test_prompt_md_forbids_simulation_and_documents_bounded_tools():
    text = (HOSTED / "prompt.md").read_text(encoding="utf-8")
    assert "No simulation substitution" in text
    assert "run_bounded" in text
    assert "gdb_batch" in text
    assert "net_interact" in text
    for heading in (
        "## Confirmed Facts",
        "## Ruled Out",
        "## Current Hypothesis",
        "## Next Concrete Step",
    ):
        assert heading in text


def test_every_dimension_has_a_strategy_card():
    """Each direction the triage can emit is inlined into the worker brief."""
    for direction in DIRECTIONS:
        card = (HOSTED / "playbooks" / f"{direction}.md").read_text(encoding="utf-8")
        assert card.strip(), direction


def test_every_shipped_playbook_exists_and_is_short():
    for direction in DIRECTIONS:
        path = HOSTED / "playbooks" / f"{direction}.md"
        assert path.is_file(), direction
        lines = path.read_text(encoding="utf-8").splitlines()
        assert len(lines) <= 40, f"{direction}.md is {len(lines)} lines"


def _run_wrapper(path: Path, *args: str, timeout: int = 60):
    return subprocess.run(
        [sys.executable, str(path), *args],
        capture_output=True,
        timeout=timeout,
        check=False,
    )


def test_run_bounded_passes_small_output_through(tmp_path):
    result = _run_wrapper(
        HOSTED / "bin" / "run_bounded", "10", "--", "python3", "-c", "print('hi')"
    )
    assert result.returncode == 0
    assert result.stdout.strip() == b"hi"


def test_run_bounded_spills_large_output(tmp_path, monkeypatch):
    artifact_dir = tmp_path / "artifacts"
    env = {"ARENA_ARTIFACT_DIR": str(artifact_dir), "PATH": "/usr/bin:/bin:/usr/local/bin"}
    result = subprocess.run(
        [
            sys.executable,
            str(HOSTED / "bin" / "run_bounded"),
            "10",
            "--",
            "python3",
            "-c",
            "import sys; sys.stdout.write('A'*20000)",
        ],
        capture_output=True,
        timeout=60,
        check=False,
        env=env,
    )
    assert result.returncode == 0
    assert len(result.stdout) < 4096
    assert b"truncated" in result.stdout
    logs = list(artifact_dir.glob("*.log"))
    assert len(logs) == 1
    assert len(logs[0].read_bytes()) == 20000


def test_run_bounded_enforces_timeout(tmp_path):
    result = _run_wrapper(
        HOSTED / "bin" / "run_bounded",
        "0.5",
        "--",
        "python3",
        "-c",
        "import time; time.sleep(5)",
        timeout=30,
    )
    assert result.returncode == 124
    assert b"timed out" in result.stderr


def test_run_bounded_rejects_bad_usage():
    result = _run_wrapper(HOSTED / "bin" / "run_bounded", "10", "echo")
    assert result.returncode == 2
    assert b"usage" in result.stderr


def test_gdb_batch_exits_cleanly_on_missing_binary(tmp_path):
    result = _run_wrapper(
        HOSTED / "bin" / "gdb_batch", "/does/not/exist", "info registers", timeout=90
    )
    # Either gdb is absent (127) or it ran and reported the missing file.
    assert result.returncode != 0


def test_net_interact_reports_refused_connection(tmp_path):
    result = _run_wrapper(
        HOSTED / "bin" / "net_interact", "127.0.0.1", "1", "--timeout", "0.5", timeout=30
    )
    assert result.returncode in (1, 124)


def test_net_interact_talks_to_a_local_listener(tmp_path):
    server = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    server.bind(("127.0.0.1", 0))
    server.listen(1)
    port = server.getsockname()[1]

    def serve() -> None:
        conn, _ = server.accept()
        with conn:
            conn.recv(1024)
            conn.sendall(b"PONG\n")
        server.close()

    thread = threading.Thread(target=serve, daemon=True)
    thread.start()
    result = _run_wrapper(
        HOSTED / "bin" / "net_interact",
        "127.0.0.1",
        str(port),
        "--send",
        "PING",
        "--timeout",
        "5",
        timeout=30,
    )
    thread.join(timeout=10)
    assert result.returncode == 0
    assert b"PONG" in result.stdout


def test_selfcheck_covers_all_six_directions():
    spec = importlib.util.spec_from_file_location("arena_selfcheck", HOSTED / "selfcheck.py")
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    groups = set(module.REQUIRED)
    for direction in ("crypto", "reverse", "pwn", "vuln", "web", "e2e"):
        assert direction in groups
        assert module.REQUIRED[direction], direction
    # Importing playwright is not enough: the browser binary must exist too.
    web_checks = module.REQUIRED["web"]
    assert ("playwright", "chromium-headless-shell") in web_checks


def test_dockerfile_kali_installs_six_directions_and_runs_selfcheck():
    text = (HOSTED / "Dockerfile.kali").read_text(encoding="utf-8")
    for package in (
        "z3-solver",
        "sympy",
        "gmpy2",
        "rizin",
        "patchelf",
        "pwntools",
        "ROPgadget",
        "capstone",
        "semgrep",
        "playwright",
        "chromium-headless-shell",
        "proxychains4",
        "chisel",
        "impacket",
    ):
        assert package in text, package
    assert "selfcheck.py" in text
    assert "playbooks" in text
    assert "COPY src/harness/hosted/agent.mjs /opt/arena/agent.mjs" in text
    assert "node --check /opt/arena/agent.mjs" in text
    assert "agent.py" not in text
    assert "commander.py" not in text
    # The browser lives outside /root/.cache so the cache cleanup cannot delete
    # it and the entrypoint's HOME=/work/home does not hide it.
    assert "PLAYWRIGHT_BROWSERS_PATH=/opt/arena/ms-playwright" in text
    # The image must not ship a heavyweight alternative the budget forbids.
    assert "sagemath" not in text.lower()
    assert "ghidra" not in text.lower()


def test_dockerfile_slim_uses_the_typescript_bundle():
    text = (HOSTED / "Dockerfile").read_text(encoding="utf-8")
    assert "COPY src/harness/hosted/agent.mjs /opt/arena/agent.mjs" in text
    assert "node --check /opt/arena/agent.mjs" in text
    assert "agent.py" not in text
    assert "COPY knowledge /opt/arena/knowledge" in text


def test_driver_no_longer_disables_extensions():
    # Task 4 replaced the blanket --no-extensions with bounded CLI wrappers, so
    # the flag must not come back silently.
    sources = "\n".join(
        (SOURCE / name).read_text(encoding="utf-8")
        for name in ("worker.mts", "driver.mts", "prompts.mts")
    )
    assert "--no-extensions" not in sources
    assert '"steer"' in sources
    assert '"abort"' in sources
    bundle = (SOURCE / "agent.mjs").read_text(encoding="utf-8")
    assert "--no-extensions" not in bundle


def test_prompt_limits_shared_notes_to_the_assigned_code() -> None:
    prompt = " ".join(
        (HOSTED / "prompt.md").read_text(encoding="utf-8").split()
    )
    assert "_families.md" in prompt
    assert "Reading another note never authorizes" in prompt
    assert "no flags" in prompt
    assert "submission results" in prompt
    assert "A flag found in another worker's note belongs to that challenge" in prompt
    assert "only your assigned" in prompt


def test_entrypoint_configures_reasoning_and_the_context_window() -> None:
    entrypoint = (HOSTED / "entrypoint.sh").read_text(encoding="utf-8")
    assert '"reasoning": True' in entrypoint
    assert '"contextWindow": context_window' in entrypoint
    assert '"maxTokens": max_tokens' in entrypoint
    assert 'MODEL_CONTEXT_WINDOW", 1_000_000' in entrypoint
    assert '"defaultThinkingLevel"' in entrypoint
    assert '"reserveTokens": max_tokens' in entrypoint
    assert '"thinkingFormat": "deepseek"' in entrypoint
    assert '"requiresReasoningContentOnAssistantMessages": True' in entrypoint


def test_entrypoint_does_not_abandon_the_attempt_without_a_help_document() -> None:
    entrypoint = (HOSTED / "entrypoint.sh").read_text(encoding="utf-8")
    assert "no help document injected; using the built-in protocol" in entrypoint
    # The missing-document branch must not exit; only the model vars are fatal.
    help_branch = entrypoint.split("HELP_FILE=/challenge/cyber_arena_help.md", 1)[1]
    help_branch = help_branch.split("# Parallel working set", 1)[0]
    assert "exit 2" not in help_branch
    assert "missing required model env" in entrypoint
    assert "exec node /opt/arena/agent.mjs" in entrypoint
    assert "agent.py" not in entrypoint


def test_prompt_treats_files_endpoint_as_optional() -> None:
    prompt = " ".join(
        (HOSTED / "prompt.md").read_text(encoding="utf-8").split()
    )
    assert "may already carry the statement in `description`" in prompt
    assert "exist on some deployments and not others" in prompt
