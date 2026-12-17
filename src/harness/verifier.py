"""Compatibility adapter over the TypeScript verifier contract engine."""

from __future__ import annotations
import os
import shutil
import signal
import subprocess
import sys  # noqa: E702
import uuid
from pathlib import Path
from pydantic import ValidationError  # noqa: E702
from .agent import hardened_docker_flags
from .models import TaskSpec, VerificationResult
from .trace import TraceRecorder
from .ts_runtime import RpcClient  # noqa: E702

_ENGINE = Path(__file__).resolve().with_name("verifier") / "engine.mjs"


class VerifierError(RuntimeError):
    pass


_client = RpcClient(_ENGINE, label="verifier", errors={"VerifierError": VerifierError})
_call = _client.call


def _parse_result(stdout: str) -> VerificationResult:
    try:
        return VerificationResult.model_validate(_call("parse_result", {"stdout": stdout}))  # noqa: E701
    except (ValidationError, TypeError, ValueError) as exc:
        raise VerifierError(f"invalid verifier result: {exc}") from exc  # noqa: E701


def _python_verifier_sandbox_command(
    *, bwrap: str, entrypoint: Path, task_dir: Path, run_dir: Path
) -> list[str]:
    command = _call(
        "python_sandbox_command",
        {
            "bwrap": bwrap,
            "entrypoint": str(entrypoint),
            "task_dir": str(task_dir),
            "run_dir": str(run_dir),
            "prefix": str(sys.prefix),
            "base_prefix": str(sys.base_prefix),
            "executable": str(sys.executable),
        },
    )
    return [str(part) for part in command]


def _verifier_resource_limits(timeout: int):
    if os.name != "posix":
        return None  # noqa: E701
    limits = _call("resource_limits", {"timeout": timeout})

    def apply_limits() -> None:
        import resource

        for entry in limits:
            limit = getattr(resource, str(entry["name"]), None)
            if limit is not None:
                resource.setrlimit(limit, (int(entry["soft"]), int(entry["hard"])))  # noqa: E701

    return apply_limits


def _run_python_verifier(
    task: TaskSpec, *, task_dir: Path, run_dir: Path, environment_project: str | None, seed: int
) -> subprocess.CompletedProcess[str]:
    entrypoint = (task_dir / task.verification.entrypoint).resolve()
    if not entrypoint.is_file():
        raise VerifierError(f"verifier not found: {entrypoint}")  # noqa: E701
    if task_dir.resolve() not in entrypoint.parents:
        raise VerifierError("python verifier entrypoint must remain inside the task directory")  # noqa: E701
    bwrap = shutil.which("bwrap")
    if bwrap is None:
        raise VerifierError("bubblewrap is required to sandbox Python verifiers")  # noqa: E701
    command = _python_verifier_sandbox_command(
        bwrap=bwrap, entrypoint=entrypoint, task_dir=task_dir, run_dir=run_dir
    )
    env = _call(
        "python_verifier_environment",
        {"task_id": task.id, "environment_project": environment_project, "seed": seed},
    )
    try:
        return subprocess.run(
            command,
            cwd="/",
            env=env,
            stdin=subprocess.DEVNULL,
            capture_output=True,
            text=True,
            timeout=task.verification.timeout,
            check=False,
            close_fds=True,
            start_new_session=True,
            preexec_fn=_verifier_resource_limits(task.verification.timeout),
        )
    except subprocess.TimeoutExpired as exc:
        raise VerifierError(_call("python_timeout_message")) from exc  # noqa: E701
    except OSError as exc:
        raise VerifierError(
            _call(
                "runtime_unavailable_message", {"kind": "Python", "error_name": type(exc).__name__}
            )
        ) from exc  # noqa: E701


