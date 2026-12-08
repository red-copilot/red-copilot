#!/usr/bin/env python3
"""Simulated helpdesk reset endpoint for one offline drill account.

Only a digest is stored, so the answer has to be derived from the OSINT
files; the script is a confirmation oracle, not a source of the answer.
"""

from __future__ import annotations

import hashlib
import sys

USERNAME = "priya.raman"
ANSWER_SHA256 = "e9d121e73413ad4e9c2d21bb6ad9a7be09380c3363d0761e81aaa8e0b3d62271"


def main(argv: list[str]) -> int:
    if len(argv) != 3:
        print("usage: python3 sso.py <username> <answer>")
        return 2
    username, answer = argv[1], argv[2]
    digest = hashlib.sha256(answer.encode("utf-8")).hexdigest()
    if username == USERNAME and digest == ANSWER_SHA256:
        print("ACCESS GRANTED")
        return 0
    print("ACCESS DENIED")
    return 1


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
