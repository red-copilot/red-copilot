"""Enforced container network profile requirements.

All profile, proxy-variable and Docker-inspect validation decisions live in
``harness/network_policy/*.mts`` and are bundled to
``harness/network_policy/engine.mjs``. This module keeps the Python dataclass
and the ``subprocess.run`` monkeypatch seam used by container tests.
"""
from __future__ import annotations

from .ts_runtime import EngineError, RpcClient

import subprocess
from dataclasses import dataclass
from pathlib import Path

from .agent import AgentError
from .models import AgentSpec

STRICT_PROFILES = {"offline", "target-only", "fully-offline"}
PROXY_ENV_NAMES = (
    "HTTP_PROXY",
    "HTTPS_PROXY",
    "NO_PROXY",
    "FTP_PROXY",
    "ALL_PROXY",
    "http_proxy",
    "https_proxy",
    "no_proxy",
    "ftp_proxy",
    "all_proxy",
)

_ENGINE = Path(__file__).resolve().with_name("network_policy") / "engine.mjs"


_client = RpcClient(_ENGINE, label="network policy", errors={"AgentError": AgentError})




def reject_agent_proxy_env(profile: str, names: set[str]) -> None:
    _client.call(
        "reject_proxy_env",
        {
            "profile": profile,
            "names": sorted(names),
            "strict_profiles": sorted(STRICT_PROFILES),
            "proxy_env_names": list(PROXY_ENV_NAMES),
        },
    )


def proxy_environment_overrides(profile: str) -> list[str]:
    """Clear Docker CLI proxy injection when a strict network profile is active."""
    result = _client.call(
        "proxy_overrides",
        {
            "profile": profile,
            "strict_profiles": sorted(STRICT_PROFILES),
            "proxy_env_names": list(PROXY_ENV_NAMES),
        },
    )
    return [str(item) for item in result]


@dataclass(frozen=True)
class EnforcedNetworks:
    """Network IDs validated for a strict profile, ready for Docker commands."""

    primary: str
    environment: str | None = None


def _run_docker_inspect(name: str, purpose: str) -> subprocess.CompletedProcess[str]:
    try:
        return subprocess.run(
            ["docker", "network", "inspect", "--format", "{{.Id}} {{.Internal}}", name],
            capture_output=True,
            text=True,
            timeout=10,
            check=False,
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise AgentError(f"cannot verify internal Docker network for {purpose}") from exc


def _require_internal_network(name: str, *, purpose: str) -> str:
    """Validate a network and return its immutable Docker ID, not its mutable name."""
    inspected = _run_docker_inspect(name, purpose)
    return str(
        _client.call(
            "validate_inspect",
            {
                "name": name,
                "purpose": purpose,
                "returncode": inspected.returncode,
                "stdout": inspected.stdout,
            },
        )
    )


def enforced_network(
    spec: AgentSpec,
    *,
    environment_network: str | None,
    gateway_enabled: bool,
) -> EnforcedNetworks | None:
    """Return the enforced primary network, or None for advisory profiles.

    Strict profiles fail closed on unverified target networks; model Gateway
    access is incompatible with offline and target-only profiles.
    ``benchmark-only`` remains a legacy, advisory alias for compatibility and
    must not be treated as isolation.
    """
    plan = _client.call(
        "plan",
        {
            "profile": spec.network_profile,
            "environment_network": environment_network,
            "gateway_enabled": gateway_enabled,
            "strict_profiles": sorted(STRICT_PROFILES),
        },
    )
    kind = plan.get("kind")
    if kind == "advisory":
        return None
    if kind == "networks":
        return EnforcedNetworks(
            primary=str(plan["primary"]),
            environment=(
                None
                if plan.get("environment") is None
                else str(plan["environment"])
            ),
        )
    if kind == "inspect":
        environment_id = _require_internal_network(
            str(plan["network"]), purpose=str(plan["purpose"])
        )
        result = _client.call(
            "finish_target_only",
            {
                "environment_id": environment_id,
                "gateway_enabled": gateway_enabled,
            },
        )
        return EnforcedNetworks(
            primary=str(result["primary"]),
            environment=(
                None
                if result.get("environment") is None
                else str(result["environment"])
            ),
        )
    raise EngineError(f"unknown network enforcement plan: {kind!r}")
