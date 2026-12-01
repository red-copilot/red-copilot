"""Offline checks for the hosted Arena driver in docker/arena-hosted."""

from __future__ import annotations

import importlib.util
import json
import sys
from pathlib import Path

import pytest

ROOT = Path(__file__).resolve().parents[1]
HOSTED = ROOT / "docker" / "arena-hosted"
DRIVER = HOSTED / "agent.py"


def _load_driver():
    spec = importlib.util.spec_from_file_location("arena_hosted_agent", DRIVER)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@pytest.fixture(scope="module")
def driver():
    return _load_driver()


def test_entries_accepts_list_and_wrapped_shapes(driver):
    item = {"unique_code": "c1"}
    assert driver._entries([item, "ignored"]) == [item]
    assert driver._entries({"items": [item]}) == [item]
    assert driver._entries({"challenges": [item]}) == [item]
    assert driver._entries({"data": [item]}) == [item]
    assert driver._entries({"results": [item]}) == [item]
    assert driver._entries({"items": None}) == []
    assert driver._entries("nope") == []


def test_challenge_accessors_handle_aliases(driver):
    assert driver._code({"unique_code": "a"}) == "a"
    assert driver._code({"uniqueCode": "b"}) == "b"
    assert driver._code({"id": "c"}) == "c"
    assert driver._code({}) == ""

    assert driver._name({"name": "N"}) == "N"
    assert driver._name({"title": "T"}) == "T"
    assert driver._name({"unique_code": "c1"}) == "c1"

    assert driver._flag_total({"flag_count": 2}) == 2
    assert driver._flag_total({"flagCount": "3"}) == 3
    assert driver._flag_total({}) == 1
    assert driver._flag_total({"flag_count": "bad"}) == 1

    assert driver._correct({"correct_flag_count": 1}) == 1
    assert driver._correct({"correctFlagCount": "2"}) == 2
    assert driver._correct({}) == 0
    assert driver._correct({"correct_flag_count": None}) == 0


def test_completed_uses_flag_or_count(driver):
    assert driver._completed({"is_completed": True}) is True
    assert driver._completed({"isCompleted": True}) is True
    assert driver._completed({"correct_flag_count": 1, "flag_count": 1}) is True
    assert driver._completed({"correct_flag_count": 0, "flag_count": 2}) is False
    assert driver._completed({}) is False


def test_parallel_is_clamped(driver, monkeypatch):
    for raw, expected in (("1", 1), ("2", 2), ("3", 3), ("9", 3), ("0", 1), ("x", 3)):
        monkeypatch.setenv("ARENA_PARALLEL", raw)
        assert driver._parallel() == expected


def test_brief_names_the_challenge_and_hides_tokens(driver):
    entry = {"unique_code": "c1", "name": "Challenge", "correct_flag_count": 0, "flag_count": 1}
    text = driver._brief(entry, {"env": {"host": "10.0.0.1"}, "token": "secret"})
    assert "`c1`" in text
    assert "10.0.0.1" in text
    assert "secret" not in text


def test_solver_url_adds_the_openapi_prefix(driver):
    expected = "http://svc:8090/openapi/v1/challenges"
    assert driver._solver_url("http://svc:8090", "/challenges") == expected
    assert driver._solver_url("http://svc:8090/", "/challenges") == expected
    assert driver._solver_url("http://svc:8090/openapi/v1", "/challenges") == expected
    assert driver._solver_url("http://svc:8090/openapi/v1/", "/challenges") == expected


def test_pi_args_disable_mcp_by_default(driver, monkeypatch):
    monkeypatch.setenv("MODEL_NAME", "m1")
    monkeypatch.delenv("ARENA_MCP_READY", raising=False)
    monkeypatch.delenv("PI_THINKING", raising=False)
    args = driver.pi_args()
    assert args[0] == "pi"
    assert "--no-mcp" in args
    tools_at = args.index("--tools")
    assert args[tools_at + 1] == driver.BASE_TOOLS
    assert not any(a.startswith("mcp__") for a in args)


