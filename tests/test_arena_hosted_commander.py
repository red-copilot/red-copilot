"""Offline checks for the bounded Harness commander."""

from __future__ import annotations

import importlib.util
import io
import sys
import json
import urllib.error
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
COMMANDER = ROOT / "docker" / "arena-hosted" / "commander.py"


def _load():
    spec = importlib.util.spec_from_file_location("arena_hosted_commander", COMMANDER)
    assert spec is not None and spec.loader is not None
    module = importlib.util.module_from_spec(spec)
    sys.modules["arena_hosted_commander"] = module
    spec.loader.exec_module(module)
    return module


def test_redact_removes_flags_tokens_and_credentials() -> None:
    commander = _load()
    text = (
        "flag{secret_value} sk-1234567890abcdef ghp_abcdefghijklmnopqrstuvwxyz "
        "Authorization: Bearer abcdefghijklmnop api_key=supersecretvalue"
    )
    cleaned = commander.redact(text)
    for leaked in (
        "flag{secret_value}",
        "sk-1234567890abcdef",
        "ghp_abcdefghijklmnopqrstuvwxyz",
        "Bearer abcdefghijklmnop",
        "supersecretvalue",
    ):
        assert leaked not in cleaned
    assert "[redacted]" in cleaned


def test_parse_plan_keeps_only_known_codes_and_redacts_tactics() -> None:
    commander = _load()
    raw = json.dumps(
        {
            "families": [
                {
                    "name": "heap family",
                    "codes": ["c1", "missing", "c1"],
                    "tactics": "Use the leak from c1; flag{do_not_share}",
                },
                {"name": "empty", "codes": ["missing"], "tactics": "x"},
            ],
            "priority": ["c2", "missing", "c2", "c1"],
        }
    )
    plan = commander.parse_plan(raw, {"c1", "c2"})
    assert plan is not None
    assert [family.name for family in plan.families] == ["heap family"]
    assert plan.families[0].codes == ("c1",)
    assert "flag{do_not_share}" not in plan.families[0].tactics
    assert plan.priority == ("c2", "c1")


def test_parse_plan_rejects_non_json_and_empty_plans() -> None:
    commander = _load()
    assert commander.parse_plan("not json", {"c1"}) is None
    assert commander.parse_plan("", {"c1"}) is None
    assert commander.parse_plan('{"families": [], "priority": []}', {"c1"}) is None
    assert commander.parse_plan('{"families": [{"name": "x", "codes": ["nope"], "tactics": "y"}]}', {"c1"}) is None


def test_reorder_entries_puts_priority_first_and_keeps_the_rest_stable() -> None:
    commander = _load()
    entries = [{"code": "c1"}, {"code": "c2"}, {"code": "c3"}]
    assert [entry["code"] for entry in commander.reorder_entries(entries, ["c3", "c1"])] == [
        "c3",
        "c1",
        "c2",
    ]
    assert [entry["code"] for entry in commander.reorder_entries(entries, ["unknown"])] == [
        "c1",
        "c2",
        "c3",
    ]


def test_build_prompt_is_bounded_and_redacts_notes() -> None:
    commander = _load()
    prompt = commander.build_prompt(
        [{"code": "c1", "name": "Challenge", "direction": "pwn", "flags": "0/1"}],
        [("c1", "note with flag{secret}" + "x" * 5000)],
        [{"slot": 0, "code": "c1", "turns": 3}],
        note_chars=200,
    )
    assert '"code": "c1"' in prompt
    assert "flag{secret}" not in prompt
    assert "untrusted" in prompt
    assert "Do not include flags" in prompt
    assert len(prompt) < 4000


def test_build_digest_labels_untrusted_output_and_is_bounded() -> None:
    commander = _load()
    plan = commander.Plan(
        families=(commander.Family(name="heap", codes=("c1",), tactics="leak then overwrite"),),
        priority=("c1",),
    )
    digest = commander.build_digest(plan, limit=400)
    assert "untrusted model output" in digest
    assert "heap" in digest and "c1" in digest
    assert len(digest) <= 401


def test_call_model_parses_a_chat_completion(monkeypatch) -> None:
    commander = _load()
    body = json.dumps(
        {"choices": [{"message": {"content": '{"families": [], "priority": []}'}}]}
    ).encode()

    class Response(io.BytesIO):
        def __enter__(self):
            return self

        def __exit__(self, *args):
            return False

    def fake_urlopen(request, timeout):
        assert request.full_url.endswith("/chat/completions")
        assert timeout == 5
        return Response(body)

    monkeypatch.setattr(commander.urllib.request, "urlopen", fake_urlopen)
    text = commander.call_model("prompt", "http://model/v1", "key", "model", 5)
    assert text == '{"families": [], "priority": []}'


def test_call_model_reports_http_failure_without_a_body(monkeypatch) -> None:
    commander = _load()

    def fake_urlopen(request, timeout):
        raise urllib.error.HTTPError(
            request.full_url, 429, "rate limited", {}, io.BytesIO(b"secret body")
        )

    monkeypatch.setattr(commander.urllib.request, "urlopen", fake_urlopen)
    try:
        commander.call_model("prompt", "http://model/v1", "key", "model", 5)
    except commander.CommanderError as exc:
        assert "429" in str(exc)
        assert "secret body" not in str(exc)
    else:
        raise AssertionError("HTTPError did not become CommanderError")
