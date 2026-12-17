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
import select
import subprocess
import threading  # noqa: E702
from collections.abc import Callable, Mapping, Sequence
from pathlib import Path
from typing import Any  # noqa: E702

_FALLBACK_NODE_PATHS = ("/usr/bin/node", "/usr/local/bin/node", "/opt/homebrew/bin/node")


def node_executable() -> str | None:
    """Return an executable Node.js path without consulting ``shutil.which``."""
    candidates = [
        Path(entry) / ("node.exe" if os.name == "nt" else "node")
        for entry in os.environ.get("PATH", "").split(os.pathsep)
        if entry
    ]
    candidates += [Path(fallback) for fallback in _FALLBACK_NODE_PATHS]
    for candidate in candidates:
        try:
            if candidate.is_file() and os.access(candidate, os.X_OK):
                return str(candidate)  # noqa: E701
        except OSError:
            continue  # noqa: E701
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
        engine_args: Sequence[str] = (),
    ) -> None:
        self._engine = Path(engine)
        self._engine_args = tuple(engine_args)
        self._label = label
        self._default = default
        self._transform = transform
        self._engine_error = engine_error  # noqa: E702
        self._errors: dict[str, type[Exception] | Callable[[str], Exception]] = {
            "ValueError": ValueError,
            "TypeError": TypeError,
            "RuntimeError": RuntimeError,
            "FileNotFoundError": FileNotFoundError,
            "FileExistsError": FileExistsError,
            "PermissionError": PermissionError,
            "NotADirectoryError": NotADirectoryError,
            "IsADirectoryError": IsADirectoryError,
            "TimeoutError": TimeoutError,
            "OSError": OSError,
            "KeyError": KeyError,
        }
        if errors:
            self._errors.update(errors)  # noqa: E701
        self._lock = threading.RLock()
        self._process: subprocess.Popen[str] | None = None
        self._next = 0  # noqa: E702
        atexit.register(self.close)

    def _start(self) -> subprocess.Popen[str]:
        if self._process is not None and self._process.poll() is None:
            return self._process  # noqa: E701
        if self._process is not None:
            self._reset(self._process)
        node = node_executable()
        if node is None:
            raise self._engine_error(f"Node.js is required for the {self._label}")  # noqa: E701
        if not self._engine.is_file():
            raise self._engine_error(f"{self._label} engine bundle is missing; run npm run build")  # noqa: E701
        self._process = subprocess.Popen(
            [
                node,
                "--disable-warning=ExperimentalWarning",
                str(self._engine),
                *self._engine_args,
            ],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
            bufsize=1,
        )
        return self._process

    def _reset(self, process: subprocess.Popen[str]) -> None:
        if self._process is process:
            self._process = None
        try:
            if process.stdin is not None and not process.stdin.closed:
                process.stdin.close()
        except (OSError, ValueError):
            pass
        if process.poll() is None:
            try:
                process.terminate()
                process.wait(timeout=1)
            except subprocess.TimeoutExpired:
                try:
                    process.kill()
                    process.wait(timeout=1)
                except (OSError, subprocess.TimeoutExpired):
                    pass
            except OSError:
                pass
        try:
            if process.stdout is not None and not process.stdout.closed:
                process.stdout.close()
        except (OSError, ValueError):
            pass

    def call(
        self,
        op: str,
        args: Mapping[str, Any] | None = None,
        *,
        serialize: Callable[[Mapping[str, Any]], str] | None = None,
        timeout: float | None = None,
    ) -> Any:
        with self._lock:
            process = self._start()
            assert process.stdin is not None and process.stdout is not None  # noqa: E702
            self._next += 1
            request_args = dict(args or {})  # noqa: E702
            if self._transform is not None:
                request_args = self._transform(request_args)  # noqa: E701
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
                )  # noqa: E701
            except (TypeError, ValueError) as exc:
                raise SerializationError(str(exc)) from exc  # noqa: E701
            try:
                process.stdin.write(payload + "\n")
                process.stdin.flush()  # noqa: E701, E702
            except (BrokenPipeError, OSError, ValueError) as exc:
                self._reset(process)
                raise self._engine_error(f"{self._label} engine unavailable") from exc  # noqa: E701
            try:
                if timeout is not None and not select.select(
                    [process.stdout], [], [], timeout
                )[0]:
                    self._reset(process)
                    raise TimeoutError(f"{self._label} engine timed out")
                line = process.stdout.readline()
            except TimeoutError:
                raise
            except (OSError, ValueError) as exc:
                self._reset(process)
                raise self._engine_error(f"{self._label} engine unavailable") from exc  # noqa: E701
            if not line:
                self._reset(process)
                raise self._engine_error(f"{self._label} engine exited")  # noqa: E701
            try:
                response = json.loads(line)
            except json.JSONDecodeError as exc:
                self._reset(process)
                raise self._engine_error(f"{self._label} engine returned invalid JSON") from exc
            if not isinstance(response, dict) or response.get("id") != request["id"]:
                self._reset(process)
                raise self._engine_error(f"{self._label} engine returned an invalid response")
            if not response.get("ok"):
                error = response.get("error") or {}
                name = str(error.get("name", ""))
                message = str(error.get("message", f"{self._label} error"))
                error_type = self._errors.get(name)  # noqa: E702
                if error_type is not None:
                    raise error_type(message)  # noqa: E701
                raise self._engine_error(message)
            return response.get("result")

    def close(self) -> None:
        with self._lock:
            process, self._process = self._process, None  # noqa: E701
        if process is None:
            return  # noqa: E701
        with self._lock:
            self._reset(process)


class SerializationError(RuntimeError):
    pass
