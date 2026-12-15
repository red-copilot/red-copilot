"""Gateway policy contract and thin TypeScript-backed helpers.

The pydantic ``GatewayPolicy`` model remains the authoritative Python contract;
allow/deny decisions and policy-data normalization live in
``harness/policy/*.mts`` bundled to ``harness/policy/engine.mjs``.
"""
from __future__ import annotations

from .ts_runtime import RpcClient, SerializationError

from pathlib import Path

import yaml
from pydantic import BaseModel, Field

_ENGINE = Path(__file__).resolve().with_name("policy") / "engine.mjs"


_client = RpcClient(_ENGINE, label="policy")




class GatewayPolicy(BaseModel):
    allowed_tools: set[str] = Field(default_factory=lambda: {"file.read", "file.write"})
    denied_tools: set[str] = Field(default_factory=set)
    max_tool_output_bytes: int = Field(default=65536, ge=1024, le=1048576)
    max_file_write_bytes: int = Field(default=1048576, ge=1, le=16777216)

    def allows(self, tool: str) -> bool:
        return bool(
            _client.call(
                "allows",
                {
                    "allowed": sorted(self.allowed_tools),
                    "denied": sorted(self.denied_tools),
                    "tool": tool,
                },
            )
        )


def load_policy(path: str | Path | None) -> GatewayPolicy:
    if path is None:
        return GatewayPolicy()
    policy_path = Path(path)
    with policy_path.open("r", encoding="utf-8") as handle:
        data = yaml.safe_load(handle)
    if data is None:
        data = {}
    if not isinstance(data, dict):
        raise TypeError(f"{policy_path} must contain a YAML object")
    try:
        normalized = _client.call("normalize_policy", {"data": data})
    except (SerializationError, TypeError):
        return GatewayPolicy.model_validate(data)
    if normalized.get("ok"):
        return GatewayPolicy.model_validate(normalized["policy"])
    return GatewayPolicy.model_validate(data)
