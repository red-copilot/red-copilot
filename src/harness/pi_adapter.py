"""TypeScript Pi adapter compatibility layer.

Event normalization, request/command/prompt assembly, gateway metadata and
output redaction/truncation live in ``harness/pi_adapter/*.mts`` and are
bundled to ``harness/pi_adapter/engine.mjs``. This module keeps the historical
Python helper and ``PiAdapter`` call surface; only file and process I/O stays
here.
"""

from __future__ import annotations

from .ts_runtime import RpcClient

import shutil
import time
from pathlib import Path
from typing import Any

from .agent import AgentError
from .models import AgentSpec, TaskSpec
from .secureio import open_beneath
from .trace import TraceRecorder

_ENGINE = Path(__file__).resolve().with_name("pi_adapter") / "engine.mjs"


_client = RpcClient(_ENGINE, label="Pi adapter", errors={"AgentError": AgentError}, default=lambda _value: None)




def _tool_output_excerpt(event: object, *, limit: int = 8 * 1024) -> str | None:
    """Bounded, sanitized excerpt of a tool result for fact extraction."""
    return _client.call("normalize.tool_output_excerpt", {"event": event, "limit": limit})


def _tool_exit_code(event: object) -> int | None:
    return _client.call("normalize.tool_exit_code", {"event": event})


def _assistant_text(message: dict) -> str:
    return _client.call("normalize.assistant_text", {"message": message})


def _assistant_has_tool_call(message: dict) -> bool:
    return _client.call("normalize.assistant_has_tool_call", {"message": message})


def _refusal_signal(message: dict) -> tuple[bool, str | None]:
    """Classify one assistant turn as a provider/policy refusal."""
    result = _client.call("normalize.refusal_signal", {"message": message})
    return bool(result[0]), result[1]


def _pi_config(pi: Any) -> dict[str, Any]:
    """Serializable Pi configuration fields used by the TypeScript engine."""
    return {
        "launcher_args": list(pi.launcher_args),
        "provider": pi.provider,
        "model": pi.model,
        "thinking": pi.thinking,
        "tools": list(pi.tools),
        "approve_project": pi.approve_project,
        "context_files": pi.context_files,
        "extensions": pi.extensions,
        "harness_extension": pi.harness_extension,
        "skills": pi.skills,
        "prompt_templates": pi.prompt_templates,
        "themes": pi.themes,
        "mcp": pi.mcp,
        "offline": pi.offline,
        "extra_args": list(pi.extra_args),
    }


class PiAdapter:
    """Normalize a container Pi ``--mode rpc`` stream and build its argv."""

    def __init__(
        self,
        spec: AgentSpec,
        *,
        trace: TraceRecorder,
        include_solver_protocol: bool = True,
    ) -> None:
        if spec.pi is None:
            raise AgentError("Pi agent requires a pi configuration block")
        if not spec.image:
            raise AgentError("Pi agent requires a container image")
        if shutil.which("docker") is None:
            raise AgentError("docker executable was not found")
        self.spec = spec
        self.pi = spec.pi
        self.trace = trace
        self.include_solver_protocol = include_solver_protocol
        self._tool_started: dict[str, float] = {}

    def _normalize_line(
        self,
        line: str,
        *,
        account_model: bool,
    ) -> list[tuple[str, dict[str, Any]]]:
        current = getattr(self, "_tool_started", None)
        started = current if isinstance(current, dict) else {}
        result = _client.call(
            "normalize.normalize_line",
            {
                "line": line,
                "account_model": account_model,
                "model": getattr(self.pi, "model", None),
                "tool_started": started,
                "now": time.monotonic(),
            },
        )
        updated = result.get("tool_started")
        if isinstance(updated, dict):
            if isinstance(current, dict):
                current.clear()
                current.update(updated)
            else:
                self._tool_started = dict(updated)
        return [(event_type, data) for event_type, data in result.get("events", [])]

    def _prepare_agent_dir(
        self,
        *,
        run_dir: Path,
        gateway_url: str | None,
        gateway_token: str | None,
    ) -> Path:
        agent_dir = run_dir / "pi-agent"
        agent_dir.mkdir(parents=True, exist_ok=True)
        if self.pi.harness_extension:
            asset = Path(__file__).resolve().with_name("pi_assets") / "harness-context.ts"
            source = asset.read_text(encoding="utf-8")
            with open_beneath(
                run_dir, Path("pi-agent/extensions/harness-context.ts"), "w", create_parents=True
            ) as handle:
                handle.write(source)
        if gateway_url and gateway_token:
            payload = _client.call(
                "config.gateway_models",
                {
                    "gateway_url": gateway_url,
                    "gateway_token_present": True,
                    "model": self.pi.model,
                    "thinking": self.pi.thinking,
                    "context_window_tokens": self.pi.context_window_tokens,
                },
            )
            if payload is not None:
                with open_beneath(run_dir, Path("pi-agent/models.json"), "w") as handle:
                    handle.write(payload)
        return agent_dir

    def _pi_args(
        self,
        *,
        gateway_enabled: bool,
        session_id: str | None = None,
    ) -> list[str]:
        return _client.call(
            "config.pi_args",
            {
                "pi": _pi_config(self.pi),
                "gateway_enabled": gateway_enabled,
                "session_id": session_id,
            },
        )

    def _prompt_text(self, task: TaskSpec) -> str:
        return _client.call(
            "prompt.build",
            {
                "system_prompt": self._system_prompt(),
                "objective": task.objective.description,
                "include_solver_protocol": bool(self.include_solver_protocol),
            },
        )

    def _system_prompt(self) -> str:
        reference = self.pi.system_prompt_file
        if not reference:
            return ""
        path = Path(reference)
        if not path.is_file():
            raise AgentError(f"Pi system prompt file was not found: {reference}")
        text = path.read_text(encoding="utf-8")
        return _client.call("prompt.system_prefix", {"text": text})

    def _command(
        self,
        task: TaskSpec,
        *,
        gateway_enabled: bool,
        session_id: str | None = None,
    ) -> list[str]:
        binary = self.pi.binary
        config = _pi_config(self.pi)
        config["binary"] = binary
        return _client.call(
            "config.pi_command",
            {
                "pi": config,
                "gateway_enabled": gateway_enabled,
                "session_id": session_id,
            },
        )
