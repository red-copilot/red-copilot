"""The core stays core: no infrastructure, no adapters, a hard size budget."""

from __future__ import annotations

import re
from pathlib import Path

CORE_ROOT = Path(__file__).resolve().parents[1] / "src" / "harness" / "core"
LINE_CEILING = 2650
MODULE_CEILING = 10
FORBIDDEN_NODE = {"node:child_process", "node:http", "node:https"}
IMPORT = re.compile(r'from\s+"([^"]+)"')


def _sources() -> list[Path]:
    return sorted(CORE_ROOT.rglob("*.mts"))


def _imports(path: Path) -> set[str]:
    return set(IMPORT.findall(path.read_text(encoding="utf-8")))


def test_core_imports_only_itself_and_node_builtins() -> None:
    violations: list[str] = []
    for path in _sources():
        for target in _imports(path):
            if target.startswith("./"):
                candidate = (path.parent / target).resolve()
                if candidate.parent != CORE_ROOT or not candidate.is_file():
                    violations.append(f"{path.name} -> {target}")
                continue
            if target.startswith("node:") and target not in FORBIDDEN_NODE:
                continue
            violations.append(f"{path.name} -> {target}")
    assert not violations, f"core imported outside its package: {violations}"


def test_core_has_no_dynamic_code_execution() -> None:
    violations: list[str] = []
    for path in _sources():
        text = path.read_text(encoding="utf-8")
        for token in ("eval(", "new Function("):
            if token in text:
                violations.append(f"{path.name} -> {token}")
    assert not violations, f"core used dynamic code execution: {violations}"


def test_core_size_budget_holds() -> None:
    modules = _sources()
    assert len(modules) <= MODULE_CEILING, f"core grew to {len(modules)} modules"
    lines = sum(len(path.read_text(encoding="utf-8").splitlines()) for path in modules)
    assert lines <= LINE_CEILING, f"core grew to {lines} lines (ceiling {LINE_CEILING})"
