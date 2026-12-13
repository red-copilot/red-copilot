"""Append-only event log: the core's single source of truth.

One writer, one ordered stream, one hash chain. Everything else the Harness
shows an operator or an Agent is a projection of this file and can be deleted
and rebuilt. A reopen continues the sequence; it never rewrites a record.
"""

from __future__ import annotations

import json
import sqlite3
import threading
import uuid
from pathlib import Path
from typing import Iterable

from .events import (
    GENESIS_HASH,
    SCHEMA_VERSION,
    Event,
    EventConflict,
    EventCorruption,
    InvalidEvent,
    NewEvent,
    canonical_json,
    content_hash,
    record_hash,
    trust_tier,
)

_TABLE = """
CREATE TABLE IF NOT EXISTS core_event (
    seq INTEGER PRIMARY KEY,
    event_id TEXT NOT NULL UNIQUE,
    run_id TEXT NOT NULL,
    attempt_id TEXT,
    producer TEXT NOT NULL,
    trust_tier TEXT NOT NULL,
    kind TEXT NOT NULL,
    schema_version TEXT NOT NULL,
    occurred_at TEXT NOT NULL,
    causation_id TEXT,
    correlation_id TEXT,
    payload TEXT NOT NULL,
    content_hash TEXT NOT NULL,
    prev_hash TEXT NOT NULL,
    record_hash TEXT NOT NULL
)
"""

_COLUMNS = (
    "seq, event_id, run_id, attempt_id, producer, trust_tier, kind, "
    "schema_version, occurred_at, causation_id, correlation_id, payload, "
    "content_hash, prev_hash, record_hash"
)


def _event_from_row(row: tuple) -> Event:
    (
        seq,
        event_id,
        run_id,
        attempt_id,
        producer,
        trust_tier,
        kind,
        schema_version,
        occurred_at,
        causation_id,
        correlation_id,
        payload,
        content_digest,
        prev_hash,
        record_digest,
    ) = row
    return Event(
        seq=seq,
        event_id=event_id,
        run_id=run_id,
        attempt_id=attempt_id,
        producer=producer,
        trust_tier=trust_tier,
        kind=kind,
        schema_version=schema_version,
        occurred_at=occurred_at,
        causation_id=causation_id,
        correlation_id=correlation_id,
        payload=json.loads(payload),
        content_hash=content_digest,
        prev_hash=prev_hash,
        record_hash=record_digest,
    )


