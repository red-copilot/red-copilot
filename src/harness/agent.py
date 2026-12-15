"""Compatibility adapter over the TypeScript agent contract engine."""

from __future__ import annotations

from .ts_runtime import RpcClient

import os
from collections.abc import Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import Any

from .agent_workspace import (
    prepare_agent_task_view,
    prepare_agent_workspace_for_container,
)
from .budget import UsageMetrics
from .models import AgentSpec, TaskSpec
from .trace import TraceRecorder

_ENGINE = Path(__file__).resolve().with_name("agent") / "engine.mjs"


class AgentError(RuntimeError):
    pass


_client = RpcClient(
    _ENGINE, label="agent", errors={"AgentError": AgentError}
)


def _call(op: str, args: dict[str, Any] | None = None) -> Any:
    return _client.call(op, args)


# Agent-authored typed solver events (``action.intent``, ``world.observe``, ...).
AGENT_EVENT_FILE = "agent.events.jsonl"
# Competing sessions share one findings file across containers. The host-side
# layout lives in ``harness.runtime.executors``; this is the container contract.
SHARED_FINDINGS_CONTAINER_DIR = "/run/harness-shared"
SHARED_FINDINGS_CONTAINER_FILE = f"{SHARED_FINDINGS_CONTAINER_DIR}/shared-findings.md"


def task_environment(
    task: TaskSpec,
    *,
    task_dir: Path | str,
    run_dir: Path | str,
    environment_project: str | None,
    seed: int,
    network_profile: str,
    knowledge_dirs: Sequence[str] = (),
    shared_findings_file: str | None = None,
) -> dict[str, str]:
    """Canonical ``HARNESS_*`` task contract for the container Pi Agent."""

    result = _call("task_environment", {
        "task_id": task.id,
        "objective": task.objective.description,
        "task_dir": str(task_dir),
        "run_dir": str(Path(run_dir)),
        "environment_project": environment_project,
        "seed": seed,
        "network_profile": network_profile,
        "knowledge_dirs": list(knowledge_dirs),
        "shared_findings_file": shared_findings_file,
    })
    return {str(key): str(value) for key, value in result.items()}


def plan_knowledge_mounts(
    roots: Sequence[str],
    *,
    container_root: str = "/knowledge",
) -> list[tuple[Path, str]]:
    """Map declared knowledge roots onto read-only container mount points.

    Fail closed: a declared root that is not a readable directory aborts the run
    instead of silently starting an Agent with no knowledge.
    """

    mounts = _call("plan_knowledge_mounts", {
        "roots": list(roots), "container_root": container_root,
    })
    return [(Path(entry), str(container_path)) for entry, container_path in mounts]


def gateway_environment(gateway_url: str, gateway_token: str) -> dict[str, str]:
    """Environment that routes an Agent's model traffic through the Harness Gateway."""

    result = _call("gateway_environment", {
        "gateway_url": gateway_url, "gateway_token": gateway_token,
    })
    return {str(key): str(value) for key, value in result.items()}


@dataclass(frozen=True)
class ContainerLimits:
    """Docker resource limits shared by every container the Harness launches."""

    pids: int = 256
    memory: str = "2g"
    cpus: str = "2"
    tmpfs: tuple[str, ...] = ("/tmp:rw,nosuid,nodev,size=256m",)


DEFAULT_CONTAINER_LIMITS = ContainerLimits()


