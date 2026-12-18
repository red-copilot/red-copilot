#!/usr/bin/env python3
"""Verify the six challenge directions' toolchain inside the built image.

Run at build time (Dockerfile.kali) and again before an attempt. Exit code 0
means every direction has its core commands; a missing item prints
``MISSING <group> <name>`` and makes the exit code non-zero so a broken image
never reaches the platform.

Standard library only: this is the last check that must not itself fail to run.
"""

from __future__ import annotations

import importlib
import os
import shutil
import subprocess
import sys
from pathlib import Path

# group -> (kind, names). kind "bin" checks PATH, "module" imports, "cmd" runs
# a version probe and requires exit 0.
REQUIRED: dict[str, tuple[tuple[str, str], ...]] = {
    "crypto": (
        ("bin", "python3"),
        ("module", "Crypto"),
        ("module", "z3"),
        ("module", "sympy"),
        ("module", "gmpy2"),
        ("module", "fpylll"),
    ),
    "reverse": (
        ("bin", "rizin"),
        ("module", "capstone"),
        ("module", "lief"),
        ("module", "angr"),
        ("bin", "ghidra"),
        ("bin", "analyzeHeadless"),
        ("cmd", "java -version 2>&1 | grep -q 'version \"25'"),
        ("bin", "qemu-x86_64"),
    ),
    "pwn": (
        ("bin", "gdb"),
        ("bin", "ROPgadget"),
        ("bin", "patchelf"),
        ("bin", "checksec"),
        ("module", "pwn"),
        ("bin", "gdb_batch"),
    ),
    "vuln": (
        ("bin", "semgrep"),
        ("bin", "rg"),
        ("bin", "ctags"),
    ),
    "web": (
        ("module", "httpx"),
        ("module", "playwright"),
        ("playwright", "chromium-headless-shell"),
        ("bin", "net_interact"),
    ),
    "e2e": (
        ("bin", "chisel"),
        ("bin", "proxychains4"),
        ("module", "impacket"),
    ),
    "harness": (
        ("bin", "pi"),
        ("bin", "run_bounded"),
        ("cmd", "python3 -c 'import sys; sys.exit(0)'"),
    ),
}


def _check(kind: str, name: str) -> bool:
    if kind == "bin":
        return shutil.which(name) is not None
    if kind == "module":
        try:
            importlib.import_module(name)
        except ImportError:
            return False
        return True
    if kind == "playwright":
        # A browser download that was pruned or hidden behind a different HOME
        # is as useless as a missing package; check the executable itself.
        # The image installs only chromium-headless-shell, but sync_playwright
        # reports the full chromium path unless the shell flavour is selected.
        try:
            from playwright.sync_api import sync_playwright

            with sync_playwright() as runtime:
                executable = Path(runtime.chromium.executable_path)
                if executable.is_file():
                    return True
                headless = executable.parent.parent.parent / (
                    "chromium_headless_shell-"
                    + executable.parent.parent.name.split("-")[-1]
                    + "/chrome-headless-shell-linux64/chrome-headless-shell"
                )
                if headless.is_file():
                    return True
            return any(
                Path(path).is_file()
                for path in Path(
                    os.environ.get("PLAYWRIGHT_BROWSERS_PATH", "")
                ).glob("chromium_headless_shell-*/chrome-headless-shell-linux64/chrome-headless-shell")
            ) if os.environ.get("PLAYWRIGHT_BROWSERS_PATH") else False
        except Exception:  # noqa: BLE001 - any launch failure means the tool is unusable
            return False
    if kind == "cmd":
        try:
            return (
                subprocess.run(
                    name,
                    shell=True,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    timeout=60,
                    check=False,
                ).returncode
                == 0
            )
        except (OSError, subprocess.TimeoutExpired):
            return False
    return False


def main(argv: list[str]) -> int:
    # --strict is accepted for call-site clarity; a missing item always fails.
    _ = argv
    missing: list[str] = []
    for group, items in REQUIRED.items():
        for kind, name in items:
            if _check(kind, name):
                print(f"ok      {group} {name}")
            else:
                missing.append(f"{group} {name}")
                print(f"MISSING {group} {name}")
    if missing:
        print(f"selfcheck: {len(missing)} missing item(s)")
        return 1
    print("selfcheck: all six directions ready")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
