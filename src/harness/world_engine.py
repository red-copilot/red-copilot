"""TypeScript World core compatibility adapter.

The reducer, retrieval, focus and context projection implementations live in
``harness/world/*.mts`` and are bundled to ``world/engine.mjs``. This module
keeps the historical Python data classes and call surface for existing Python
callers; all ranking and rendering decisions are made by the TypeScript engine.
"""

from __future__ import annotations

from .ts_runtime import node_executable

import atexit
import json
import subprocess
import threading
from typing import Any, Iterable, Mapping

from pydantic import BaseModel, ConfigDict, Field

from .world.models import (
    KIND_COLLECTIONS,
    ActionRecord,
    Artifact,
    Capability,
    Constraint,
    Entity,
    Failure,
    Goal,
    Hypothesis,
    Observation,
    Relation,
    WorldEvent,
    WorldSnapshot,
)

DEFAULT_FOCUS_CLAIM_THRESHOLD = 0.7
DEFAULT_MAX_ESTABLISHED = 8
DEFAULT_MAX_UNKNOWNS = 5
CHARS_PER_TOKEN = 4

_KIND_MODELS = {
    "entity": Entity,
    "relation": Relation,
    "observation": Observation,
    "artifact": Artifact,
    "capability": Capability,
    "hypothesis": Hypothesis,
    "goal": Goal,
    "action": ActionRecord,
    "constraint": Constraint,
    "failure": Failure,
}

_KIND_WEIGHTS: dict[str, float] = {
    "goals": 5.0,
    "constraints": 4.0,
    "capabilities": 3.5,
    "hypotheses": 3.0,
    "failures": 2.5,
    "observations": 2.0,
    "entities": 2.0,
    "actions": 1.5,
    "artifacts": 1.5,
    "relations": 1.0,
}

_DEFAULT_LIMITS: dict[str, int] = {
    "goals": 8,
    "constraints": 12,
    "capabilities": 16,
    "hypotheses": 12,
    "failures": 10,
    "observations": 24,
    "entities": 20,
    "actions": 16,
    "artifacts": 16,
    "relations": 20,
}

_ENGINE = __file__.rsplit("/", 1)[0] + "/world/engine.mjs"


class _EngineError(RuntimeError):
    pass


class _Rpc:
    def __init__(self) -> None:
        self._lock = threading.RLock()
        self._process: subprocess.Popen[str] | None = None
        self._next = 0

    def _start(self) -> subprocess.Popen[str]:
        if self._process is not None and self._process.poll() is None:
            return self._process
        node = node_executable()
        if node is None:
            raise _EngineError("Node.js is required for the World core")
        if not __import__("pathlib").Path(_ENGINE).is_file():
            raise _EngineError("World engine bundle is missing; run npm run build")
        self._process = subprocess.Popen(
            [node, "--disable-warning=ExperimentalWarning", _ENGINE],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            text=True,
            bufsize=1,
        )
        return self._process

    def call(self, op: str, args: Mapping[str, Any] | None = None) -> Any:
        with self._lock:
            process = self._start()
            assert process.stdin is not None and process.stdout is not None
            self._next += 1
            request = {"id": self._next, "op": op, "args": dict(args or {})}
            try:
                payload = json.dumps(
                    request, ensure_ascii=False, separators=(",", ":"), allow_nan=False
                )
                process.stdin.write(payload + "\n")
                process.stdin.flush()
            except (BrokenPipeError, OSError, ValueError) as exc:
                raise _EngineError("World engine unavailable") from exc
            line = process.stdout.readline()
            if not line:
                raise _EngineError("World engine exited")
            response = json.loads(line)
            if not response.get("ok"):
                error = response.get("error") or {}
                name = str(error.get("name", ""))
                message = str(error.get("message", "world error"))
                if name == "ValueError":
                    raise ValueError(message)
                if name == "ValidationError":
                    raise ValueError(message)
                if name == "WorldConflictError":
                    from .world.repository import WorldConflictError

                    raise WorldConflictError(message)
                raise _EngineError(message)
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


_client = _Rpc()
atexit.register(_client.close)


def estimate_tokens(text: str) -> int:
    if not text:
        return 0
    return int(_client.call("estimate_tokens", {"text": text}))


class FocusRequest(BaseModel):
    model_config = ConfigDict(frozen=True)

    reference: str = ""
    subgoal: str | None = None
    claim_threshold: float = Field(default=DEFAULT_FOCUS_CLAIM_THRESHOLD, ge=0.0, le=1.0)
    max_established: int = Field(default=DEFAULT_MAX_ESTABLISHED, ge=1)
    max_unknowns: int = Field(default=DEFAULT_MAX_UNKNOWNS, ge=1)


class FocusItem(BaseModel):
    model_config = ConfigDict(frozen=True)

    id: str
    kind: str
    type: str
    label: str
    epistemic_status: str = "unclassified"
    scope: str | None = None
    confidence: float | None = None
    score: float = 0.0
    reason: str = ""


class FocusSet(BaseModel):
    model_config = ConfigDict(frozen=True)

    reference: str = ""
    subgoal: str | None = None
    established: list[FocusItem] = Field(default_factory=list)
    unknowns: list[FocusItem] = Field(default_factory=list)
    next_focus: FocusItem | None = None
    missing: list[str] = Field(default_factory=list)


