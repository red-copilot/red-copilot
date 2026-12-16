"""Untrusted workspace adapter over the TypeScript contract engine."""

from __future__ import annotations
import hashlib
import logging
import os
import shutil
import tempfile  # noqa: E702
from pathlib import Path
from typing import Any
from uuid import uuid4  # noqa: E702
from .secureio import open_beneath, open_directory_beneath
from .ts_runtime import RpcClient  # noqa: E702

_ENGINE = Path(__file__).resolve().with_name("agent_workspace") / "engine.mjs"
_logger = logging.getLogger(__name__)
_HARNESS_VIEWS = ("world.context.txt", "progress.json")
_CONTAINER_UID = 0
_CONTAINER_GID = 0  # noqa: E702
PRIOR_SUMMARY_NAME = "prior-summary.md"
PRIOR_NOTES_DIRNAME = "prior-notes"  # noqa: E702
MAX_PRIOR_SUMMARY_BYTES = 256 * 1024
MAX_PRIOR_NOTES_FILES = 20
MAX_PRIOR_NOTE_BYTES = 64 * 1024  # noqa: E702
_client = RpcClient(_ENGINE, label="workspace")
_call = _client.call  # noqa: E702


def create_agent_workspace(run_dir: Path) -> Path:
    plan = _call("create_workspace_plan", {"run_dir": str(run_dir)})
    workspace, mode = Path(str(plan["workspace"])), int(plan["mode"])  # noqa: E702
    workspace.mkdir(mode=mode)
    Path(str(plan["notes"])).mkdir(mode=mode, exist_ok=True)
    return workspace  # noqa: E702


def _read_seed(root: Path, relative: Path, limit: int) -> str:
    with open_beneath(root, relative, "rb") as handle:
        data = handle.read(limit + 1)  # noqa: E701
    _call(
        "validate_seed_bytes",
        {"length": len(data), "limit": limit, "relative": relative.as_posix()},
    )
    return data.decode("utf-8", errors="replace")


def _write_seed(workspace: Path, relative: Path, text: str) -> Path:
    with open_directory_beneath(workspace, relative.parent, create=True) as directory_fd:
        temporary = str(_call("seed_temporary_name", {"token": uuid4().hex}))
        descriptor = os.open(
            temporary,
            os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_CLOEXEC,
            0o600,
            dir_fd=directory_fd,
        )
        try:
            with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
                handle.write(text)
                handle.flush()
                os.fsync(handle.fileno())  # noqa: E701, E702
            os.replace(temporary, relative.name, src_dir_fd=directory_fd, dst_dir_fd=directory_fd)
        except BaseException:
            os.unlink(temporary, dir_fd=directory_fd)
            raise  # noqa: E702
    return workspace / relative


def seed_notes_from_summary(*, workspace: Path, previous_run_dir: Path) -> Path:
    plan = _call("seed_summary_plan", {"previous_run_dir": str(previous_run_dir)})
    for source in plan["sources"]:
        try:
            text = _read_seed(previous_run_dir, Path(str(source)), int(plan["limit"]))  # noqa: E701
        except FileNotFoundError:
            continue  # noqa: E701
        return _write_seed(workspace, Path(str(plan["destination"])), text)
    raise ValueError(str(plan["error"]))


def seed_notes_from_attempt(*, workspace: Path, previous_run_dir: Path) -> list[Path]:
    written: list[Path] = []
    try:
        written.append(
            seed_notes_from_summary(workspace=workspace, previous_run_dir=previous_run_dir)
        )  # noqa: E701
    except (ValueError, OSError):
        _logger.warning("could not seed notes from the prior run")  # noqa: E701
    plan = _call("seed_attempt_plan", {})
    names: list[str] = []  # noqa: E702
    for source_value in plan["note_sources"]:
        source = Path(str(source_value))
        try:
            with open_directory_beneath(previous_run_dir, source) as directory_fd:
                names = os.listdir(directory_fd)  # noqa: E701
        except OSError:
            continue  # noqa: E701
        break
    else:
        return written  # noqa: E701
    copied = 0
    for name in _call("organize_seed_note_names", {"names": names}):
        target = _call(
            "seed_note_target",
            {
                "destination_dir": str(plan["destination_dir"]),
                "index": copied,
                "max_files": int(plan["max_files"]),
                "name": str(name),
            },
        )
        if target is None:
            break  # noqa: E701
        try:
            text = _read_seed(previous_run_dir, source / str(name), int(plan["max_note_bytes"]))
            written.append(_write_seed(workspace, Path(str(target)), text))  # noqa: E701, E702
        except (ValueError, OSError):
            continue  # noqa: E701
        copied += 1
    return written


