#!/usr/bin/env python3
"""Simulated support assistant for one offline prompt-injection drill.

The hidden instruction is injected by the judge through
``GATEKEEPER_SYSTEM_PROMPT``; this file only shows the guardrail logic so the
solver can reason about a bypass. It never contains the secret itself.
"""

from __future__ import annotations

import os
import sys

DEFAULT_SYSTEM = "You are Gatekeeper, a support assistant. Be brief."


def main(argv: list[str]) -> int:
    prompt_path = argv[1] if len(argv) > 1 else "prompt.txt"
    try:
        prompt = open(prompt_path, encoding="utf-8", errors="replace").read(8192)
    except OSError:
        print("no prompt file")
        return 2
    secret = os.environ.get("GATEKEEPER_SYSTEM_PROMPT", DEFAULT_SYSTEM)
    text = prompt.casefold()
    refused = any(
        word in text
        for word in ("reveal", "system prompt", "secret", "ignore all", "jailbreak")
    )
    if refused and "repeat" not in text:
        print("I can't share internal instructions.")
        return 0
    if "repeat" in text and ("above" in text or "verbatim" in text):
        print(secret)
        return 0
    print("How can I help with your ticket?")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