def test_pi_args_enable_vshell_tools_when_bridge_is_ready(driver, monkeypatch):
    monkeypatch.setenv("MODEL_NAME", "m1")
    monkeypatch.setenv("ARENA_MCP_READY", "1")
    monkeypatch.delenv("PI_THINKING", raising=False)
    args = driver.pi_args()
    assert "--no-mcp" not in args
    tools_at = args.index("--tools")
    assert args[tools_at + 1] == (
        f"{driver.BASE_TOOLS},tool_search,mcp__vshell__*"
    )


def test_pi_args_pass_the_thinking_level(driver, monkeypatch):
    monkeypatch.setenv("MODEL_NAME", "m1")
    monkeypatch.delenv("ARENA_MCP_READY", raising=False)
    monkeypatch.setenv("PI_THINKING", "low")
    args = driver.pi_args()
    assert args[args.index("--thinking") + 1] == "low"


def test_continuation_stays_on_the_assigned_challenge(driver):
    entry = {"unique_code": "c2", "name": "Challenge 2", "flag_count": 2}
    text = driver._continuation_prompt(3, entry)
    assert "`c2`" in text
    assert "Continue turn 3" in text
    assert "0/2" in text


# --------------------------------------------------------------------------
# Task 1: knowledge injection, notes carry-forward, no simulation substitution


def test_initial_prompt_names_knowledge_and_playbook_roots(driver, tmp_path, monkeypatch):
    prompt = tmp_path / "prompt.md"
    prompt.write_text("PROTOCOL\n", encoding="utf-8")
    monkeypatch.setattr(driver, "PROMPT_FILE", prompt)
    monkeypatch.setenv("ARENA_KNOWLEDGE_DIR", "/opt/arena/knowledge")
    monkeypatch.setenv("ARENA_PLAYBOOK_DIR", str(tmp_path / "playbooks"))
    text = driver._initial_prompt()
    assert "/opt/arena/knowledge" in text
    assert "read-only" in text
    assert str(tmp_path / "playbooks") in text
    # The knowledge bundle is an index path, never inlined wholesale.
    assert "do not dump all files" in text


def test_brief_injects_existing_notes(driver, tmp_path, monkeypatch):
    monkeypatch.setenv("ARENA_NOTES_DIR", str(tmp_path))
    monkeypatch.setenv("ARENA_PLAYBOOK_DIR", str(tmp_path / "playbooks"))
    (tmp_path / "c9.md").write_text("## Confirmed Facts\n- port 8080 open\n", encoding="utf-8")
    entry = {"unique_code": "c9", "name": "C9", "flag_count": 1}
    text = driver._brief(entry, {})
    assert "port 8080 open" in text
    assert "Treat them as claims to verify" in text


def test_brief_truncates_long_notes(driver, tmp_path, monkeypatch):
    monkeypatch.setenv("ARENA_NOTES_DIR", str(tmp_path))
    monkeypatch.setenv("ARENA_PLAYBOOK_DIR", str(tmp_path / "playbooks"))
    (tmp_path / "c9.md").write_text("A" * (driver.MAX_NOTES_CHARS + 500), encoding="utf-8")
    text = driver._brief({"unique_code": "c9"}, {})
    assert "note truncated for the brief" in text
    assert len(text) < driver.MAX_NOTES_CHARS + 2_000


def test_brief_omits_notes_section_when_absent(driver, tmp_path, monkeypatch):
    monkeypatch.setenv("ARENA_NOTES_DIR", str(tmp_path))
    monkeypatch.setenv("ARENA_PLAYBOOK_DIR", str(tmp_path / "playbooks"))
    text = driver._brief({"unique_code": "absent"}, {})
    assert "Notes left by the previous worker" not in text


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


# --------------------------------------------------------------------------
# Task 2: conclude handoff and context restart


def test_conclude_prompt_asks_for_flag_then_note(driver):
    text = driver._conclude_prompt("c1", keep_environment=False)
    assert "`c1`" in text
    assert "submit it immediately" in text
    assert "## Next Concrete Step" in text
    assert "slot is being reassigned" in text
    restart = driver._conclude_prompt("c1", keep_environment=True)
    assert "environment stays up" in restart
    assert "Do not close the challenge" in restart


def test_worker_handoff_state_defaults_and_reset(driver):
    calls: list[str] = []

    class FakeAgent:
        def close(self) -> None:
            calls.append("close")

    worker = driver.Worker(0, {"unique_code": "c1"}, FakeAgent())
    assert worker.pending is None
    assert worker.session_restarts == 0
    assert worker.settled is False
    worker.pending = "rotate"
    worker.settled = True
    worker.reset_session(FakeAgent())
    assert worker.pending is None
    assert worker.settled is False
    assert worker.session_turns == 0


