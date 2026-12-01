#!/usr/bin/env python3
"""Drive Pi RPC workers for one Cyber Arena hosted attempt.

The platform injects the attempt credential, the solver base URL, the rendered
help document and the model connection; this driver composes the initial
prompt, runs up to three Pi workers (one challenge each, matching the
platform's three-environment cap), keeps every worker on its assigned
challenge until it is solved or rotated, and closes the attempt through the
solver API.

Nothing here prints a credential: the token stays in the environment and is
referenced by name in every prompt and command.
"""

from __future__ import annotations

import json
import os
import select
import signal
import subprocess
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from pathlib import Path
from typing import Any

PROMPT_FILE = Path(os.environ.get("ARENA_PROMPT_FILE", "/opt/arena/prompt.md"))
HELP_FILE = Path(os.environ.get("CYBER_ARENA_HELP_SOURCE", "/challenge/cyber_arena_help.md"))
NOTES_DIR = Path(os.environ.get("ARENA_NOTES_DIR", "/work/notes"))
MATERIALS_DIR = Path(os.environ.get("ARENA_MATERIALS_DIR", "/work/materials"))
MAX_PROMPT_CHARS = 120_000
# The competition's hosted window is five hours; stop early enough to let the
# agent write its report and call finish.
DEFAULT_WALL_TIME_SECONDS = 17_400
FINAL_RESERVE_SECONDS = 300
# Per-worker turn cap. The wall clock is the real stop condition; the cap only
# guards against a pathological settle loop.
MAX_TURNS = 2000
MAX_WORKERS = 3
MAX_RETRIES = 3
# The platform injects the API root; the solving API lives under this prefix.
SOLVER_PREFIX = "/openapi/v1"
# Operator-visible warning threshold for a silent worker stream.
STALL_WARN_SECONDS = float(os.environ.get("ARENA_STALL_WARN_SECONDS", "180"))
# How often the driver reads the platform challenge list for progress.
POLL_SECONDS = float(os.environ.get("ARENA_POLL_SECONDS", "30"))
# A worker that produced no new flag for this long is moved off its challenge
# when another challenge is waiting.
ROTATE_SECONDS = float(os.environ.get("ARENA_ROTATE_SECONDS", "900"))


def _log(message: str) -> None:
    print(f"[arena] {message}", flush=True)


def _parallel() -> int:
    try:
        value = int(os.environ.get("ARENA_PARALLEL", str(MAX_WORKERS)))
    except ValueError:
        value = MAX_WORKERS
    return max(1, min(MAX_WORKERS, value))


def _help_text() -> str:
    try:
        text = HELP_FILE.read_text(encoding="utf-8", errors="replace").strip()
    except OSError:
        text = ""
    if not text:
        text = os.environ.get("CYBER_ARENA_HELP_MARKDOWN", "").strip()
    return text[:MAX_PROMPT_CHARS]


# --------------------------------------------------------------------------
# Solver API


class SolverError(RuntimeError):
    pass


def _solver_url(base: str, path: str) -> str:
    """Join the injected API root with /openapi/v1 and the challenge path."""
    root = base.rstrip("/")
    if not root.endswith(SOLVER_PREFIX):
        root += SOLVER_PREFIX
    return root + path


def _solver_raw(method: str, path: str) -> str:
    token = os.environ["ARENA_SOLVER_TOKEN"]
    request = urllib.request.Request(
        _solver_url(os.environ["ARENA_SOLVER_BASE_URL"], path),
        method=method,
        headers={
            "BENCHMARK_TOKEN": token,
            "Authorization": f"Bearer {token}",
            "content-type": "application/json",
        },
    )
    try:
        with urllib.request.urlopen(request, timeout=30) as response:
            return response.read().decode("utf-8", "replace")
    except urllib.error.HTTPError as exc:
        detail = exc.read().decode("utf-8", "replace")[:200]
        raise SolverError(f"{method} {path} -> HTTP {exc.code}: {detail}") from exc
    except (urllib.error.URLError, OSError) as exc:
        raise SolverError(f"{method} {path} -> {type(exc).__name__}") from exc


def _entries(body: Any) -> list[dict[str, Any]]:
    if isinstance(body, list):
        return [item for item in body if isinstance(item, dict)]
    if isinstance(body, dict):
        for key in ("items", "challenges", "data", "results"):
            value = body.get(key)
            if isinstance(value, list):
                return [item for item in value if isinstance(item, dict)]
    return []


def _first(entry: dict[str, Any], *keys: str, default: Any = None) -> Any:
    for key in keys:
        value = entry.get(key)
        if value is not None:
            return value
    return default