def build_container_command(
    *,
    spec: AgentSpec,
    task: TaskSpec,
    task_dir: Path,
    run_dir: Path,
    container_name: str,
    network: str,
    environment_project: str | None,
    seed: int,
    gateway_url: str | None,
    gateway_token: str | None,
    host_gateway: bool,
    image_command: Sequence[str],
    agent_task_dir: Path | None = None,
    shared_findings_dir: Path | None = None,
    extra_mounts: Sequence[tuple[Path, str]] = (),
    workdir: str = "/task",
    limits: ContainerLimits = DEFAULT_CONTAINER_LIMITS,
    reserved_env_names: frozenset[str] | None = None,
    extra_cap_add: Sequence[str] = (),
    extra_env: dict[str, str] | None = None,
    env_passthrough: Sequence[str] = (),
    interactive: bool = False,
) -> list[str]:
    """Build the hardened Docker command for the container Pi Agent."""

    reserved = frozenset(spec.env) if reserved_env_names is None else reserved_env_names
    _call("validate_container_request", {
        "reserved": list(reserved), "network_profile": spec.network_profile,
    })
    agent_task_dir = agent_task_dir or prepare_agent_task_view(
        task_dir=task_dir, run_root=run_dir.parent,
        verifier_entrypoint=task.verification.entrypoint,
    )
    container_uid, container_gid = prepare_agent_workspace_for_container(run_dir)
    available = {key: os.environ[key] for key in env_passthrough if key in os.environ}
    result = _call("build_container_command", {
        "task_id": task.id,
        "objective": task.objective.description,
        "agent_task_dir": str(agent_task_dir),
        "run_dir": str(run_dir),
        "container_name": container_name,
        "network": network,
        "user": f"{container_uid}:{container_gid}",
        "runtime": spec.runtime,
        "network_profile": spec.network_profile,
        "environment_project": environment_project,
        "seed": seed,
        "gateway_url": gateway_url,
        "gateway_token": gateway_token,
        "host_gateway": host_gateway,
        "spec_env": [[key, value] for key, value in spec.env.items()],
        "knowledge": list(spec.knowledge),
        "extra_mounts": [
            [str(Path(host)), str(target)] for host, target in extra_mounts
        ],
        "shared_findings_dir": (
            None if shared_findings_dir is None else str(Path(shared_findings_dir))
        ),
        "workdir": workdir,
        "limits": {
            "pids": limits.pids, "memory": limits.memory,
            "cpus": limits.cpus, "tmpfs": list(limits.tmpfs),
        },
        "extra_cap_add": list(extra_cap_add),
        "extra_env": None if not extra_env else [list(item) for item in extra_env.items()],
        "env_passthrough": list(env_passthrough),
        "os_env": available,
        "interactive": interactive,
        "image_command": list(image_command),
    })
    if result["shared_findings_dir"] is not None and shared_findings_dir is not None:
        prepare_agent_workspace_for_container(Path(shared_findings_dir))
    return [str(part) for part in result["command"]]


@dataclass
class AgentResult:
    returncode: int
    timed_out: bool
    budget_exceeded: str | None
    stdout: str
    stderr: str
    metrics: UsageMetrics


@dataclass(frozen=True)
class AgentRunContext:
    """The single typed parameter object for the Pi RPC session path."""

    task: TaskSpec
    task_dir: Path
    run_dir: Path
    environment_project: str | None = None
    environment_network: str | None = None
    seed: int = 0
    agent_task_dir: Path | None = None
    gateway_url: str | None = None
    gateway_token: str | None = None
    gateway_usage_path: Path | str | None = None
    resume_gateway_event_offset: int = 0
    resume_session_id: str | None = None
    cancel_path: Path | None = None
    # Competing sessions share one agent-authored findings directory; it is the
    # only container-writable path besides the session workspace.
    shared_findings_dir: Path | None = None

    @property
    def gateway_enabled(self) -> bool:
        return bool(self.gateway_url and self.gateway_token)


# Root with every capability dropped cannot write a workspace it does not own
# (no CAP_DAC_OVERRIDE), so these two are the Agent-container baseline; declared
# capabilities such as NET_RAW add on top.
ROOT_AGENT_CAPABILITIES = ("DAC_OVERRIDE", "FOWNER")


def hardened_docker_flags(
    *,
    pids_limit: int,
    memory: str,
    cpus: str,
    tmpfs: Sequence[str] = (),
) -> list[str]:
    """Shared hardening prefix for every container the Harness launches."""

    flags = _call("hardened_docker_flags", {
        "pids_limit": pids_limit, "memory": memory, "cpus": cpus, "tmpfs": list(tmpfs),
    })
    return [str(flag) for flag in flags]


def build_agent_adapter(spec: AgentSpec, *, trace: TraceRecorder):
    from .pi_container import ContainerPiAdapter

    return ContainerPiAdapter(spec, trace=trace)
