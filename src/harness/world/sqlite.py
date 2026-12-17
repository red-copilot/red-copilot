from __future__ import annotations
import sqlite3, threading  # noqa: E401
from collections.abc import Iterator
from contextlib import closing, contextmanager
from pathlib import Path
from typing import Any
from pydantic import BaseModel
from ..world_engine import _KIND_MODELS, _client
from .models import KIND_COLLECTIONS, WorldEvent, WorldObjectKind, WorldSnapshot


class SQLiteWorldRepository:
    def __init__(self, path: Path, *, snapshot_interval: int = 500) -> None:
        if snapshot_interval < 1:
            raise ValueError("snapshot_interval must be positive")  # noqa: E701
        self.snapshot_interval = snapshot_interval
        self._snapshot_cache: WorldSnapshot | None = None
        self.db_path = path if path.suffix == ".db" else path.with_name("world.db")
        self.export_event_path = (
            path if path.suffix != ".db" else path.with_name("world.events.jsonl")
        )
        self.snapshot_path = self.db_path.with_name("world.snapshot.json")
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.RLock()  # noqa: E702
        opened = _client.call(
            "store.open",
            {
                "db_path": str(self.db_path),
                "export_event_path": str(self.export_event_path),
                "snapshot_path": str(self.snapshot_path),
                "snapshot_interval": snapshot_interval,
            },
        )
        self._handle = int(opened["store_id"])
        self._import_legacy_jsonl_if_needed()
        self._snapshot_cache = self.snapshot  # noqa: E702

    def close(self) -> None:
        lock = getattr(self, "_lock", None)
        if lock is None:
            handle = getattr(self, "_handle", None)
            self._handle = None
        else:
            with lock:
                handle, self._handle = self._handle, None
        if handle is not None:
            try:
                _client.call("store.close", {"store_id": handle})
            except Exception:  # noqa: BLE001
                pass

    def __del__(self) -> None:
        try:
            self.close()
        except Exception:  # noqa: BLE001
            pass

    @contextmanager
    def _connect(self) -> Iterator[sqlite3.Connection]:
        with closing(sqlite3.connect(self.db_path, timeout=5.0, isolation_level=None)) as db, db:
            db.row_factory = sqlite3.Row
            [
                db.execute(f"PRAGMA {pragma}")
                for pragma in ("foreign_keys=ON", "busy_timeout=5000", "synchronous=FULL")
            ]
            yield db  # noqa: E701, E702

    @property
    def snapshot(self) -> WorldSnapshot:
        return self.readonly_snapshot.model_copy(deep=True)

    @property
    def readonly_snapshot(self) -> WorldSnapshot:
        with self._lock:
            cached = self._snapshot_cache  # noqa: E701
        if cached is not None and cached.revision == self.revision:
            return cached  # noqa: E701
        with self._lock:
            snapshot = self._load_snapshot(None)
            self._snapshot_cache = snapshot
            return snapshot  # noqa: E701, E702

    def _store(self, op: str, **args: Any) -> Any:
        return _client.call(f"store.{op}", {"store_id": self._handle, **args})

    @property
    def revision(self) -> int:
        return self._current_revision(None)

    def _current_revision(self, connection: sqlite3.Connection | None = None) -> int:
        del connection
        return int(self._store("revision"))  # noqa: E702

    def _load_snapshot(self, connection: sqlite3.Connection | None = None) -> WorldSnapshot:
        del connection
        return WorldSnapshot.model_validate(self._store("snapshot"))  # noqa: E702

    @staticmethod
    def _snapshot_view(snapshot: WorldSnapshot) -> WorldSnapshot:
        view = snapshot.model_copy(deep=False)
        [setattr(view, name, dict(getattr(snapshot, name))) for name in KIND_COLLECTIONS.values()]
        return view  # noqa: E702

    def iter_events(
        self, *, limit: int | None = None, after_sequence: int | None = None
    ) -> Iterator[WorldEvent]:
        return (
            event
            for _sequence, event in self.sequenced_events(
                limit=limit, after_sequence=after_sequence
            )
        )

    def events(
        self, *, limit: int | None = None, after_sequence: int | None = None
    ) -> list[WorldEvent]:
        raw = self._store("events", limit=limit, after_sequence=after_sequence)
        return [WorldEvent.model_validate_json(item) for item in raw]  # noqa: E702

    def sequenced_events(
        self, *, limit: int | None = None, after_sequence: int | None = None
    ) -> list[tuple[int, WorldEvent]]:
        raw = self._store("sequenced_events", limit=limit, after_sequence=after_sequence)
        return [
            (int(sequence), WorldEvent.model_validate_json(payload)) for sequence, payload in raw
        ]  # noqa: E702

    def replay(self) -> WorldSnapshot:
        return WorldSnapshot.model_validate(self._store("replay"))

    def append(self, event: WorldEvent, *, expected_revision: int | None = None) -> WorldSnapshot:
        if not isinstance((object_id := event.object.get("id")), str) or not object_id:
            raise ValueError("world events require object.id")  # noqa: E701
        ws_event = event.model_dump(mode="json")
        reduced = _client.call("reduce", {"event": ws_event})  # noqa: E702
        if event.op != "remove":
            _KIND_MODELS[event.kind].model_validate(reduced["object"])  # noqa: E701
        result = self._store(
            "append",
            event=ws_event,
            payload_json=event.model_dump_json(),
            expected_revision=expected_revision,
        )
        if result.get("duplicate"):
            snapshot = self._load_snapshot(None)
            self._snapshot_cache = snapshot
            return self._snapshot_view(snapshot)  # noqa: E701, E702
        new_revision, previous_revision = int(result["revision"]), int(result["previous_revision"])
        cached = self._snapshot_cache  # noqa: E702
        if cached is not None and cached.revision == previous_revision:
            candidate = cached.model_copy(deep=False)
            collection_name = KIND_COLLECTIONS[event.kind]
            setattr(candidate, collection_name, dict(getattr(cached, collection_name)))
            collection = getattr(candidate, collection_name)
            collection.pop(object_id, None) if result.get(
                "op"
            ) == "remove" else collection.__setitem__(
                object_id, _KIND_MODELS[event.kind].model_validate(result["record"])
            )
            candidate.revision = new_revision  # noqa: E702
        else:
            candidate = self._load_snapshot(None)  # noqa: E701
        self._snapshot_cache = candidate
        if new_revision % self.snapshot_interval == 0:
            self.flush()  # noqa: E701
        return self._snapshot_view(candidate)

    def upsert(
        self,
        kind: WorldObjectKind,
        obj: BaseModel | dict,
        *,
        actor: str = "harness",
        source_event_id: str | None = None,
        expected_revision: int | None = None,
    ) -> WorldSnapshot:
        data = obj.model_dump(mode="json") if isinstance(obj, BaseModel) else dict(obj)
        return self.append(
            WorldEvent(
                kind=kind, op="upsert", object=data, actor=actor, source_event_id=source_event_id
            ),
            expected_revision=expected_revision,
        )  # noqa: E702

    def remove(
        self,
        kind: WorldObjectKind,
        object_id: str,
        *,
        actor: str = "harness",
        expected_revision: int | None = None,
    ) -> WorldSnapshot:
        return self.append(
            WorldEvent(kind=kind, op="remove", object={"id": object_id}, actor=actor),
            expected_revision=expected_revision,
        )

    def _import_legacy_jsonl_if_needed(self) -> None:
        self._store("import_legacy")

    def flush(self) -> None:
        self._store("flush_exports")

    def integrity_check(self) -> dict[str, object]:
        report = self._store("integrity")
        return {
            "ok": bool(report["ok"]),
            "sqlite": list(report["sqlite"]),
            "revision": int(report["revision"]),
            "event_count": int(report["event_count"]),
            "issues": list(report["issues"]),
        }  # noqa: E702

    def backup_to(self, destination: Path) -> Path:
        destination = Path(destination)
        destination.parent.mkdir(parents=True, exist_ok=True)
        self._store("backup", destination=str(destination))
        restored = SQLiteWorldRepository(destination, snapshot_interval=self.snapshot_interval)
        try:
            restored.flush()
            report = restored.integrity_check()
            if not report["ok"]:
                raise ValueError(
                    f"World backup failed integrity verification: {report['issues']}"
                )
        finally:
            restored.close()
        return destination

    def compact(self) -> dict[str, object]:
        self.flush()
        self._store("compact")
        report = self.integrity_check()  # noqa: E702
        if not report["ok"]:
            raise ValueError(f"World compaction failed integrity verification: {report['issues']}")  # noqa: E701
        return report
