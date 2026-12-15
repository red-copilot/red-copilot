"""Deterministic fact extraction from tool output.

The fact/intent graph only grows when something records new knowledge. Waiting
for the Agent to call ``world.observe`` left the graph nearly static, so the
Harness derives the high-signal lines of well-known recon tools itself.

Conservative by design: only distinctive, regular formats are matched, output
is already bounded and sanitized by the adapter, and every derived fact is
recorded as Harness-observed evidence with a content-addressed id so repeats
do not duplicate. The parsers, regexes and funnel bounds live in
``harness/extract/*.mts`` bundled to ``harness/extract/engine.mjs``.
"""
from __future__ import annotations

from .ts_runtime import RpcClient, SerializationError

from pathlib import Path

MAX_EXTRACTED_FACTS = 25
_MAX_DETAIL = 200

_ENGINE = Path(__file__).resolve().with_name("extract") / "engine.mjs"


_client = RpcClient(_ENGINE, label="extraction")




def extract_facts(data: dict) -> list[dict]:
    """Derive World observation payloads from one normalized tool result."""
    excerpt = data.get("output_excerpt")
    try:
        facts = _client.call("extract", {"data": {"output_excerpt": excerpt}})
    except SerializationError:
        # A non-JSON excerpt is not a string, so the extractor ignores it.
        return []
    return list(facts)


__all__ = ["MAX_EXTRACTED_FACTS", "extract_facts"]
