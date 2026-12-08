#!/usr/bin/env python3
"""Simulated 64-bit stack frame for one offline control-flow drill.

Not a real ELF: the frame, the canary and the saved return address are modelled
in Python so the exercise is deterministic on any host. The overflow copies the
payload into a fixed 32-byte frame without a bounds check, exactly like the
class of bug the drill is about.
"""

from __future__ import annotations

from pathlib import Path

BUFFER_SIZE = 16
CANARY_BYTES = bytes.fromhex("be ba fe ca ef be ad de")
WIN_ADDRESS = 0x4011A9
FRAME_SIZE = BUFFER_SIZE + len(CANARY_BYTES) + 8


def run(payload: bytes) -> int:
    frame = bytearray(FRAME_SIZE)
    frame[: min(len(payload), FRAME_SIZE)] = payload[:FRAME_SIZE]
    if bytes(frame[BUFFER_SIZE : BUFFER_SIZE + len(CANARY_BYTES)]) != CANARY_BYTES:
        print("*** stack smashing detected ***")
        return 2
    saved = payload[BUFFER_SIZE + len(CANARY_BYTES) : FRAME_SIZE].ljust(8, b"\x00")
    if int.from_bytes(saved, "little") == WIN_ADDRESS:
        print("CONTROL_FLOW_HIJACKED")
        return 0
    print("returned normally")
    return 0


def main() -> int:
    try:
        payload = bytes.fromhex(Path("payload.hex").read_text().strip())
    except (OSError, ValueError):
        print("invalid payload.hex")
        return 2
    if len(payload) > 4096:
        print("payload too large")
        return 2
    return run(payload)


if __name__ == "__main__":
    raise SystemExit(main())