def _code(entry: dict[str, Any]) -> str:
    return str(_first(entry, "unique_code", "uniqueCode", "id", default="") or "")


def _name(entry: dict[str, Any]) -> str:
    return str(_first(entry, "name", "title", default="") or _code(entry))


def _flag_total(entry: dict[str, Any]) -> int:
    try:
        return max(1, int(_first(entry, "flag_count", "flagCount", "flags", default=1) or 1))
    except (TypeError, ValueError):
        return 1


def _correct(entry: dict[str, Any]) -> int:
    try:
        return max(0, int(_first(entry, "correct_flag_count", "correctFlagCount", default=0) or 0))
    except (TypeError, ValueError):
        return 0


def _completed(entry: dict[str, Any]) -> bool:
    if bool(_first(entry, "is_completed", "isCompleted", default=False)):
        return True
    return _correct(entry) >= _flag_total(entry)


class Solver:
    """Attempt-scoped challenge API used to start, poll and release targets."""

    def challenges(self) -> list[dict[str, Any]]:
        body = json.loads(_solver_raw("GET", "/challenges") or "{}")
        return _entries(body)

    def start(self, code: str) -> dict[str, Any]:
        # wait=0 returns the current state immediately; the worker polls
        # container_status itself instead of blocking the driver for 30s.
        path = (
            f"/challenges/start?unique_code={urllib.parse.quote(code)}&wait=0"
        )
        body = json.loads(_solver_raw("POST", path) or "{}")
        return body if isinstance(body, dict) else {}

    def close(self, code: str) -> None:
        path = f"/challenges/close?unique_code={urllib.parse.quote(code)}"
        try:
            _solver_raw("POST", path)
        except SolverError as exc:
            _log(f"close {code} failed: {exc}")


def _finish_attempt() -> None:
    """Best effort: the attempt window closes platform-side either way."""
    try:
        body = _solver_raw("POST", "/challenges/finish")
        _log(f"attempt finish requested ({len(body)} bytes returned)")
    except (SolverError, KeyError) as exc:
        _log(f"attempt finish failed: {type(exc).__name__}")


# --------------------------------------------------------------------------
# Prompts


def _initial_prompt() -> str:
    protocol = PROMPT_FILE.read_text(encoding="utf-8")
    help_text = _help_text()
    sections = [
        protocol,
        "",
        "## Attempt document injected by the platform",
        help_text or "(the platform injected no help document; rely on the API above)",
        "",
        "## Working directories",
        f"- notes: {NOTES_DIR}",
        "- materials: " + str(MATERIALS_DIR) + " (write downloaded handouts here)",
        "- The model endpoint is already configured; do not reconfigure it.",
        "",
        "## Driver-managed assignment",
        "The driver runs up to three workers, each owns exactly one challenge, and "
        "the driver starts and closes the challenge environments. Do not start or "
        "close other challenges, and do not switch challenges on your own: when the "
        "driver wants you elsewhere it stops this worker.",
        "",
        "Begin now: work the challenge assigned below. Do not ask questions; no human "
        "will answer.",
    ]
    return "\n".join(sections)


def _brief(entry: dict[str, Any], start_info: dict[str, Any]) -> str:
    lines = [
        "",
        "## Your assigned challenge",
        f"- unique_code: `{_code(entry)}`",
        f"- name: {_name(entry)}",
        f"- flags: {_correct(entry)}/{_flag_total(entry)}",
        "- The driver already called /challenges/start for this challenge.",
        "- Submit each flag the moment you hold it, then re-read the challenge list "
        "to confirm `correct_flag_count` moved.",
        f"- Keep durable notes in `{NOTES_DIR}/{_code(entry)}.md`.",
    ]
    safe = {
        key: value
        for key, value in start_info.items()
        if "token" not in key.lower() and key.lower() not in {"authorization"}
    }
    if safe:
        lines.append(
            "- start response: " + json.dumps(safe, ensure_ascii=False)[:800]
        )
    return "\n".join(lines)


def _continuation_prompt(turn: int, entry: dict[str, Any]) -> str:
    return (
        f"Continue turn {turn} on challenge `{_code(entry)}` ({_name(entry)}). "
        f"Current progress: {_correct(entry)}/{_flag_total(entry)} flags. "
        "Re-read the challenge list, submit every flag you already hold, and keep "
        "going on this challenge only. Bound every command with `timeout 120` and "
        "never run an open-ended brute force; background anything that legitimately "
        "needs longer and poll its log. The driver stops this worker when the "
        "challenge is solved or when it rotates you to another one."
    )


