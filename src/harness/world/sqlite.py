from __future__ import annotations

import json
import os
import sqlite3
import threading
import time
from collections.abc import Iterator
from contextlib import closing, contextmanager
from pathlib import Path

from pydantic import BaseModel

from ..secureio import fsync_directory
from .models import KIND_COLLECTIONS, WorldEvent, WorldObjectKind, WorldSnapshot, is_agent_actor
from .reducer import WorldReducer
from .repository import WorldConflictError


def _write_text_fsync(path: Path, data: str) -> None:
    with open(path, "w", encoding="utf-8") as handle:
        handle.write(data)
        handle.flush()
        os.fsync(handle.fileno())


def _iter_event_lines(path: Path) -> Iterator[WorldEvent]:
    """Parse one JSONL event per non-blank line without loading the file."""
    with open(path, "r", encoding="utf-8") as handle:
        for line in handle:
            text = line.strip()
            if text:
                yield WorldEvent.model_validate_json(text)


class SQLiteWorldRepository:
    """Transactional event-sourced WorldRepository backed by SQLite/WAL."""

    def __init__(self, path: Path, *, snapshot_interval: int = 500) -> None:
        if snapshot_interval < 1:
            raise ValueError("snapshot_interval must be positive")
        self.snapshot_interval = snapshot_interval
        # The snapshot property serves unchanged-revision reads from this
        # cache; it must exist before the first property access (the
        # end-of-init refresh and any legacy JSONL import both reach it).
        self._snapshot_cache: WorldSnapshot | None = None
        self.db_path = (
            path if path.suffix == ".db" else path.with_name("world.db")
        )
        self.export_event_path = (
            path if path.suffix != ".db" else path.with_name("world.events.jsonl")
        )
        self.snapshot_path = self.db_path.with_name("world.snapshot.json")
        self.db_path.parent.mkdir(parents=True, exist_ok=True)
        self._lock = threading.RLock()
        self._reducer = WorldReducer()
        self._initialize()
        self._import_legacy_jsonl_if_needed()
        self._snapshot_cache = self.snapshot

    @contextmanager
    def _connect(self) -> Iterator[sqlite3.Connection]:
        # sqlite3's own context manager ends a transaction but leaves the
        # handle open. Close it even if initialization or commit fails.
        with closing(sqlite3.connect(self.db_path, timeout=5.0, isolation_level=None)) as db, db:
            db.row_factory = sqlite3.Row
            db.execute("PRAGMA foreign_keys=ON")
            db.execute("PRAGMA busy_timeout=5000")
            db.execute("PRAGMA synchronous=FULL")
            yield db

    def _initialize(self) -> None:
        deadline = time.monotonic() + 5.0
        while True:
            try:
                with self._connect() as connection:
                    connection.execute("PRAGMA journal_mode=WAL")
                    connection.executescript(
                        """
                        CREATE TABLE IF NOT EXISTS world_events (
                            sequence INTEGER PRIMARY KEY AUTOINCREMENT,
                            event_id TEXT NOT NULL UNIQUE,
                            schema_version TEXT NOT NULL,
                            ts TEXT NOT NULL,
                            kind TEXT NOT NULL,
                            op TEXT NOT NULL,
                            object_id TEXT NOT NULL,
                            payload_json TEXT NOT NULL,
                            actor TEXT NOT NULL,
                            source_event_id TEXT
                        );

                        CREATE INDEX IF NOT EXISTS idx_world_events_kind
                            ON world_events(kind, sequence);

                        CREATE TABLE IF NOT EXISTS world_objects (
                            kind TEXT NOT NULL,
                            object_id TEXT NOT NULL,
                            revision INTEGER NOT NULL,
                            payload_json TEXT NOT NULL,
                            PRIMARY KEY (kind, object_id)
                        );

                        CREATE TABLE IF NOT EXISTS world_meta (
                            key TEXT PRIMARY KEY,
                            value TEXT NOT NULL
                        );

                        INSERT OR IGNORE INTO world_meta(key, value)
                            VALUES ('revision', '0');
                        """
                    )
                return
            except sqlite3.OperationalError as exc:
                if "locked" not in str(exc).lower() or time.monotonic() >= deadline:
                    raise
                time.sleep(0.05)

    @property
    def snapshot(self) -> WorldSnapshot:
        # The append path already maintains an in-memory snapshot cache; an
        # unchanged-revision read serves from it instead of reloading every
        # materialized record (the SolverLoop re-renders its context
        # projection on every agent event, so the reload was the dominant
        # per-event cost). The deep copy preserves the isolation contract
        # the load path always gave callers: they may freely mutate the
        # returned snapshot without touching the cache.
        return self.readonly_snapshot.model_copy(deep=True)

    @property
    def readonly_snapshot(self) -> WorldSnapshot:
        """The cache's own snapshot object, for consumers that only read it.

        Appends are copy-on-write for the collection they touch and publish a
        new object instead of editing the cached one, so a reader that keeps
        this reference keeps a stable view of the revision it read. In-place
        writes to it would reach every later reader: anything that mutates
        what it reads must take ``snapshot`` instead.
        """
        with self._lock:
            cached = self._snapshot_cache
        if cached is not None and cached.revision == self.revision:
            return cached
        with self._connect() as connection:
            # Revision and materialized rows must come from the same SQLite
            # read snapshot while writers commit concurrently in WAL mode.
            connection.execute("BEGIN")
            snapshot = self._load_snapshot(connection)
            with self._lock:
                self._snapshot_cache = snapshot
            return snapshot

    @property
    def revision(self) -> int:
        with self._connect() as connection:
            return self._current_revision(connection)

    def _current_revision(self, connection: sqlite3.Connection) -> int:
        row = connection.execute(
            "SELECT value FROM world_meta WHERE key='revision'"
        ).fetchone()
        return int(row["value"]) if row is not None else 0

    def _load_snapshot(self, connection: sqlite3.Connection) -> WorldSnapshot:
        snapshot = WorldSnapshot(revision=self._current_revision(connection))
        rows = connection.execute(
            "SELECT kind, object_id, payload_json FROM world_objects "
            "ORDER BY kind, object_id"
        ).fetchall()
        for row in rows:
            kind = row["kind"]
            collection = getattr(snapshot, KIND_COLLECTIONS[kind])
            payload = json.loads(row["payload_json"])
            # Reuse the reducer's validation/provenance model without changing revision.
            temp = WorldSnapshot()
            event = WorldEvent(
                id=payload.get("provenance", {}).get("event_id") or f"load:{row['object_id']}",
                kind=kind,
                op="upsert",
                object=payload,
                actor=payload.get("provenance", {}).get("actor") or "harness",
                source_event_id=payload.get("provenance", {}).get("source_event_id"),
            )
            self._reducer.apply(temp, event)
            source_collection = getattr(temp, KIND_COLLECTIONS[kind])
            collection[row["object_id"]] = source_collection[row["object_id"]]
        return snapshot

    @staticmethod
    def _snapshot_view(snapshot: WorldSnapshot) -> WorldSnapshot:
        """Detach the collections without re-copying every record.

        A write's return value is a convenience view, not the isolation
        boundary: every submission and ACI update goes through ``upsert``, so a
        full copy here would add linear work to each write. ``snapshot`` is the
        accessor that deep-copies, and callers that mutate what they read take
        that one.
        """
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
        """Yield events one at a time while the cursor stays inside one snapshot."""
        query = "SELECT payload_json FROM world_events"
        params: list[object] = []
        if after_sequence is not None:
            query += " WHERE sequence > ?"
            params.append(after_sequence)
        query += " ORDER BY sequence"
        if limit is not None:
            query += " LIMIT ?"
            params.append(limit)
        with self._connect() as connection:
            for row in connection.execute(query, params):
                yield WorldEvent.model_validate_json(row["payload_json"])

    def events(
        self,
        *,
        limit: int | None = None,
        after_sequence: int | None = None,
    ) -> list[WorldEvent]:
        return list(self.iter_events(limit=limit, after_sequence=after_sequence))

    def sequenced_events(
        self,
        *,
        limit: int | None = None,
        after_sequence: int | None = None,
    ) -> list[tuple[int, WorldEvent]]:
        query = "SELECT sequence, payload_json FROM world_events"
        params: list[object] = []
        if after_sequence is not None:
            query += " WHERE sequence > ?"
            params.append(after_sequence)
        query += " ORDER BY sequence"
        if limit is not None:
            query += " LIMIT ?"
            params.append(limit)
        with self._connect() as connection:
            rows = connection.execute(query, params).fetchall()
        return [
            (int(row["sequence"]), WorldEvent.model_validate_json(row["payload_json"]))
            for row in rows
        ]

    def replay(self) -> WorldSnapshot:
        # Stream rows instead of materializing every event payload at once.
        return self._reducer.replay(self.iter_events())

    def append(
        self,
        event: WorldEvent,
        *,
        expected_revision: int | None = None,
    ) -> WorldSnapshot:
        object_id = event.object.get("id")
        if not isinstance(object_id, str) or not object_id:
            raise ValueError("world events require object.id")

        payload_json = event.model_dump_json()
        with self._lock, self._connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            try:
                current_revision = self._current_revision(connection)
                existing = connection.execute(
                    "SELECT payload_json FROM world_events WHERE event_id=?",
                    (event.id,),
                ).fetchone()
                if existing is not None:
                    if existing["payload_json"] != payload_json:
                        raise ValueError(
                            f"world event id {event.id} already exists with different payload"
                        )
                    # Read revision and objects before releasing the writer lock.
                    snapshot = self._load_snapshot(connection)
                    connection.execute("COMMIT")
                    self._snapshot_cache = snapshot
                    return self._snapshot_view(snapshot)

                if (
                    expected_revision is not None
                    and expected_revision != current_revision
                ):
                    raise WorldConflictError(
                        f"world revision conflict: expected {expected_revision}, "
                        f"current {current_revision}"
                    )

                cached = getattr(self, "_snapshot_cache", None)
                if cached is not None and cached.revision == current_revision:
                    snapshot = cached.model_copy(deep=False)
                    collection_name = KIND_COLLECTIONS[event.kind]
                    setattr(snapshot, collection_name, dict(getattr(cached, collection_name)))
                else:
                    snapshot = self._load_snapshot(connection)
                # The changed collection was detached above. The reducer only
                # replaces or removes one record in that collection and updates
                # the revision, so copying every record here adds quadratic work
                # to long append streams without improving snapshot isolation.
                # Check ownership inside the write transaction. Historical replay
                # must still reproduce events committed under earlier policies.
                if is_agent_actor(event.actor):
                    prior = getattr(snapshot, KIND_COLLECTIONS[event.kind]).get(object_id)
                    if prior is not None and prior.provenance.actor != event.actor:
                        raise ValueError("only the owner may change another World record")
                candidate = snapshot
                self._reducer.apply(candidate, event.model_copy(deep=True))
                new_revision = candidate.revision

                connection.execute(
                    """
                    INSERT INTO world_events(
                        event_id, schema_version, ts, kind, op, object_id,
                        payload_json, actor, source_event_id
                    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
                    """,
                    (
                        event.id,
                        event.schema_version,
                        event.ts.isoformat(),
                        event.kind,
                        event.op,
                        object_id,
                        payload_json,
                        event.actor,
                        event.source_event_id,
                    ),
                )

                if event.op == "remove":
                    connection.execute(
                        "DELETE FROM world_objects WHERE kind=? AND object_id=?",
                        (event.kind, object_id),
                    )
                else:
                    collection_name = KIND_COLLECTIONS[event.kind]
                    record = getattr(candidate, KIND_COLLECTIONS[event.kind])[object_id]
                    record_json = json.dumps(
                        record.model_dump(mode="json"),
                        ensure_ascii=False,
                        separators=(",", ":"),
                    )
                    connection.execute(
                        """
                        INSERT INTO world_objects(kind, object_id, revision, payload_json)
                        VALUES (?, ?, ?, ?)
                        ON CONFLICT(kind, object_id) DO UPDATE SET
                            revision=excluded.revision,
                            payload_json=excluded.payload_json
                        """,
                        (event.kind, object_id, new_revision, record_json),
                    )

                connection.execute(
                    "UPDATE world_meta SET value=? WHERE key='revision'",
                    (str(new_revision),),
                )
                connection.execute("COMMIT")
                self._snapshot_cache = candidate
            except Exception:
                if connection.in_transaction:
                    connection.execute("ROLLBACK")
                raise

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
            # malformed tail cannot leave a half-imported World. Both passes
            # stream the file line by line so a large export is never loaded
            # into memory as one list. Appends are idempotent by event id, which
            # also makes a cross-process retry safe even though the revision
            # check is outside their transaction.
            for _ in _iter_event_lines(self.export_event_path):
                pass
            for event in _iter_event_lines(self.export_event_path):
                self.append(event)

    def _write_exports(self) -> None:
        with self._connect() as connection:
            connection.execute("BEGIN IMMEDIATE")
            temp_events = self.export_event_path.with_suffix(
                self.export_event_path.suffix + ".tmp"
            )
            temp_snapshot = self.snapshot_path.with_suffix(
                self.snapshot_path.suffix + ".tmp"
            )
            try:
                snapshot = self._load_snapshot(connection)

                # Make both files durable before publishing either one, then
                # fsync the directory so the renames themselves survive a crash.
                with open(temp_events, "w", encoding="utf-8") as events_file:
                    for row in connection.execute(
                        "SELECT payload_json FROM world_events ORDER BY sequence"
                    ):
                        event = WorldEvent.model_validate_json(row["payload_json"])
                        events_file.write(event.model_dump_json() + "\n")
                    events_file.flush()
                    os.fsync(events_file.fileno())
                _write_text_fsync(
                    temp_snapshot,
                    json.dumps(
                        snapshot.model_dump(mode="json"),
                        ensure_ascii=False,
                        indent=2,
                    )
                    + "\n",
                )
                os.replace(temp_events, self.export_event_path)
                os.replace(temp_snapshot, self.snapshot_path)
                fsync_directory(self.export_event_path.parent)
                connection.execute("COMMIT")
            except Exception:
                if connection.in_transaction:
                    connection.execute("ROLLBACK")
                raise
            finally:
                temp_events.unlink(missing_ok=True)
                temp_snapshot.unlink(missing_ok=True)

    def flush(self) -> None:
        """Write current event and snapshot exports at a checkpoint boundary."""
        self._write_exports()

    def integrity_check(self) -> dict[str, object]:
        """Check SQLite structure and parity among events, objects, and exports."""
        with self._connect() as connection:
            # Hold one WAL snapshot across metadata, materialized rows and
            # replay. Another process may append while this check is running.
            connection.execute("BEGIN")
            sqlite_results = [
                str(row[0]) for row in connection.execute("PRAGMA integrity_check").fetchall()
            ]
            materialized = self._load_snapshot(connection)
            replayed = WorldSnapshot()
            event_count = 0
            for row in connection.execute("SELECT payload_json FROM world_events ORDER BY sequence"):
                self._reducer.apply(replayed, WorldEvent.model_validate_json(row["payload_json"]))
                event_count += 1
        issues: list[str] = []
        if sqlite_results != ["ok"]:
            issues.append("sqlite_integrity_check_failed")
        if replayed != materialized:
            issues.append("event_replay_mismatch")
        if self.snapshot_path.exists():
            try:
                exported_snapshot = WorldSnapshot.model_validate_json(
                    self.snapshot_path.read_text(encoding="utf-8")
                )
            except (OSError, ValueError):
                issues.append("snapshot_corrupt")
            else:
                if exported_snapshot != materialized:
                    issues.append("snapshot_mismatch")
        if self.export_event_path.exists():
            try:
                replayed_export = WorldSnapshot()
                for event in _iter_event_lines(self.export_event_path):
                    self._reducer.apply(replayed_export, event)
            except (OSError, ValueError):
                issues.append("event_export_corrupt")
            else:
                if replayed_export != materialized:
                    issues.append("event_export_mismatch")
        return {
            "ok": not issues,
            "sqlite": sqlite_results,
            "revision": materialized.revision,
            "event_count": event_count,
            "issues": issues,
        }

    def backup_to(self, destination: Path) -> Path:
        """Create a transactionally consistent SQLite backup for restore/testing."""
        destination = Path(destination)
        destination.parent.mkdir(parents=True, exist_ok=True)
        self.flush()
        with self._connect() as source, closing(sqlite3.connect(destination)) as target:
            source.backup(target)
        restored = SQLiteWorldRepository(destination, snapshot_interval=self.snapshot_interval)
        restored.flush()
        report = restored.integrity_check()
        if not report["ok"]:
            raise ValueError(f"World backup failed integrity verification: {report['issues']}")
        return destination

    def compact(self) -> dict[str, object]:
        """Reclaim SQLite pages without deleting event or provenance history."""
        self.flush()
        with self._connect() as connection:
            connection.execute("PRAGMA wal_checkpoint(TRUNCATE)")
            connection.execute("VACUUM")
        report = self.integrity_check()
        if not report["ok"]:
            raise ValueError(f"World compaction failed integrity verification: {report['issues']}")
        return report
