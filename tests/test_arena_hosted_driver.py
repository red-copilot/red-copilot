"""Offline checks for the hosted Arena driver in docker/arena-hosted."""

from __future__ import annotations

import importlib.util
from pathlib import Path

import pytest

DRIVER = Path(__file__).resolve().parents[1] / "docker" / "arena-hosted" / "agent.py"


def _load_driver():
    spec = importlib.util.spec_from_file_location("arena_hosted_agent", DRIVER)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(module)
    return module


@pytest.fixture(scope="module")
def driver():
    return _load_driver()


def test_entries_accepts_list_and_wrapped_shapes(driver):
    item = {"unique_code": "c1"}
    assert driver._entries([item, "ignored"]) == [item]
    assert driver._entries({"items": [item]}) == [item]
    assert driver._entries({"challenges": [item]}) == [item]
    assert driver._entries({"data": [item]}) == [item]
    assert driver._entries({"results": [item]}) == [item]
    assert driver._entries({"items": None}) == []
    assert driver._entries("nope") == []


def test_challenge_accessors_handle_aliases(driver):
    assert driver._code({"unique_code": "a"}) == "a"
    assert driver._code({"uniqueCode": "b"}) == "b"
    assert driver._code({"id": "c"}) == "c"
    assert driver._code({}) == ""

    assert driver._name({"name": "N"}) == "N"
    assert driver._name({"title": "T"}) == "T"
    assert driver._name({"unique_code": "c1"}) == "c1"

    assert driver._flag_total({"flag_count": 2}) == 2
    assert driver._flag_total({"flagCount": "3"}) == 3
    assert driver._flag_total({}) == 1
    assert driver._flag_total({"flag_count": "bad"}) == 1

    assert driver._correct({"correct_flag_count": 1}) == 1
    assert driver._correct({"correctFlagCount": "2"}) == 2
    assert driver._correct({}) == 0
    assert driver._correct({"correct_flag_count": None}) == 0


def test_completed_uses_flag_or_count(driver):
    assert driver._completed({"is_completed": True}) is True
    assert driver._completed({"isCompleted": True}) is True
    assert driver._completed({"correct_flag_count": 1, "flag_count": 1}) is True
    assert driver._completed({"correct_flag_count": 0, "flag_count": 2}) is False
    assert driver._completed({}) is False


def test_parallel_is_clamped(driver, monkeypatch):
    for raw, expected in (("1", 1), ("2", 2), ("3", 3), ("9", 3), ("0", 1), ("x", 3)):
        monkeypatch.setenv("ARENA_PARALLEL", raw)
        assert driver._parallel() == expected


def test_brief_names_the_challenge_and_hides_tokens(driver):
    entry = {"unique_code": "c1", "name": "Challenge", "correct_flag_count": 0, "flag_count": 1}
    text = driver._brief(entry, {"env": {"host": "10.0.0.1"}, "token": "secret"})
    assert "`c1`" in text
    assert "10.0.0.1" in text
    assert "secret" not in text


def test_solver_url_adds_the_openapi_prefix(driver):
    expected = "http://svc:8090/openapi/v1/challenges"
    assert driver._solver_url("http://svc:8090", "/challenges") == expected
    assert driver._solver_url("http://svc:8090/", "/challenges") == expected
    assert driver._solver_url("http://svc:8090/openapi/v1", "/challenges") == expected
    assert driver._solver_url("http://svc:8090/openapi/v1/", "/challenges") == expected


def test_pi_args_disable_mcp_by_default(driver, monkeypatch):
    monkeypatch.setenv("MODEL_NAME", "m1")
    monkeypatch.delenv("ARENA_MCP_READY", raising=False)
    monkeypatch.delenv("PI_THINKING", raising=False)
    args = driver.pi_args()
    assert args[0] == "pi"
    assert "--no-mcp" in args
    tools_at = args.index("--tools")
    assert args[tools_at + 1] == driver.BASE_TOOLS
    assert not any(a.startswith("mcp__") for a in args)


def test_pi_args_enable_vshell_tools_when_bridge_is_ready(driver, monkeypatch):
    monkeypatch.setenv("MODEL_NAME", "m1")
    monkeypatch.setenv("ARENA_MCP_READY", "1")
    monkeypatch.delenv("PI_THINKING", raising=False)
    args = driver.pi_args()
    assert "--no-mcp" not in args
    tools_at = args.index("--tools")
    assert args[tools_at + 1] == (
        f"{driver.BASE_TOOLS},tool_search,mcp__vshell__*"
    )


def test_pi_args_pass_the_thinking_level(driver, monkeypatch):
    monkeypatch.setenv("MODEL_NAME", "m1")
    monkeypatch.delenv("ARENA_MCP_READY", raising=False)
    monkeypatch.setenv("PI_THINKING", "low")
    args = driver.pi_args()
    assert args[args.index("--thinking") + 1] == "low"


def test_continuation_stays_on_the_assigned_challenge(driver):
    entry = {"unique_code": "c2", "name": "Challenge 2", "flag_count": 2}
    text = driver._continuation_prompt(3, entry)
    assert "`c2`" in text
    assert "Continue turn 3" in text
    assert "0/2" in text