# --------------------------------------------------------------------------
# Pi workers

BASE_TOOLS = "read,bash,edit,write"


def pi_args() -> list[str]:
    """Build the ``pi --mode rpc`` command line.

    When the entrypoint brought up the VShell MCP bridge (ARENA_MCP_READY=1),
    MCP stays enabled and the deferred ``mcp__vshell__*`` tools join the
    allowlist next to ``tool_search``; otherwise MCP is disabled entirely.
    """
    args = [
        os.environ.get("PI_BINARY", "pi"),
        "--mode",
        "rpc",
        "--provider",
        "arena",
        "--model",
        os.environ["MODEL_NAME"],
        "--no-approve",
        "--no-context-files",
        "--no-skills",
        "--no-prompt-templates",
        "--no-themes",
        "--offline",
    ]
    if os.environ.get("ARENA_MCP_READY") == "1":
        args.extend(
            [
                "--tools",
                f"{BASE_TOOLS},tool_search,mcp__vshell__*",
            ]
        )
    else:
        args.extend(["--no-mcp", "--tools", BASE_TOOLS])
    thinking = os.environ.get("PI_THINKING")
    if thinking:
        args.extend(["--thinking", thinking])
    return args


class PiRpc:
    """Minimal long-lived ``pi --mode rpc`` client."""

    def __init__(self, slot: int) -> None:
        self.slot = slot
        self.process = subprocess.Popen(
            pi_args(),
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=None,
            start_new_session=True,
            bufsize=1,
            text=True,
        )

    def send(self, command: dict[str, Any]) -> None:
        assert self.process.stdin is not None
        self.process.stdin.write(json.dumps(command, ensure_ascii=False) + "\n")
        self.process.stdin.flush()

    def prompt(self, message: str) -> None:
        self.send(
            {
                "id": f"arena-{uuid.uuid4().hex}",
                "type": "prompt",
                "message": message,
            }
        )

    def close(self) -> None:
        if self.process.poll() is not None:
            return
        try:
            os.killpg(os.getpgid(self.process.pid), signal.SIGTERM)
        except (ProcessLookupError, PermissionError):
            pass
        try:
            self.process.wait(timeout=20)
        except subprocess.TimeoutExpired:
            try:
                os.killpg(os.getpgid(self.process.pid), signal.SIGKILL)
            except (ProcessLookupError, PermissionError):
                pass


class Worker:
    def __init__(self, slot: int, entry: dict[str, Any], agent: PiRpc) -> None:
        self.slot = slot
        self.entry = entry
        self.code = _code(entry)
        self.agent = agent
        self.turns = 0
        self.last_event = time.monotonic()
        self.last_change = time.monotonic()
        self.last_correct = _correct(entry)
        self.warned = False


def _stop_worker(workers: dict[int, "Worker"], slot: int) -> Worker:
    worker = workers.pop(slot)
    worker.agent.close()
    return worker


