"""Untrusted workspace adapter over the TypeScript contract engine."""

from __future__ import annotations
import logging
from pathlib import Path
from .ts_runtime import RpcClient  # noqa: E702

_ENGINE = Path(__file__).resolve().with_name("agent_workspace") / "engine.mjs"
_logger = logging.getLogger(__name__)
PRIOR_SUMMARY_NAME = "prior-summary.md"
PRIOR_NOTES_DIRNAME = "prior-notes"  # noqa: E702
MAX_PRIOR_SUMMARY_BYTES = 256 * 1024
MAX_PRIOR_NOTES_FILES = 20
MAX_PRIOR_NOTE_BYTES = 64 * 1024  # noqa: E702
_client = RpcClient(_ENGINE, label="workspace")


def _call(op: str, /, **args: object) -> object:
    return _client.call(op, args)


def create_agent_workspace(run_dir: Path) -> Path:
    return Path(str(_call("create_workspace", run_dir=str(run_dir))))


def seed_notes_from_summary(*, workspace: Path, previous_run_dir: Path) -> Path:
    return Path(
        str(
            _call(
                "seed_summary",
                workspace=str(workspace),
                previous_run_dir=str(previous_run_dir),
            )
        )
    )


def seed_notes_from_attempt(*, workspace: Path, previous_run_dir: Path) -> list[Path]:
    plan = _call(
        "seed_attempt",
        workspace=str(workspace),
        previous_run_dir=str(previous_run_dir),
    )
    if plan.get("warned"):
        _logger.warning("could not seed notes from the prior run")
    return [Path(str(item)) for item in plan.get("written", [])]


def validate_agent_task_inputs(*, task_dir: Path, verifier_entrypoint: str) -> None:
    _call(
        "validate_task_inputs",
        task_dir=str(task_dir),
        entrypoint=str(verifier_entrypoint),
    )


def prepare_agent_task_view(*, task_dir: Path, run_root: Path, verifier_entrypoint: str) -> Path:
    return Path(
        str(
            _call(
                "prepare_task_view",
                task_dir=str(task_dir),
                run_root=str(run_root),
                entrypoint=str(verifier_entrypoint),
            )
        )
    )


def prepare_agent_workspace_for_container(workspace: Path) -> tuple[int, int]:
    result = _call("prepare_workspace_for_container", workspace=str(workspace))
    return int(result[0]), int(result[1])


def sync_agent_workspace(*, run_dir: Path, workspace: Path) -> None:
    _call("sync_workspace", run_dir=str(run_dir), workspace=str(workspace))