class WorldReducer:
    def apply(self, snapshot: WorldSnapshot, event: WorldEvent) -> WorldSnapshot:
        result = _client.call("reduce", {"event": event.model_dump(mode="json")})
        kind = str(result["kind"])
        op = str(result["op"])
        payload = dict(result["object"])
        object_id = payload.get("id")
        if not isinstance(object_id, str) or not object_id:
            raise ValueError("world events require object.id")
        collection = getattr(snapshot, KIND_COLLECTIONS[kind])
        if op == "remove":
            collection.pop(object_id, None)
        else:
            collection[object_id] = _KIND_MODELS[kind].model_validate(payload)
        snapshot.revision += 1
        return snapshot

    def replay(self, events: Iterable[WorldEvent]) -> WorldSnapshot:
        snapshot = WorldSnapshot()
        for event in events:
            self.apply(snapshot, event)
        return snapshot


class WorldRetriever:
    KIND_WEIGHTS = _KIND_WEIGHTS
    DEFAULT_LIMITS = _DEFAULT_LIMITS

    def __init__(self, *, limits: dict[str, int] | None = None) -> None:
        self.limits = {**self.DEFAULT_LIMITS, **(limits or {})}
        self._record_tokens: dict[int, tuple[Any, frozenset[str]]] = {}

    @staticmethod
    def _serialized(item: Any) -> str:
        return json.dumps(
            item.model_dump(mode="json", exclude_none=True),
            ensure_ascii=False,
            sort_keys=True,
            default=str,
        )

    def retrieve(
        self,
        snapshot: WorldSnapshot,
        *,
        query: str | None = None,
    ) -> dict[str, list[Any]]:
        ids = _client.call(
            "retrieve",
            {
                "snapshot": snapshot.model_dump(mode="json"),
                "query": query,
                "limits": self.limits,
            },
        )
        output: dict[str, list[Any]] = {}
        for kind, kind_ids in ids.items():
            collection = getattr(snapshot, kind)
            output[kind] = [
                collection[item_id] for item_id in kind_ids if item_id in collection
            ]
        return output


class FocusBuilder:
    def __init__(self) -> None:
        self._record_text: dict[tuple[str, int], Any] = {}

    def build(self, snapshot: WorldSnapshot, request: FocusRequest) -> FocusSet:
        data = _client.call(
            "focus",
            {
                "snapshot": snapshot.model_dump(mode="json"),
                "request": request.model_dump(mode="json"),
            },
        )
        established = [FocusItem.model_validate(item) for item in data["established"]]
        unknowns = [FocusItem.model_validate(item) for item in data["unknowns"]]
        next_focus = (
            FocusItem.model_validate(data["next_focus"])
            if data.get("next_focus") is not None
            else None
        )
        return FocusSet(
            reference=request.reference,
            subgoal=request.subgoal,
            established=established,
            unknowns=unknowns,
            next_focus=next_focus,
            missing=list(data.get("missing", [])),
        )


class WorldContextBuilder:
    def __init__(
        self,
        *,
        max_observations: int = 20,
        max_failures: int = 10,
        max_ruled_out: int = 10,
        max_relations: int = 20,
        max_chars: int = 16000,
        focus_max_chars: int = 2000,
        focus_claim_threshold: float = DEFAULT_FOCUS_CLAIM_THRESHOLD,
        focus_enabled: bool = True,
        token_budget: int | None = None,
        retriever: WorldRetriever | None = None,
        focus_builder: FocusBuilder | None = None,
    ) -> None:
        self.max_observations = max_observations
        self.max_failures = max_failures
        self.max_ruled_out = max_ruled_out
        self.max_relations = max_relations
        self.max_chars = max_chars
        self.focus_max_chars = focus_max_chars
        self.focus_claim_threshold = focus_claim_threshold
        self.focus_enabled = focus_enabled
        if token_budget is not None:
            if token_budget < 1:
                raise ValueError("token_budget must be a positive number of tokens")
            total_chars = token_budget * CHARS_PER_TOKEN
            self.focus_max_chars = min(self.focus_max_chars, total_chars // 4)
            self.max_chars = min(self.max_chars, total_chars - self.focus_max_chars)
        self.focus_builder = focus_builder or FocusBuilder()
        self.retriever = retriever or WorldRetriever(
            limits={
                "observations": max_observations,
                "failures": max_failures,
                "relations": max_relations,
            }
        )

    def build_focus(
        self,
        snapshot: WorldSnapshot,
        *,
        reference: str,
        subgoal: str | None = None,
    ) -> FocusSet:
        return self.focus_builder.build(
            snapshot,
            FocusRequest(
                reference=reference,
                subgoal=subgoal,
                claim_threshold=self.focus_claim_threshold,
            ),
        )

    def render(
        self,
        snapshot: WorldSnapshot,
        *,
        query: str | None = None,
        focus: FocusSet | None = None,
        budget: Iterable[str] | None = None,
        telemetry: Iterable[str] | None = None,
    ) -> str:
        options: dict[str, Any] = {}
        if focus is not None:
            options["focus"] = focus.model_dump(mode="json")
        if budget is not None:
            options["budget"] = list(budget)
        if telemetry is not None:
            options["telemetry"] = list(telemetry)
        return str(
            _client.call(
                "render",
                {
                    "snapshot": snapshot.model_dump(mode="json"),
                    "config": {
                        "max_observations": self.max_observations,
                        "max_failures": self.max_failures,
                        "max_ruled_out": self.max_ruled_out,
                        "max_relations": self.max_relations,
                        "max_chars": self.max_chars,
                        "focus_max_chars": self.focus_max_chars,
                        "focus_claim_threshold": self.focus_claim_threshold,
                        "focus_enabled": self.focus_enabled,
                        "retriever_limits": self.retriever.limits,
                    },
                    "options": options,
                },
            )
        )