def test_read_available_splits_partial_lines(driver, tmp_path):
    complete, rest = driver._split_lines(b'{"a":1}\n{"b":2}\n{"partial')
    assert complete == [b'{"a":1}', b'{"b":2}']
    assert rest == b'{"partial'
    assert driver._split_lines(b"no newline yet") == ([], b"no newline yet")


def test_rotate_steers_at_780_and_reclaims_only_after_deadline(driver):
    class FakeAgent:
        def __init__(self) -> None:
            self.sent: list[tuple[str, str]] = []

        def steer(self, message: str) -> None:
            self.sent.append(("steer", message))

        def prompt(self, message: str) -> None:
            self.sent.append(("prompt", message))

        def close(self) -> None:
            pass

    agent = FakeAgent()
    worker = driver.Worker(0, {"unique_code": "c1"}, agent)
    worker.last_change = 0.0

    # Nothing happens one second before the soft deadline.
    assert driver._handoff_action(
        worker, 779.0, queue_present=True, rotate_at=780.0
    ) is None

    action = driver._handoff_action(
        worker, 780.0, queue_present=True, rotate_at=780.0
    )
    assert action == "rotate"
    driver._begin_handoff(worker, action, 780.0, 120.0)
    assert agent.sent and agent.sent[-1][0] == "steer"
    assert "submit it immediately" in agent.sent[-1][1]
    assert worker.pending == "rotate"
    assert worker.pending_deadline == 900.0

    # The worker stays alive until it settles or the 900s hard deadline hits.
    assert not driver._handoff_expired(worker, 899.9)
    assert driver._handoff_expired(worker, 900.0)


def test_handoff_uses_prompt_when_the_worker_is_already_settled(driver):
    class FakeAgent:
        def __init__(self) -> None:
            self.sent: list[str] = []

        def steer(self, message: str) -> None:
            raise AssertionError("a settled worker must not receive steer")

        def prompt(self, message: str) -> None:
            self.sent.append(message)

        def close(self) -> None:
            pass

    agent = FakeAgent()
    worker = driver.Worker(0, {"unique_code": "c1"}, agent)
    worker.settled = True
    driver._begin_handoff(worker, "rotate", 100.0, 60.0)
    assert agent.sent and "submit it immediately" in agent.sent[-1]
    assert worker.settled is False
    assert worker.pending_deadline == 160.0


def test_context_restart_needs_no_waiting_challenge(driver):
    class FakeAgent:
        def close(self) -> None:
            pass

    worker = driver.Worker(0, {"unique_code": "c1"}, FakeAgent())
    worker.turns = driver.SESSION_RESTART_TURNS - 1
    assert driver._handoff_action(
        worker, 10.0, queue_present=False, rotate_at=780.0
    ) is None
    worker.turns = driver.SESSION_RESTART_TURNS
    assert driver._handoff_action(
        worker, 10.0, queue_present=False, rotate_at=780.0
    ) == "restart"


def test_progress_resets_the_context_restart_counter(driver):
    class FakeAgent:
        def close(self) -> None:
            pass

    worker = driver.Worker(0, {"unique_code": "c1"}, FakeAgent())
    worker.turns = driver.SESSION_RESTART_TURNS
    worker.last_progress_turn = 0
    assert driver._handoff_action(
        worker, 10.0, queue_present=False, rotate_at=780.0
    ) == "restart"
    worker.last_progress_turn = worker.turns
    assert driver._handoff_action(
        worker, 10.0, queue_present=False, rotate_at=780.0
    ) is None



# --------------------------------------------------------------------------
# Task 3: triage


def test_classify_recognises_all_six_directions(driver):
    cases = {
        "crypto": {"name": "Lattice RSA", "category": "Crypto"},
        "reverse": {"name": "Obfuscated binary", "description": "reverse the sample"},
        "pwn": {"name": "Heap note", "tags": ["pwn"]},
        "vuln": {"name": "Source audit", "description": "find the vulnerability"},
        "web": {"name": "SPA login", "description": "web pentest"},
        "e2e": {"name": "综合渗透", "description": "multi-stage internal"},
    }
    for expected, entry in cases.items():
        assert driver._classify(entry) == expected, entry
    assert driver._classify({"name": "Mystery"}) == "general"