class EventLog:
    """Run-scoped append-only store.

    ``append_batch`` commits one transaction, so a multi-event decision such as
    "admit action + reserve budget" is all-or-nothing.
    """

    def __init__(self, path: Path | str, *, run_id: str, read_only: bool = False) -> None:
        if not run_id:
            raise InvalidEvent("run_id is required")
        self.path = Path(path)
        self.run_id = run_id
        self._lock = threading.RLock()
        if read_only:
            uri = self.path.absolute().as_uri() + "?mode=ro"
            self._conn = sqlite3.connect(uri, uri=True, isolation_level=None)
            self._conn.execute("PRAGMA trusted_schema=OFF")
        else:
            self.path.parent.mkdir(parents=True, exist_ok=True)
            self._conn = sqlite3.connect(self.path, isolation_level=None)
        try:
            if not read_only:
                self._conn.execute("PRAGMA journal_mode=WAL")
                self._conn.execute("PRAGMA synchronous=FULL")
                self._conn.execute(_TABLE)
                self._conn.execute(
                    "CREATE INDEX IF NOT EXISTS core_verdict ON core_event(seq) "
                    "WHERE kind='verdict.recorded'"
                )
                self._conn.execute(
                    "CREATE INDEX IF NOT EXISTS core_event_run ON core_event (run_id, seq)"
                )
            if self._conn.execute(
                "SELECT 1 FROM core_event WHERE run_id <> ? LIMIT 1", (self.run_id,)
            ).fetchone():
                raise EventCorruption("ledger belongs to another run")
        except BaseException:
            self._conn.close()
            raise

    # -- writes ---------------------------------------------------------
    def append(self, event: NewEvent) -> Event:
        return self.append_batch([event])[0]

    def append_batch(self, events: Iterable[NewEvent]) -> tuple[Event, ...]:
        prepared = []
        for raw in events:
            normalized = raw.normalized()
            if normalized.run_id != self.run_id:
                raise InvalidEvent(
                    f"event run_id {normalized.run_id!r} != log run_id {self.run_id!r}"
                )
            event_id = normalized.event_id or f"evt_{uuid.uuid4().hex}"
            digest = content_hash(normalized, event_id=event_id)
            try:
                payload_json = canonical_json(normalized.payload)
            except (TypeError, ValueError) as exc:
                raise InvalidEvent(f"payload is not canonical JSON: {exc}") from exc
            prepared.append((normalized, event_id, digest, payload_json))
        if not prepared:
            return ()

        with self._lock:
            self._conn.execute("BEGIN IMMEDIATE")
            try:
                seq, prev_hash = self._head()
                appended: list[Event] = []
                for normalized, event_id, digest, payload_json in prepared:
                    existing = self._by_event_id(event_id)
                    if existing is not None:
                        if existing.content_hash != digest:
                            raise EventConflict(
                                f"event_id {event_id!r} reused with different content"
                            )
                        appended.append(existing)
                        continue
                    seq += 1
                    digest_record = record_hash(prev_hash, digest)
                    self._conn.execute(
                        "INSERT INTO core_event ("
                        + _COLUMNS
                        + ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                        (
                            seq,
                            event_id,
                            normalized.run_id,
                            normalized.attempt_id,
                            normalized.producer,
                            trust_tier(normalized.kind),
                            normalized.kind,
                            SCHEMA_VERSION,
                            normalized.occurred_at,
                            normalized.causation_id,
                            normalized.correlation_id,
                            payload_json,
                            digest,
                            prev_hash,
                            digest_record,
                        ),
                    )
                    event = Event(
                        seq=seq,
                        event_id=event_id,
                        run_id=normalized.run_id,
                        attempt_id=normalized.attempt_id,
                        producer=normalized.producer,
                        trust_tier=trust_tier(normalized.kind),
                        kind=normalized.kind,
                        schema_version=SCHEMA_VERSION,
                        occurred_at=normalized.occurred_at or "",
                        causation_id=normalized.causation_id,
                        correlation_id=normalized.correlation_id,
                        payload=dict(normalized.payload),
                        content_hash=digest,
                        prev_hash=prev_hash,
                        record_hash=digest_record,
                    )
                    prev_hash = digest_record
                    appended.append(event)
                self._conn.execute("COMMIT")
            except BaseException:
                self._conn.execute("ROLLBACK")
                raise
        return tuple(appended)

    # -- reads ----------------------------------------------------------
    def records(self, *, since_seq: int = 0, limit: int = -1) -> tuple[Event, ...]:
        with self._lock:
            rows = self._conn.execute(
                f"SELECT {_COLUMNS} FROM core_event WHERE seq > ? ORDER BY seq LIMIT ?",
                (since_seq, limit),
            ).fetchall()
        if any(row[2] != self.run_id for row in rows):
            raise EventCorruption("ledger belongs to another run")
        return tuple(_event_from_row(row) for row in rows)

    def latest_verdict(self) -> Event | None:
        with self._lock:
            row = self._conn.execute(
                f"SELECT {_COLUMNS} FROM core_event WHERE kind='verdict.recorded' "
                "AND run_id=? ORDER BY seq DESC LIMIT 1", (self.run_id,),
            ).fetchone()
        return _event_from_row(row) if row else None

    def head(self) -> tuple[int, str]:
        with self._lock:
            return self._head()

    def verify(self, records: Iterable[Event] | None = None) -> None:
        """Recompute the sequence and hash chain; raise on any drift."""
        previous = GENESIS_HASH
        expected_seq = 1
        for event in self.records() if records is None else records:
            if event.seq != expected_seq:
                raise EventCorruption(
                    f"sequence gap at {event.seq}: expected {expected_seq}"
                )
            if event.prev_hash != previous:
                raise EventCorruption(f"hash chain broken at seq {event.seq}")
            if event.run_id != self.run_id or event.trust_tier != trust_tier(event.kind):
                raise EventCorruption(f"event metadata mismatch at seq {event.seq}")
            recomputed = content_hash(
                NewEvent(
                    kind=event.kind,
                    producer=event.producer,
                    run_id=event.run_id,
                    payload=event.payload,
                    attempt_id=event.attempt_id,
                    causation_id=event.causation_id,
                    correlation_id=event.correlation_id,
                    event_id=event.event_id,
                    occurred_at=event.occurred_at,
                ).normalized(),
                event_id=event.event_id,
            )
            if event.content_hash != recomputed:
                raise EventCorruption(f"content hash mismatch at seq {event.seq}")
            expected_hash = record_hash(previous, event.content_hash)
            if event.record_hash != expected_hash:
                raise EventCorruption(f"record hash mismatch at seq {event.seq}")
            if event.schema_version != SCHEMA_VERSION:
                raise EventCorruption(f"schema drift at seq {event.seq}")
            previous = event.record_hash
            expected_seq += 1

    def close(self) -> None:
        with self._lock:
            self._conn.close()

    # -- internals ------------------------------------------------------
    def _head(self) -> tuple[int, str]:
        row = self._conn.execute(
            "SELECT seq, record_hash, run_id FROM core_event ORDER BY seq DESC LIMIT 1"
        ).fetchone()
        if row is None:
            return 0, GENESIS_HASH
        if row[2] != self.run_id:
            raise EventCorruption("ledger belongs to another run")
        return int(row[0]), str(row[1])

    def _by_event_id(self, event_id: str) -> Event | None:
        row = self._conn.execute(
            f"SELECT {_COLUMNS} FROM core_event WHERE event_id = ?", (event_id,)
        ).fetchone()
        return None if row is None else _event_from_row(row)
