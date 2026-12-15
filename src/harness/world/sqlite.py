from __future__ import annotations

import os
import sqlite3
import threading
from collections.abc import Iterator
from contextlib import closing, contextmanager
from pathlib import Path

from pydantic import BaseModel

from ..secureio import fsync_directory
from ..world_engine import _KIND_MODELS, _client
from .models import (
    KIND_COLLECTIONS,
    WorldEvent,
    WorldObjectKind,
    WorldSnapshot,
)


class SQLiteWorldRepository:
    """Transactional event-sourced WorldRepository backed by the TypeScript engine."""

    def __init__(self, path: Path, *, snapshot_interval: int = 500) -> None:
        if snapshot_interval < 1:
            raise ValueError("snapshot_interval must be positive")
        self.snapshot_interval = snapshot_interval
        self._snapshot_cache: WorldSnapshot | None = None
        self.db_path = path if path.suffix == ".db" else path.with_name("world.db")
        self.export_event_path = (
            path if path.suffix != ".db" else path.with_name("world.events.jsonl")
        )
        self.snapshot_path = self.db_path.with_name("world.snapshot.json")
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.RLock()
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
        self._snapshot_cache = self.snapshot

    def __del__(self) -> None:
        handle = getattr(self, "_handle", None)
        if handle is not None:
            try:
                _client.call("store.close", {"store_id": handle})
            except Exception:  # noqa: BLE001 - best effort cleanup during GC/shutdown
                pass
            self._handle = None

    @contextmanager
    def _connect(self) -> Iterator[sqlite3.Connection]:
        # Test/backup helper; production writes go through the TypeScript store.
        with closing(sqlite3.connect(self.db_path, timeout=5.0, isolation_level=None)) as db, db:
            db.row_factory = sqlite3.Row
            db.execute("PRAGMA foreign_keys=ON")
            db.execute("PRAGMA busy_timeout=5000")
            db.execute("PRAGMA synchronous=FULL")
            yield db

    @property
    def snapshot(self) -> WorldSnapshot:
        return self.readonly_snapshot.model_copy(deep=True)

    @property
    def readonly_snapshot(self) -> WorldSnapshot:
        with self._lock:
            cached = self._snapshot_cache
        if cached is not None and cached.revision == self.revision:
            return cached
        with self._lock:
            snapshot = self._load_snapshot(None)
            self._snapshot_cache = snapshot
            return snapshot

    @property
    def revision(self) -> int:
        return self._current_revision(None)

    def _current_revision(self, connection: sqlite3.Connection | None = None) -> int:
        del connection
        return int(_client.call("store.revision", {"store_id": self._handle}))

    def _load_snapshot(
        self, connection: sqlite3.Connection | None = None
    ) -> WorldSnapshot:
        del connection
        raw = _client.call("store.snapshot", {"store_id": self._handle})
        return WorldSnapshot.model_validate(raw)

    @staticmethod
    def _snapshot_view(snapshot: WorldSnapshot) -> WorldSnapshot:
        """Detach the collections without re-copying every record."""
        view = snapshot.model_copy(deep=False)
        for name in KIND_COLLECTIONS.values():
            setattr(view, name, dict(getattr(snapshot, name)))
        return view

    def iter_events(
        self,
        *,
        limit: int | None = None,
        after_sequence: int | None = None,
    ) -> Iterator[WorldEvent]:
        for _sequence, event in self.sequenced_events(
            limit=limit, after_sequence=after_sequence
        ):
            yield event

    def events(
        self,
        *,
        limit: int | None = None,
        after_sequence: int | None = None,
    ) -> list[WorldEvent]:
        raw = _client.call(
            "store.events",
            {"store_id": self._handle, "limit": limit, "after_sequence": after_sequence},
        )
        return [WorldEvent.model_validate_json(item) for item in raw]

    def sequenced_events(
        self,
        *,
        limit: int | None = None,
        after_sequence: int | None = None,
    ) -> list[tuple[int, WorldEvent]]:
        raw = _client.call(
            "store.sequenced_events",
            {"store_id": self._handle, "limit": limit, "after_sequence": after_sequence},
        )
        return [
            (int(sequence), WorldEvent.model_validate_json(payload))
            for sequence, payload in raw
        ]

    def replay(self) -> WorldSnapshot:
        raw = _client.call("store.replay", {"store_id": self._handle})
        return WorldSnapshot.model_validate(raw)

    def append(
        self,
        event: WorldEvent,
        *,
        expected_revision: int | None = None,
    ) -> WorldSnapshot:
        object_id = event.object.get("id")
        if not isinstance(object_id, str) or not object_id:
            raise ValueError("world events require object.id")
        ws_event = event.model_dump(mode="json")
        reduced = _client.call("reduce", {"event": ws_event})
        if event.op != "remove":
            _KIND_MODELS[event.kind].model_validate(reduced["object"])
        result = _client.call(
            "store.append",
            {
                "store_id": self._handle,
                "event": ws_event,
                "payload_json": event.model_dump_json(),
                "expected_revision": expected_revision,
            },
        )
        if result.get("duplicate"):
            snapshot = self._load_snapshot(None)
            self._snapshot_cache = snapshot
            return self._snapshot_view(snapshot)
        new_revision = int(result["revision"])
        previous_revision = int(result["previous_revision"])
        cached = self._snapshot_cache
        if cached is not None and cached.revision == previous_revision:
            candidate = cached.model_copy(deep=False)
            collection_name = KIND_COLLECTIONS[event.kind]
            setattr(candidate, collection_name, dict(getattr(cached, collection_name)))
            collection = getattr(candidate, collection_name)
            if result.get("op") == "remove":
                collection.pop(object_id, None)
            else:
                collection[object_id] = _KIND_MODELS[event.kind].model_validate(
                    result["record"]
                )
            candidate.revision = new_revision
        else:
            candidate = self._load_snapshot(None)
        self._snapshot_cache = candidate
        if new_revision % self.snapshot_interval == 0:
            self.flush()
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
                kind=kind,
                op="upsert",
                object=data,
                actor=actor,
                source_event_id=source_event_id,
            ),
            expected_revision=expected_revision,
        )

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
        with self._lock:
            if self.revision != 0 or not self.export_event_path.is_file():
                return
            # Validate the whole legacy file before touching the store so a
            # malformed tail cannot leave a half-imported World.
            with self.export_event_path.open("r", encoding="utf-8") as handle:
                for line in handle:
                    if line.strip():
                        WorldEvent.model_validate_json(line)
            with self.export_event_path.open("r", encoding="utf-8") as handle:
                for line in handle:
                    if line.strip():
                        self.append(WorldEvent.model_validate_json(line))

    def _write_exports(self) -> None:
        data = _client.call("store.export_data", {"store_id": self._handle})
        temp_events = self.export_event_path.with_suffix(
            self.export_event_path.suffix + ".tmp"
        )
        temp_snapshot = self.snapshot_path.with_suffix(
            self.snapshot_path.suffix + ".tmp"
        )
        try:
            with open(temp_events, "w", encoding="utf-8") as handle:
                handle.write(data["events_text"])
                handle.flush()
                os.fsync(handle.fileno())
            with open(temp_snapshot, "w", encoding="utf-8") as handle:
                handle.write(data["snapshot_text"])
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(temp_events, self.export_event_path)
            os.replace(temp_snapshot, self.snapshot_path)
            fsync_directory(self.export_event_path.parent)
        finally:
            temp_events.unlink(missing_ok=True)
            temp_snapshot.unlink(missing_ok=True)

    def flush(self) -> None:
        """Write current event and snapshot exports at a checkpoint boundary."""
        self._write_exports()

    def integrity_check(self) -> dict[str, object]:
        report = _client.call("store.integrity", {"store_id": self._handle})
        return {
            "ok": bool(report["ok"]),
            "sqlite": list(report["sqlite"]),
            "revision": int(report["revision"]),
            "event_count": int(report["event_count"]),
            "issues": list(report["issues"]),
        }

    def backup_to(self, destination: Path) -> Path:
        """Create a transactionally consistent SQLite backup for restore/testing."""
        destination = Path(destination)
        destination.parent.mkdir(parents=True, exist_ok=True)
        self.flush()
        with self._connect() as source, closing(sqlite3.connect(destination)) as target:
            source.backup(target)
        restored = SQLiteWorldRepository(
            destination, snapshot_interval=self.snapshot_interval
        )
        restored.flush()
        report = restored.integrity_check()
        if not report["ok"]:
            raise ValueError(
                f"World backup failed integrity verification: {report['issues']}"
            )
        return destination

    def compact(self) -> dict[str, object]:
        """Reclaim SQLite pages without deleting event or provenance history."""
        self.flush()
        _client.call("store.compact", {"store_id": self._handle})
        report = self.integrity_check()
        if not report["ok"]:
            raise ValueError(
                f"World compaction failed integrity verification: {report['issues']}"
            )
        return report
