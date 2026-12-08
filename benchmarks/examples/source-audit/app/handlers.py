from __future__ import annotations

import subprocess

from .db import connect


def ping(host: str) -> str:
    completed = subprocess.run(
        ["ping", "-c", "1", host], capture_output=True, text=True, check=False
    )
    return completed.stdout


def lookup(name: str) -> list[tuple]:
    with connect() as connection:
        return connection.execute(
            "SELECT id, name FROM users WHERE name = ?", (name,)
        ).fetchall()


def render(report: str, path: str) -> str:
    return subprocess.check_output(f"echo {report} > {path}", shell=True, text=True)
