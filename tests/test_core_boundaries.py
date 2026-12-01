"""The core stays core: no infrastructure, no adapters, a hard size budget."""

from __future__ import annotations

import ast
from pathlib import Path

CORE_ROOT = Path(__file__).resolve().parents[1] / "src" / "harness" / "core"
LINE_CEILING = 2000
MODULE_CEILING = 8
FORBIDDEN_EXTERNAL = {
    "docker",
    "fastapi",
    "httpx",
    "starlette",
    "subprocess",
    "tsec_benchmark",
}


def _modules() -> list[Path]:
    return sorted(CORE_ROOT.rglob("*.py"))


def _imported_modules(path: Path) -> set[str]:
    tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
    package = ("harness", "core")
    found: set[str] = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            found.update(alias.name for alias in node.names)
        elif isinstance(node, ast.ImportFrom):
            if node.level:
                base = package[: len(package) - (node.level - 1)]
                prefix = ".".join(base)
                found.add(f"{prefix}.{node.module}" if node.module else prefix)
            elif node.module:
                found.add(node.module)
    return found


def test_core_imports_only_itself_and_the_standard_library() -> None:
    violations: list[str] = []
    for path in _modules():
        for module in _imported_modules(path):
            if module == "harness" or module.startswith("harness."):
                if not (module == "harness.core" or module.startswith("harness.core.")):
                    violations.append(f"{path.name} -> {module}")
    assert not violations, f"core imported outside its package: {violations}"


def test_core_has_no_infrastructure_dependencies() -> None:
    violations: list[str] = []
    for path in _modules():
        for module in _imported_modules(path):
            if module.split(".")[0] in FORBIDDEN_EXTERNAL:
                violations.append(f"{path.name} -> {module}")
    assert not violations, f"core imported infrastructure: {violations}"


def test_core_has_no_dynamic_code_execution() -> None:
    violations: list[str] = []
    for path in _modules():
        tree = ast.parse(path.read_text(encoding="utf-8"), filename=str(path))
        for node in ast.walk(tree):
            if isinstance(node, ast.Call) and isinstance(node.func, ast.Name):
                if node.func.id in {"eval", "exec", "compile"}:
                    violations.append(f"{path.name} -> {node.func.id}")
    assert not violations, f"core used dynamic code execution: {violations}"


def test_core_size_budget_holds() -> None:
    modules = _modules()
    assert len(modules) <= MODULE_CEILING, f"core grew to {len(modules)} modules"
    lines = sum(len(path.read_text(encoding="utf-8").splitlines()) for path in modules)
    assert lines <= LINE_CEILING, f"core grew to {lines} lines (ceiling {LINE_CEILING})"