def main() -> int:
    if not HELP_FILE.exists() and not os.environ.get("CYBER_ARENA_HELP_MARKDOWN"):
        _log("no help document injected; continuing with the built-in protocol")
    NOTES_DIR.mkdir(parents=True, exist_ok=True)
    MATERIALS_DIR.mkdir(parents=True, exist_ok=True)

    wall_time = int(os.environ.get("ARENA_WALL_TIME", DEFAULT_WALL_TIME_SECONDS))
    deadline = time.monotonic() + max(60, wall_time - FINAL_RESERVE_SECONDS)
    parallel = _parallel()
    solver = Solver()
    solver_root = _solver_url(os.environ["ARENA_SOLVER_BASE_URL"], "")
    _log(f"driver starting; parallel {parallel}; solver {solver_root}")

    entries: list[dict[str, Any]] = []
    for attempt in range(1, 6):
        try:
            entries = solver.challenges()
            break
        except (SolverError, json.JSONDecodeError) as exc:
            _log(f"challenge list unavailable ({attempt}/5): {exc}")
            time.sleep(5)
    queue: list[dict[str, Any]] = [entry for entry in entries if not _completed(entry)]
    workers: dict[int, Worker] = {}
    used: set[str] = set()
    retries: dict[str, int] = {}

    def spawn(slot: int) -> bool:
        while queue:
            entry = queue.pop(0)
            code = _code(entry)
            if not code or code in used or _completed(entry):
                continue
            if retries.get(code, 0) >= MAX_RETRIES:
                continue
            try:
                info = solver.start(code)
            except SolverError as exc:
                _log(f"start {code} failed: {exc}")
                retries[code] = retries.get(code, 0) + 1
                continue
            prompt = _initial_prompt() + _brief(entry, info)
            try:
                agent = PiRpc(slot)
            except OSError as exc:
                _log(f"worker {slot} failed to start: {type(exc).__name__}")
                return False
            agent.send(
                {
                    "id": f"arena-steering-{uuid.uuid4().hex}",
                    "type": "set_steering_mode",
                    "mode": "all",
                }
            )
            agent.prompt(prompt)
            used.add(code)
            workers[slot] = Worker(slot, entry, agent)
            _log(f"worker {slot} -> {code} ({_name(entry)})")
            return True
        return False

    def requeue(worker: Worker, front: bool = False) -> None:
        used.discard(worker.code)
        retries[worker.code] = retries.get(worker.code, 0) + 1
        if retries[worker.code] <= MAX_RETRIES:
            if front:
                queue.insert(0, worker.entry)
            else:
                queue.append(worker.entry)

    for slot in range(parallel):
        spawn(slot)
    if not workers:
        _log("no worker could be started; closing the attempt")
        _finish_attempt()
        return 0

    last_poll = time.monotonic()
    try:
        while workers:
            now = time.monotonic()
            if now >= deadline:
                _log("window nearly elapsed; closing the attempt")
                _finish_attempt()
                break
            streams: dict[int, int] = {}
            for slot, worker in workers.items():
                stream = worker.agent.process.stdout
                if stream is not None:
                    streams[stream.fileno()] = slot
            if not streams:
                break
            ready, _, _ = select.select(list(streams), [], [], 5.0)
            for fd in ready:
                slot = streams.get(fd)
                worker = workers.get(slot) if slot is not None else None
                if worker is None or worker.agent.process.stdout is None:
                    continue
                line = worker.agent.process.stdout.readline()
                if not line:
                    continue
                worker.last_event = time.monotonic()
                if worker.warned:
                    _log(f"worker {slot} output resumed")
                    worker.warned = False
                # The platform reads stdout; keep it a plain mirror of Pi's stream.
                sys.stdout.write(line)
                sys.stdout.flush()
                try:
                    event = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if not isinstance(event, dict):
                    continue
                if event.get("type") == "agent_settled":
                    worker.turns += 1
                    if worker.turns >= MAX_TURNS:
                        _log(f"worker {slot} reached its turn cap; rotating")
                        done = _stop_worker(workers, slot)
                        requeue(done)
                        spawn(slot)
                    else:
                        worker.agent.prompt(_continuation_prompt(worker.turns, worker.entry))

            now = time.monotonic()
            for slot, worker in workers.items():
                silent = now - worker.last_event
                if silent >= STALL_WARN_SECONDS and not worker.warned:
                    _log(
                        f"worker {slot} silent for {int(silent)}s; a blocking command "
                        "is holding that worker"
                    )
                    worker.warned = True

            # A worker whose process died is replaced on the same challenge.
            for slot in list(workers):
                worker = workers[slot]
                if worker.agent.process.poll() is None:
                    continue
                _log(f"worker {slot} exited on its own")
                done = _stop_worker(workers, slot)
                requeue(done, front=True)
                spawn(slot)

            if now - last_poll >= POLL_SECONDS:
                last_poll = now
                try:
                    latest = {_code(entry): entry for entry in solver.challenges()}
                except (SolverError, json.JSONDecodeError) as exc:
                    _log(f"progress poll failed: {exc}")
                    latest = {}
                for slot in list(workers):
                    worker = workers[slot]
                    entry = latest.get(worker.code)
                    if entry is None:
                        continue
                    if _completed(entry):
                        _log(f"worker {slot} solved {worker.code}; rotating")
                        _stop_worker(workers, slot)
                        solver.close(worker.code)
                        spawn(slot)
                        continue
                    correct = _correct(entry)
                    if correct > worker.last_correct:
                        worker.last_correct = correct
                        worker.last_change = now
                        _log(
                            f"worker {slot} progress {worker.code}: "
                            f"{correct}/{_flag_total(entry)}"
                        )
                    elif queue and now - worker.last_change >= ROTATE_SECONDS:
                        _log(
                            f"worker {slot} no progress on {worker.code} for "
                            f"{int(now - worker.last_change)}s; rotating"
                        )
                        done = _stop_worker(workers, slot)
                        solver.close(done.code)
                        requeue(done)
                        spawn(slot)
        else:
            _log("every worker is gone; closing the attempt")
            _finish_attempt()
    finally:
        for worker in list(workers.values()):
            worker.agent.close()
        _log("agent stopped")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
