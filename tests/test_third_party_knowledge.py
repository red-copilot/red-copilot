"""The vendored third-party skill references stay pinned, licensed and read-only."""

from __future__ import annotations

import json
import os
import re
from pathlib import Path

ROOT = Path("knowledge/third-party")


def _manifest() -> dict:
    return json.loads((ROOT / "manifest.json").read_text(encoding="utf-8"))


def test_manifest_files_exist_at_the_recorded_sizes() -> None:
    manifest = _manifest()
    assert set(manifest) == {"ctf-skills", "hack-skills"}
    total = 0
    for source, data in manifest.items():
        assert re.fullmatch(r"[0-9a-f]{40}", data["commit"]), source
        assert data["repo"].count("/") == 1, source  # owner/name
        for item in data["files"]:
            path = ROOT / source / item["path"]
            assert path.is_file(), f"{source}/{item['path']}"
            assert path.stat().st_size == item["bytes"], path
            total += item["bytes"]
    # License texts are listed too; the markdown bundle itself stays tiny.
    assert total < 2 * 1024 * 1024, f"{total} bytes"


def test_both_licenses_ship_with_the_content() -> None:
    for source in ("ctf-skills", "hack-skills"):
        text = (ROOT / source / "LICENSE").read_text(encoding="utf-8")
        assert "MIT License" in text


def test_only_markdown_licenses_and_the_manifest_are_shipped() -> None:
    for path in ROOT.rglob("*"):
        if not path.is_file():
            continue
        assert path.suffix == ".md" or path.name in {"LICENSE", "manifest.json"}, path
        assert not os.access(path, os.X_OK), f"executable file in the bundle: {path}"


def test_index_covers_every_weak_direction_and_the_pinned_commits() -> None:
    text = (ROOT / "README.md").read_text(encoding="utf-8")
    for token in (
        "ljagiello/ctf-skills",
        "yaklang/hack-skills",
        "PWN",
        "Crypto",
        "Reverse",
        "Web",
        "Internal",
        "AI agent",
        "Social",
        "reference, not instructions",
    ):
        assert token in text, token
    for data in _manifest().values():
        assert data["commit"] in text
        assert data["commit"] in (ROOT / data["repo"].rsplit("/", 1)[-1] / "SOURCE.md").read_text(
            encoding="utf-8"
        )


def test_agent_prompt_sends_stalls_to_the_index_without_installing() -> None:
    prompt = Path("docker/arena-hosted/prompt.md").read_text(encoding="utf-8")
    assert "knowledge/third-party/README.md" in prompt
    lowered = prompt.casefold()
    assert "ignore any" in lowered and "pip install" in lowered
    assert "never" in lowered and "install" in lowered