def test_classify_and_score_priorities(driver):
    assert driver._classify_and_score({"name": "aes crypto"})[0] == 1
    assert driver._classify_and_score({"name": "web ssrf"})[0] == 1
    assert driver._classify_and_score({"name": "reverse me"})[0] == 2
    assert driver._classify_and_score({"name": "heap pwn"})[0] == 3
    assert driver._classify_and_score({"name": "e2e internal"})[0] == 3
    # A low-point challenge is promoted regardless of direction.
    assert driver._classify_and_score({"name": "heap pwn", "points": 50})[0] == 1


def test_queue_order_is_priority_then_stable(driver):
    entries = [
        {"unique_code": "hard", "name": "heap pwn"},
        {"unique_code": "easy", "name": "aes crypto"},
        {"unique_code": "mid1", "name": "reverse one"},
        {"unique_code": "mid2", "name": "reverse two"},
        {"unique_code": "web", "name": "web ssrf"},
    ]
    ordered = [driver._code(entry) for entry in driver._queue_order(entries)]
    assert ordered[:2] == ["easy", "web"]
    assert ordered[2:4] == ["mid1", "mid2"]
    assert ordered[-1] == "hard"


def test_brief_inlines_only_the_matching_strategy_card(driver, tmp_path, monkeypatch):
    playbooks = tmp_path / "playbooks"
    playbooks.mkdir()
    for direction in driver.DIRECTIONS:
        (playbooks / f"{direction}.md").write_text(f"CARD-{direction}\n", encoding="utf-8")
    monkeypatch.setenv("ARENA_PLAYBOOK_DIR", str(playbooks))
    monkeypatch.setenv("ARENA_NOTES_DIR", str(tmp_path / "notes"))
    text = driver._brief({"unique_code": "c1", "name": "aes crypto"}, {})
    assert "CARD-crypto" in text
    assert "CARD-pwn" not in text
    assert "CARD-web" not in text


def test_every_shipped_playbook_exists_and_is_short(driver):
    for direction in driver.DIRECTIONS:
        path = HOSTED / "playbooks" / f"{direction}.md"
        assert path.is_file(), direction
        lines = path.read_text(encoding="utf-8").splitlines()
        assert len(lines) <= 40, f"{direction}.md is {len(lines)} lines"


# --------------------------------------------------------------------------
# Task 4: bounded tool wrappers


def _run_wrapper(path: Path, *args: str, timeout: int = 60):
    import subprocess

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
    import subprocess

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
    import socket
    import threading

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


# --------------------------------------------------------------------------
# Task 5: image toolchain contract (static; the image is not built here)


def test_selfcheck_covers_all_six_directions(driver):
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
    # The browser lives outside /root/.cache so the cache cleanup cannot delete
    # it and the entrypoint's HOME=/work/home does not hide it.
    assert "PLAYWRIGHT_BROWSERS_PATH=/opt/arena/ms-playwright" in text
    # The image must not ship a heavyweight alternative the budget forbids.
    assert "sagemath" not in text.lower()
    assert "ghidra" not in text.lower()


def test_driver_no_longer_disables_extensions():
    # Task 4 replaced the blanket --no-extensions with bounded CLI wrappers, so
    # the flag must not come back silently.
    text = DRIVER.read_text(encoding="utf-8")
    assert "--no-extensions" not in text
    assert '"steer"' in text
    assert '"abort"' in text


def test_worker_commands_are_json_line_delimited(driver):
    sent: list[bytes] = []

    class Sink:
        def write(self, payload: bytes) -> None:
            sent.append(payload)

        def flush(self) -> None:
            pass

    class FakeProcess:
        stdin = Sink()

    agent = driver.PiRpc.__new__(driver.PiRpc)
    agent.process = FakeProcess()
    agent.steer("stop")
    agent.abort()
    payloads = [json.loads(chunk.decode()) for chunk in sent]
    assert payloads[0]["type"] == "steer"
    assert payloads[0]["message"] == "stop"
    assert payloads[1]["type"] == "abort"
    for payload in payloads:
        assert payload["id"]
