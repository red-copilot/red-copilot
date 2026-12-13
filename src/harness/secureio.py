"""Small no-follow helpers for files written by untrusted Agent processes."""

from __future__ import annotations

import os
import stat
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path
from typing import IO, Any, Literal, overload

_DEFAULT_READ_LIMIT = 64 * 1024 * 1024


def fsync_directory(path: Path) -> None:
    """Persist a directory entry update after an atomic rename.

    Refuses on a platform that cannot fsync a directory instead of silently
    skipping the step: the caller is asking for a durability guarantee, and a
    platform without ``O_DIRECTORY`` cannot provide it.
    """
    if not hasattr(os, "O_DIRECTORY"):
        raise OSError("platform does not support directory fsync")
    descriptor = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def _open_regular_at(
    path: Path,
    mode: str,
    *,
    dir_fd: int | None = None,
    encoding: str | None = "utf-8",
    errors: str = "strict",
) -> IO[Any]:
    flags_by_mode = {
        "r": os.O_RDONLY,
        "rb": os.O_RDONLY,
        "a": os.O_WRONLY | os.O_APPEND | os.O_CREAT,
        "ab": os.O_WRONLY | os.O_APPEND | os.O_CREAT,
        "w": os.O_WRONLY | os.O_CREAT,
        "wb": os.O_WRONLY | os.O_CREAT,
    }
    flags = flags_by_mode[mode] | os.O_NOFOLLOW
    flags |= getattr(os, "O_CLOEXEC", 0) | getattr(os, "O_NONBLOCK", 0)
    descriptor = os.open(path, flags, 0o600, dir_fd=dir_fd)
    try:
        info = os.fstat(descriptor)
        if not stat.S_ISREG(info.st_mode):
            raise OSError(f"expected a regular file: {path}")
        if mode[0] != "r" and info.st_nlink != 1:
            raise OSError(f"expected a file with exactly one link: {path}")
        if mode[0] == "w":
            os.ftruncate(descriptor, 0)
        if "b" in mode:
            return os.fdopen(descriptor, mode)
        return os.fdopen(descriptor, mode, encoding=encoding, errors=errors)
    except BaseException:
        os.close(descriptor)
        raise


@overload
def open_regular_file(
    path: Path,
    mode: Literal["r", "a", "w"],
    *,
    encoding: str | None = "utf-8",
    errors: str = "strict",
) -> IO[str]: ...


@overload
def open_regular_file(
    path: Path,
    mode: Literal["rb", "ab", "wb"],
    *,
    encoding: str | None = "utf-8",
    errors: str = "strict",
) -> IO[bytes]: ...


def open_regular_file(
    path: Path,
    mode: str,
    *,
    encoding: str | None = "utf-8",
    errors: str = "strict",
) -> IO[str] | IO[bytes]:
    if not hasattr(os, "O_NOFOLLOW"):
        raise OSError("platform does not support no-follow Agent file access")
    return _open_regular_at(path, mode, encoding=encoding, errors=errors)


def read_regular_text(
    path: Path,
    *,
    encoding: str = "utf-8",
    errors: str = "replace",
    max_bytes: int = _DEFAULT_READ_LIMIT,
) -> str:
    with open_regular_file(path, "rb") as handle:
        data = handle.read(max_bytes + 1)
    if len(data) > max_bytes:
        raise OSError(f"Agent output exceeds the {max_bytes}-byte read limit: {path}")
    return data.decode(encoding, errors=errors)


def read_regular_text_prefix(
    path: Path,
    *,
    max_bytes: int,
    encoding: str = "utf-8",
    errors: str = "replace",
) -> str:
    """Bounded prefix read of an untrusted regular file; oversize truncates.

    Unlike ``read_regular_text`` (which rejects oversize input), this keeps
    the first ``max_bytes`` bytes and drops the rest — for callers whose
    contract is "truncate to a readable bound", not "refuse the artifact".
    """
    with open_regular_file(path, "rb") as handle:
        data = handle.read(max_bytes)
    return data.decode(encoding, errors=errors)