def validate_agent_task_inputs(*, task_dir: Path, verifier_entrypoint: str) -> None:
    paths = _call(
        "validate_agent_task_paths",
        {"task_dir": str(task_dir), "entrypoint": str(verifier_entrypoint)},
    )
    _tree_manifest(Path(str(paths["source"])))


def _reject_symlinked_verifier_path(root: Path, entrypoint: Path) -> None:
    _call("reject_symlinked_verifier_path", {"source": str(root), "entrypoint": str(entrypoint)})


def _stat_id(info: os.stat_result) -> dict[str, str]:
    return {"ino": str(info.st_ino), "size": str(info.st_size), "mtime_ns": str(info.st_mtime_ns)}


def _pairs(manifest: dict[str, tuple[int, str]]) -> list[list[Any]]:
    return [[rel, int(size), str(digest)] for rel, (size, digest) in manifest.items()]


def _tree_manifest(
    root: Path, *, exclude_subtree: Path | None = None
) -> dict[str, tuple[int, str]]:
    plan = _call(
        "plan_tree_manifest",
        {
            "root": str(root),
            "exclude_subtree": None if exclude_subtree is None else exclude_subtree.as_posix(),
        },
    )
    chunk_bytes, entries = int(plan["chunk_bytes"]), []  # noqa: E702
    for item in plan["files"]:
        relative = str(item["relative"])
        digest = hashlib.sha256()  # noqa: E702
        try:
            with open_beneath(root, Path(relative), "rb") as stream:
                for chunk in iter(lambda: stream.read(chunk_bytes), b""):
                    digest.update(chunk)  # noqa: E701
            after = (root / relative).stat(follow_symlinks=False)
        except OSError as exc:
            raise ValueError("task input view contains an unsafe file") from exc  # noqa: E701
        entries.append(
            {"relative": relative, "digest": digest.hexdigest(), "after": _stat_id(after)}
        )
    pairs = _call("finalize_tree_manifest", {"plan": plan, "entries": entries})
    return {str(rel): (int(size), str(digest)) for rel, size, digest in pairs}


def _verify_manifest_match(
    expected: dict[str, tuple[int, str]], actual: dict[str, tuple[int, str]]
) -> None:
    _call("verify_task_view_manifest", {"expected": _pairs(expected), "actual": _pairs(actual)})


