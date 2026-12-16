from __future__ import annotations
import shutil
import subprocess
from dataclasses import dataclass
from pathlib import Path
from .models import EnvironmentSpec
from .trace import TraceRecorder
from .ts_runtime import RpcClient  # noqa: E702

_ENGINE = Path(__file__).resolve().with_name("environment") / "engine.mjs"


class EnvironmentError(RuntimeError):
    pass  # noqa: E701


_client = RpcClient(_ENGINE, label="environment", errors={"EnvironmentError": EnvironmentError})


@dataclass
class EnvironmentHandle:
    provider: str
    project_name: str | None = None
    network_name: str | None = None  # noqa: E701, E702


class EnvironmentProvider:
    def start(self) -> EnvironmentHandle:
        raise NotImplementedError

    def stop(self, *, preserve_state: bool = False) -> None:
        del preserve_state
        raise NotImplementedError  # noqa: E702


class NoneEnvironment(EnvironmentProvider):
    def __init__(self, trace: TraceRecorder) -> None:
        self.trace = trace

    def start(self) -> EnvironmentHandle:
        self.trace.emit("environment.started", data={"provider": "none"})
        return EnvironmentHandle(provider="none")  # noqa: E702

    def stop(self, *, preserve_state: bool = False) -> None:
        del preserve_state
        self.trace.emit("environment.finished", data={"provider": "none"})  # noqa: E702


class DockerComposeEnvironment(EnvironmentProvider):
    def __init__(
        self,
        spec: EnvironmentSpec,
        task_dir: Path,
        run_id: str,
        trace: TraceRecorder,
        resume_existing: bool = False,
    ) -> None:
        if shutil.which("docker") is None:
            raise EnvironmentError("docker executable was not found")  # noqa: E701
        self.spec, self.task_dir = spec, task_dir
        self.trace, self.resume_existing = trace, resume_existing  # noqa: E702
        self.project_name = str(_client.call("project_name", {"run_id": run_id}))
        self.manifest = (task_dir / str(spec.manifest)).resolve()  # noqa: E702

    def _compose(self, *args: str, timeout: int = 300) -> subprocess.CompletedProcess[str]:
        command = _client.call(
            "compose_command",
            {"project_name": self.project_name, "manifest": str(self.manifest), "args": list(args)},
        )
        result = subprocess.run(
            command, cwd=self.task_dir, capture_output=True, text=True, timeout=timeout, check=False
        )
        if result.returncode != 0:
            raise EnvironmentError(
                str(_client.call("compose_error", {"args": list(args), "stderr": result.stderr}))
            )  # noqa: E701
        return result

    def start(self) -> EnvironmentHandle:
        if not self.manifest.is_file():
            raise EnvironmentError(f"compose manifest not found: {self.manifest}")  # noqa: E701
        self.trace.emit(
            "environment.started",
            data={"provider": "docker-compose", "manifest": str(self.manifest)},
        )
        if self.resume_existing:
            expected = self._compose("config", "--services").stdout
            existing = self._compose("ps", "--all", "--services").stdout  # noqa: E702
            _client.call("validate_resume", {"expected": expected, "existing": existing})
            self._compose("start")  # noqa: E702
        else:
            self._compose("up", "-d", "--build")  # noqa: E701
        return EnvironmentHandle(
            provider="docker-compose",
            project_name=self.project_name,
            network_name=f"{self.project_name}_default",
        )

    def stop(self, *, preserve_state: bool = False) -> None:
        plan = _client.call("stop_plan", {"preserve_state": preserve_state})
        try:
            self._compose(*plan["args"], timeout=int(plan["timeout"]))
        finally:
            self.trace.emit(
                "environment.finished",
                data={"provider": "docker-compose", "project_name": self.project_name},
            )


def build_environment(
    spec: EnvironmentSpec,
    *,
    task_dir: Path,
    run_id: str,
    trace: TraceRecorder,
    resume_existing: bool = False,
) -> EnvironmentProvider:
    if str(_client.call("provider_plan", {"provider": spec.provider})["kind"]) == "none":
        return NoneEnvironment(trace)  # noqa: E701
    return DockerComposeEnvironment(spec, task_dir, run_id, trace, resume_existing=resume_existing)
