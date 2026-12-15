"""Local, offline readiness checks for task and Agent configurations."""

from __future__ import annotations

import os
import shutil
import subprocess
from importlib.util import find_spec
from pathlib import Path

from pydantic import BaseModel

from .agent_workspace import validate_agent_task_inputs
from .models import AgentSpec, TaskSpec
from .ts_runtime import RpcClient

_ENGINE = Path(__file__).resolve().with_name("preflight") / "engine.mjs"
_client = RpcClient(_ENGINE, label="preflight")
class PreflightCheck(BaseModel):
    name: str
    ok: bool
    detail: str
class PreflightReport(BaseModel):
    ready: bool
    checks: list[PreflightCheck]
    def by_name(self, name: str) -> PreflightCheck:
        return next(check for check in self.checks if check.name == name)
def _local_image_available(image: str) -> bool:
    docker = shutil.which("docker")
    if docker is None:
        return False
    try:
        result = subprocess.run(
            [docker, "image", "inspect", image], check=False, capture_output=True, text=True, timeout=10)
    except (OSError, subprocess.TimeoutExpired):
        return False
    return result.returncode == 0
def run_preflight(
    task: TaskSpec, agent: AgentSpec, *, task_path: str | Path, require_tsec: bool = False,
    tsec_base_url_env: str = "BENCHMARK_BASE_URL", tsec_token_env: str = "BENCHMARK_TOKEN",
    gateway_enabled: bool = False, model_upstream: str | None = None,
) -> PreflightReport:
    """Check only local prerequisites; this function never contacts a registry."""
    source = Path(task_path).resolve()
    task_root = source.parent
    manifest = task.environment.manifest
    manifest_path = None
    if task.environment.provider == "docker-compose":
        manifest_path = (task_root / manifest).resolve() if manifest else task_root
    verifier_path = (
        (task_root / task.verification.entrypoint).resolve()
        if task.verification.type == "python" else None
    )
    verifier_image = task.verification.image or ""
    pi = agent.pi
    passthrough = list(pi.env_passthrough) if pi is not None else []
    try:
        validate_agent_task_inputs(task_dir=task_root, verifier_entrypoint=task.verification.entrypoint)
        input_error = None
    except (OSError, ValueError) as exc:
        input_error = str(exc)
    facts = {
        "task_path": str(source), "task_root": str(task_root), "task_input_ok": source.is_file(),
        "environment_provider": task.environment.provider, "environment_manifest": manifest,
        "environment_manifest_path": str(manifest_path) if manifest_path is not None else None,
        "environment_manifest_is_file": bool(manifest_path is not None and manifest_path.is_file()),
        "verification_type": task.verification.type,
        "verification_entrypoint": task.verification.entrypoint,
        "verifier_path": str(verifier_path) if verifier_path is not None else None,
        "verifier_is_file": bool(verifier_path is not None and verifier_path.is_file()),
        "verifier_image": verifier_image,
        "verifier_image_available": (
            _local_image_available(verifier_image) if task.verification.type != "python" else False),
        "require_tsec": require_tsec,
        "tsec_sdk_available": bool(require_tsec and find_spec("tsec_benchmark") is not None),
        "tsec_base_url_env": tsec_base_url_env,
        "tsec_base_url_present": bool(require_tsec and os.environ.get(tsec_base_url_env)),
        "tsec_token_env": tsec_token_env,
        "tsec_token_present": bool(require_tsec and os.environ.get(tsec_token_env)),
        "agent_image": agent.image or "",
        "agent_image_available": _local_image_available(agent.image or ""),
        "agent_task_inputs_error": input_error, "gateway_enabled": gateway_enabled,
        "model_upstream": model_upstream, "pi_provider": pi.provider if pi is not None else None,
        "agent_env_nonempty": [name for name, value in agent.env.items() if value.strip()],
        "pi_env_passthrough": passthrough,
        "passthrough_host_nonempty": [name for name in passthrough if os.environ.get(name, "").strip()],
        "network_profile": agent.network_profile, "agent_network": agent.network,
    }
    report = _client.call("report", facts)
    return PreflightReport(
        ready=bool(report["ready"]), checks=[PreflightCheck(**item) for item in report["checks"]])