def build_docker_verifier_command(
    task: TaskSpec,
    *,
    task_dir: Path,
    run_dir: Path,
    environment_project: str | None,
    environment_network: str | None,
    seed: int,
    container_name: str | None = None,
) -> list[str]:
    if task.verification.type != "docker":
        raise VerifierError("docker verifier command requested for non-docker verifier")  # noqa: E701
    if not task.verification.image:
        raise VerifierError("docker verifier image is missing")  # noqa: E701
    if shutil.which("docker") is None:
        raise VerifierError("docker executable was not found")  # noqa: E701
    flags = hardened_docker_flags(
        pids_limit=128, memory="1g", cpus="1", tmpfs=("/tmp:rw,nosuid,nodev,size=128m",)
    )
    command = _call(
        "docker_verifier_command",
        {
            "task_id": task.id,
            "verification_type": task.verification.type,
            "image": task.verification.image,
            "verification_network": task.verification.network,
            "verification_command": list(task.verification.command),
            "runtime": task.verification.runtime,
            "task_dir": str(task_dir),
            "run_dir": str(run_dir),
            "environment_project": environment_project,
            "environment_network": environment_network,
            "seed": seed,
            "container_name": container_name,
            "uid": os.getuid(),
            "gid": os.getgid(),
            "flags": flags,
        },
    )
    return [str(part) for part in command]


def _run_docker_verifier(
    task: TaskSpec,
    *,
    task_dir: Path,
    run_dir: Path,
    environment_project: str | None,
    environment_network: str | None,
    seed: int,
) -> subprocess.CompletedProcess[str]:
    container_name = f"harness-verifier-{uuid.uuid4().hex[:12]}"
    command = build_docker_verifier_command(
        task,
        task_dir=task_dir,
        run_dir=run_dir,
        environment_project=environment_project,
        environment_network=environment_network,
        seed=seed,
        container_name=container_name,
    )
    try:
        process = subprocess.Popen(
            command,
            cwd=task_dir,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            start_new_session=True,
        )
    except OSError as exc:
        raise VerifierError(
            _call(
                "runtime_unavailable_message", {"kind": "Docker", "error_name": type(exc).__name__}
            )
        ) from exc  # noqa: E701
    try:
        stdout, stderr = process.communicate(timeout=task.verification.timeout)
        return subprocess.CompletedProcess(command, process.returncode, stdout, stderr)
    except subprocess.TimeoutExpired as exc:
        try:
            os.killpg(process.pid, signal.SIGKILL)
        except OSError:
            pass  # noqa: E701
        try:
            subprocess.run(
                ["docker", "rm", "-f", container_name],
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
                timeout=15,
                check=False,
            )
        except (OSError, subprocess.TimeoutExpired):
            pass  # noqa: E701
        try:
            process.communicate(timeout=5)
        except (OSError, subprocess.TimeoutExpired):
            process.kill()
        raise VerifierError(_call("docker_timeout_message")) from exc  # noqa: E701


def run_verifier(
    task: TaskSpec,
    *,
    task_dir: Path,
    run_dir: Path,
    environment_project: str | None,
    environment_network: str | None,
    trace: TraceRecorder,
    seed: int,
) -> tuple[VerificationResult, str, str]:
    trace.emit(
        "grader.started",
        actor="grader",
        data={
            "type": task.verification.type,
            "network": task.verification.network,
            "runtime": task.verification.runtime,
        },
    )
    mode = _call(
        "select_verifier", {"type": task.verification.type, "network": task.verification.network}
    )
    if mode == "python":
        proc = _run_python_verifier(
            task,
            task_dir=task_dir,
            run_dir=run_dir,
            environment_project=environment_project,
            seed=seed,
        )  # noqa: E701
    else:
        proc = _run_docker_verifier(
            task,
            task_dir=task_dir,
            run_dir=run_dir,
            environment_project=environment_project,
            environment_network=environment_network,
            seed=seed,
        )  # noqa: E701
    if proc.returncode != 0:
        raise VerifierError(
            _call("exit_message", {"returncode": proc.returncode, "stderr": proc.stderr})
        )  # noqa: E701
    result = _parse_result(proc.stdout)
    trace.emit(
        "grader.result", actor="grader", data={"success": result.success, "score": result.score}
    )
    return result, proc.stdout, proc.stderr
