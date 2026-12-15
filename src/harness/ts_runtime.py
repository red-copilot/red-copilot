"""Locate the Node.js runtime for the TypeScript engines.

Adapters deliberately do not call ``shutil.which("node")`` at request time:
many tests monkeypatch ``shutil.which`` (usually the shared ``shutil`` module)
to simulate a missing Docker or bubblewrap executable. A monkeypatched
``which`` must not make an already-unrelated TypeScript engine fail to spawn.
"""

from __future__ import annotations

import atexit
import json
import os
import subprocess
import threading
from collections.abc import Callable, Mapping
from pathlib import Path
from typing import Any

_FALLBACK_NODE_PATHS = (
    "/usr/bin/node",
    "/usr/local/bin/node",
    "/opt/homebrew/bin/node",
)


def node_executable() -> str | None:
    """Return an executable Node.js path without consulting ``shutil.which``."""
    path_value = os.environ.get("PATH", "")
    for entry in path_value.split(os.pathsep):
        if not entry:
            continue
        candidate = Path(entry) / ("node.exe" if os.name == "nt" else "node")
        try:
            if candidate.is_file() and os.access(candidate, os.X_OK):
                return str(candidate)
        except OSError:
            continue
    for fallback in _FALLBACK_NODE_PATHS:
        candidate = Path(fallback)
        try:
            if candidate.is_file() and os.access(candidate, os.X_OK):
                return str(candidate)
        except OSError:
            continue
    return None


class EngineError(RuntimeError):
    """A local TypeScript engine process could not be started or answered."""


class RpcClient:
    """Persistent JSON-lines RPC client over one bundled Node.js engine."""

    def __init__(
        self,
        engine: str | Path,
        *,
        label: str = "engine",
        errors: Mapping[str, type[Exception] | Callable[[str], Exception]] | None = None,
        default: Callable[[Any], Any] | None = None,
        transform: Callable[[dict[str, Any]], dict[str, Any]] | None = None,
        engine_error: type[Exception] = EngineError,
    ) -> None:
        self._engine = Path(engine)
        self._label = label
        self._default = default
        self._transform = transform
        self._engine_error = engine_error
        self._errors: dict[str, type[Exception] | Callable[[str], Exception]] = {
            "ValueError": ValueError,
            "TypeError": TypeError,
            "RuntimeError": RuntimeError,
            "FileNotFoundError": FileNotFoundError,
            "OSError": OSError,
            "KeyError": KeyError,
        }
        if errors:
            self._errors.update(errors)
        self._lock = threading.RLock()
        self._process: subprocess.Popen[str] | None = None
        self._next = 0
        atexit.register(self.close)

    def _start(self) -> subprocess.Popen[str]:
        if self._process is not None and self._process.poll() is None:
            return self._process
        node = node_executable()
        if node is None:
            raise self._engine_error(f"Node.js is required for the {self._label}")
        if not self._engine.is_file():
            raise self._engine_error(
                f"{self._label} engine bundle is missing; run npm run build"
            )
        self._process = subprocess.Popen(
            [node, "--disable-warning=ExperimentalWarning", str(self._engine)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
            bufsize=1,
        )
        return self._process

    def call(
        self,
        op: str,
        args: Mapping[str, Any] | None = None,
        *,
        serialize: Callable[[Mapping[str, Any]], str] | None = None,
    ) -> Any:
        with self._lock:
            process = self._start()
            assert process.stdin is not None and process.stdout is not None
            self._next += 1
            request_args = dict(args or {})
            if self._transform is not None:
                request_args = self._transform(request_args)
            request = {"id": self._next, "op": op, "args": request_args}
            try:
                payload = (
                    json.dumps(
                        request,
                        ensure_ascii=False,
                        separators=(",", ":"),
                        allow_nan=False,
                        default=self._default,
                    )
                    if serialize is None
                    else serialize(request)
                )
            except (TypeError, ValueError) as exc:
                raise SerializationError(str(exc)) from exc
            try:
                process.stdin.write(payload + "\n")
                process.stdin.flush()
            except (BrokenPipeError, OSError, ValueError) as exc:
                raise self._engine_error(f"{self._label} engine unavailable") from exc
            line = process.stdout.readline()
            if not line:
                raise self._engine_error(f"{self._label} engine exited")
            response = json.loads(line)
            if not response.get("ok"):
                error = response.get("error") or {}
                name = str(error.get("name", ""))
                message = str(error.get("message", f"{self._label} error"))
                error_type = self._errors.get(name)
                if error_type is not None:
                    if isinstance(error_type, type):
                        raise error_type(message)
                    raise error_type(message)
                raise self._engine_error(message)
            return response.get("result")

    def close(self) -> None:
        with self._lock:
            process, self._process = self._process, None
        if process is None:
            return
        try:
            if process.stdin is not None:
                process.stdin.close()
            process.wait(timeout=2)
        except (OSError, subprocess.TimeoutExpired):
            process.kill()


class SerializationError(RuntimeError):
    pass


_SerializationError = SerializationError