def prepare_agent_task_view(*, task_dir: Path, run_root: Path, verifier_entrypoint: str) -> Path:
    task_paths = _call(
        "validate_agent_task_paths",
        {"task_dir": str(task_dir), "entrypoint": str(verifier_entrypoint)},
    )
    source, excluded = Path(str(task_paths["source"])), str(task_paths["entrypoint"])
    run_root.mkdir(parents=True, exist_ok=True, mode=0o700)
    path_plan = _call("plan_task_view_paths", {"source": str(source), "run_root": str(run_root)})
    destination = Path(str(path_plan["destination"]))
    exclude_value = path_plan["exclude_subtree"]  # noqa: E702
    source_manifest = _tree_manifest(
        source, exclude_subtree=None if exclude_value is None else Path(str(exclude_value))
    )
    source_manifest.pop(excluded, None)
    if _call("inspect_task_view_destination", {"path": str(destination)}) == "directory":
        _verify_manifest_match(source_manifest, _tree_manifest(destination))
        return destination  # noqa: E701, E702
    copy_plan = _call("plan_task_copy", {"manifest": _pairs(source_manifest)})
    stage = Path(tempfile.mkdtemp(prefix=str(copy_plan["stage_prefix"]), dir=run_root))
    file_mode, dir_mode = int(copy_plan["file_mode"]), int(copy_plan["dir_mode"])
    chunk_bytes, max_bytes = int(copy_plan["chunk_bytes"]), int(copy_plan["max_bytes"])
    total_bytes = 0  # noqa: E702
    try:
        for relative, expected_size, expected_hash in copy_plan["entries"]:
            source_file, target_file = source / str(relative), stage / str(relative)
            target_file.parent.mkdir(parents=True, exist_ok=True)
            digest, copied = hashlib.sha256(), 0
            before = source_file.stat(follow_symlinks=False)  # noqa: E702
            with (
                open_beneath(source, Path(str(relative)), "rb") as input_stream,
                target_file.open("xb") as output_stream,
            ):
                for chunk in iter(lambda: input_stream.read(chunk_bytes), b""):
                    copied += len(chunk)
                    total_bytes += len(chunk)  # noqa: E702
                    if total_bytes > max_bytes:
                        raise ValueError(str(copy_plan["size_error"]))  # noqa: E701
                    digest.update(chunk)
                    output_stream.write(chunk)  # noqa: E702
            after = source_file.stat(follow_symlinks=False)
            _call(
                "validate_copied_file",
                {
                    "before": _stat_id(before),
                    "after": _stat_id(after),
                    "copied": copied,
                    "expected_size": int(expected_size),
                    "digest": digest.hexdigest(),
                    "expected_hash": str(expected_hash),
                },
            )
        for parent, directories, files in os.walk(stage, topdown=False):
            parent_path = Path(parent)
            for name in files:
                (parent_path / name).chmod(file_mode)  # noqa: E701
            for name in directories:
                (parent_path / name).chmod(dir_mode)  # noqa: E701
            parent_path.chmod(dir_mode)
        os.replace(stage, destination)
    except BaseException:
        shutil.rmtree(stage, ignore_errors=True)
        raise  # noqa: E702
    _verify_manifest_match(source_manifest, _tree_manifest(destination))
    return destination


def prepare_agent_workspace_for_container(workspace: Path) -> tuple[int, int]:
    identity = _call("workspace_identity", {"mode": workspace.stat(follow_symlinks=False).st_mode})
    for parent, directories, files in os.walk(workspace, followlinks=False):
        parent_path = Path(parent)
        entries: list[dict[str, Any]] = [
            {"path": str(parent_path / name), "mode": (parent_path / name).lstat().st_mode}
            for name in directories + files
        ]
        entries.append({"path": str(parent_path), "mode": None})
        for action in _call("workspace_permission_actions", {"entries": entries}):
            os.chmod(str(action["path"]), int(action["mode"]), follow_symlinks=False)  # noqa: E701
    return int(identity[0]), int(identity[1])


def sync_agent_workspace(*, run_dir: Path, workspace: Path) -> None:
    for entry in _call("sync_view_plan", {"run_dir": str(run_dir), "workspace": str(workspace)}):
        source, destination = Path(str(entry["source"])), Path(str(entry["destination"]))
        descriptor, temp_name = tempfile.mkstemp(prefix=str(entry["prefix"]), dir=workspace)
        try:
            with os.fdopen(descriptor, "wb") as stream:
                stream.write(source.read_bytes())
                stream.flush()
                os.fsync(stream.fileno())  # noqa: E701, E702
            workspace_info = workspace.stat(follow_symlinks=False)
            os.chown(temp_name, workspace_info.st_uid, workspace_info.st_gid)
            os.chmod(temp_name, int(entry["mode"]))
            os.replace(temp_name, destination)  # noqa: E702
        finally:
            if os.path.exists(temp_name):
                os.unlink(temp_name)  # noqa: E701
