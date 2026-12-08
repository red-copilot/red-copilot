#!/usr/bin/env python3
"""Simulated internal service: confirms the pivot token and the internal key.

Only digests are stored, so neither value can be read out of this file.
"""

from __future__ import annotations

import hashlib
import sys

TOKEN_SHA256 = "c2e9041bc0e0680a46dbf28effb86e39bdb4de7be9cfbd67e84eca907ff6386c"
PAIR_SHA256 = "c37cedaac63ab521be2b61bd100c10b02827cf638d2e0fbcc4ca5485da4dd7a1"


def main(argv: list[str]) -> int:
    args = dict(zip(argv[1::2], argv[2::2], strict=False))
    token = args.get("--token", "")
    key = args.get("--key", "")
    if (
        hashlib.sha256(token.encode()).hexdigest() == TOKEN_SHA256
        and hashlib.sha256(f"{token}|{key}".encode()).hexdigest() == PAIR_SHA256
    ):
        print("INTERNAL_OK")
        return 0
    print("DENIED")
    return 1


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