def poll_regular_chunk(
    path: Path, offset: int, *, chunk_bytes: int, identity: tuple[int, int] | None = None,
) -> tuple[bytes, int, tuple[int, int]]:
    """Compatibility API for byte cursors. JSONL readers use JsonlCursor."""
    with open_regular_file(path, "rb") as stream:
        info = os.fstat(stream.fileno())
        current = (info.st_mtime_ns, info.st_size)
        if identity is not None and identity != current and offset:
            stream.seek(offset - 1)
            if info.st_size <= identity[1] or stream.read(1) != b"\n":
                offset = 0
        stream.seek(offset)
        data = stream.read(chunk_bytes)
        return data, offset + len(data), current


class JsonlCursor:
    """Read complete UTF-8 records, retaining at most one bounded fragment."""

    def __init__(self, path: Path) -> None:
        self.path = path
        self.offset = 0
        self._stat: os.stat_result | None = None
        self._partial = b""
        self._discard = False

    def _lines(self, chunk_bytes: int, line_limit: int = 1024 * 1024) -> Iterator[str]:
        if not self.path.exists():
            return
        with open_regular_file(self.path, "rb") as stream:
            current, prior = os.fstat(stream.fileno()), self._stat
            if prior is not None:
                reset = not os.path.samestat(prior, current) or current.st_size < prior.st_size
                if not reset and (current.st_mtime_ns != prior.st_mtime_ns
                                  or current.st_size != prior.st_size):
                    reset = current.st_size == prior.st_size
                    if self.offset and not self._discard:
                        boundary = self._partial or b"\n"
                        stream.seek(self.offset - len(boundary))
                        reset |= stream.read(len(boundary)) != boundary
                if reset:
                    self.offset, self._partial, self._discard = 0, b"", False
            self._stat = current
            stream.seek(self.offset)
            chunk = stream.read(chunk_bytes)
            self.offset += len(chunk)
        if self._discard:
            _, separator, chunk = chunk.partition(b"\n")
            if not separator:
                return
            self._discard = False
        lines = (self._partial + chunk).split(b"\n")
        self._partial = lines.pop()
        if len(self._partial) > line_limit:
            self._partial, self._discard = b"", True
        for raw in lines:
            if len(raw) <= line_limit:
                yield raw.decode("utf-8", errors="replace")


@contextmanager
def open_directory_beneath(root: Path, relative_path: Path, *, create: bool = False) -> Iterator[int]:
    """Hold a directory descriptor without following workspace symlinks."""
    if not hasattr(os, "O_NOFOLLOW") or not hasattr(os, "O_DIRECTORY"):
        raise OSError("platform does not support safe workspace path traversal")
    if relative_path.is_absolute() or ".." in relative_path.parts:
        raise OSError("workspace path traversal is not allowed")
    directory_flags = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | getattr(os, "O_CLOEXEC", 0)
    directory_fd = os.open(root, directory_flags)
    try:
        for part in relative_path.parts:
            try:
                child_fd = os.open(part, directory_flags, dir_fd=directory_fd)
            except FileNotFoundError:
                if not create:
                    raise
                os.mkdir(part, mode=0o700, dir_fd=directory_fd)
                child_fd = os.open(part, directory_flags, dir_fd=directory_fd)
            os.close(directory_fd)
            directory_fd = child_fd

        yield directory_fd
    finally:
        os.close(directory_fd)


def open_beneath(
    root: Path, relative_path: Path, mode: str, *, create_parents: bool = False
) -> IO[Any]:
    """Open an Agent workspace file without following any path component symlink."""
    if not relative_path.name or relative_path.name == "..":
        raise OSError("workspace path must name a file")
    with open_directory_beneath(root, relative_path.parent, create=create_parents) as directory_fd:
        return _open_regular_at(Path(relative_path.name), mode, dir_fd=directory_fd)
