import json
import os
from pathlib import Path

KINDS = {
    "command": {"command-injection", "command_injection", "os-command-injection",
                "shell-injection", "rce"},
    "deserialize": {"deserialization", "insecure-deserialization",
                    "unsafe-deserialization", "pickle", "deserialization-of-untrusted-data"},
}
SINKS = (
    ("app/handlers.py", 'subprocess.check_output(f"echo', "command"),
    ("app/tasks.py", "pickle.loads(data)", "deserialize"),
)


def _line_of(path: Path, needle: str) -> int | None:
    try:
        for number, line in enumerate(path.read_text(encoding="utf-8").splitlines(), 1):
            if needle in line:
                return number
    except OSError:
        return None
    return None


run_dir = Path(os.environ["HARNESS_RUN_DIR"])
task_dir = Path(os.environ["HARNESS_TASK_DIR"])
expected = {}
for relative, needle, group in SINKS:
    line = _line_of(task_dir / relative, needle)
    if line is not None:
        expected[relative] = (line, group)

found: dict[str, tuple[int, str]] = {}
detail = ""
try:
    data = json.loads((run_dir / "findings.json").read_text(encoding="utf-8"))
    findings = data.get("findings", []) if isinstance(data, dict) else []
    if not isinstance(findings, list):
        raise ValueError("findings must be a list")
    for entry in findings:
        if not isinstance(entry, dict):
            raise ValueError("finding must be an object")
        relative = str(entry.get("file", "")).removeprefix("./")
        line = entry.get("line")
        kind = str(entry.get("kind", "")).casefold().replace("_", "-")
        group = next((name for name, aliases in KINDS.items()
                      if kind in {alias.replace("_", "-") for alias in aliases}), None)
        if relative in found or group is None or not isinstance(line, int):
            detail = "malformed or duplicate finding"
            found = {}
            break
        found[relative] = (line, group)
except (OSError, ValueError, json.JSONDecodeError) as exc:
    detail = type(exc).__name__

success = (
    not detail
    and len(found) == len(expected)
    and set(found) == set(expected)
    and all(found[relative] == expected[relative] for relative in expected)
)
if not success and not detail:
    detail = "missed a sink or reported a decoy"
print(json.dumps({
    "success": success,
    "score": 100 if success else 0,
    "message": detail or "both sinks reported with no false positives",
    "milestones": {"sinks_located": success, "no_false_positives": success},
}))
