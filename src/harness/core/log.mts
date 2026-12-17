import {mkdirSync} from "node:fs";
import {dirname} from "node:path";
import {randomUUID} from "node:crypto";
import {DatabaseSync} from "node:sqlite";
import {
  EventConflict,
  EventCorruption,
  InvalidEvent,
  SCHEMA_VERSION,
  GENESIS_HASH,
  canonicalJson,
  contentHashForPayload,
  legacyContentHashForPayload,
  normalizeNewEvent,
  recordHash,
  trustTier,
} from "./events.mts";
import type {Event, NewEvent, NormalizedEvent} from "./events.mts";

const TABLE = `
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
`;

const COLUMNS =
  "seq, event_id, run_id, attempt_id, producer, trust_tier, kind, " +
  "schema_version, occurred_at, causation_id, correlation_id, payload, " +
  "content_hash, prev_hash, record_hash";

interface Row {
  seq: number;
  event_id: string;
  run_id: string;
  attempt_id: string | null;
  producer: string;
  trust_tier: string;
  kind: string;
  schema_version: string;
  occurred_at: string;
  causation_id: string | null;
  correlation_id: string | null;
  payload: string;
  content_hash: string;
  prev_hash: string;
  record_hash: string;
}

function rowToEvent(row: Row): Event {
  return {
    seq: Number(row.seq),
    event_id: String(row.event_id),
    run_id: String(row.run_id),
    attempt_id: row.attempt_id,
    producer: String(row.producer),
    trust_tier: String(row.trust_tier),
    kind: String(row.kind),
    schema_version: String(row.schema_version),
    occurred_at: String(row.occurred_at),
    causation_id: row.causation_id,
    correlation_id: row.correlation_id,
    payload: JSON.parse(String(row.payload)) as Record<string, unknown>,
    content_hash: String(row.content_hash),
    prev_hash: String(row.prev_hash),
    record_hash: String(row.record_hash),
  };
}

function pyRepr(value: string): string {
  return `'${value.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`;
}

export class EventLog {
  readonly path: string;
  readonly run_id: string;
  private readonly db: DatabaseSync;

  constructor(path: string, runId: string, readOnly = false) {
    if (!runId) throw new InvalidEvent("run_id is required");
    this.path = path;
    this.run_id = runId;
    if (!readOnly) mkdirSync(dirname(path), {recursive: true});
    this.db = new DatabaseSync(path, {readOnly});
    try {
      if (readOnly) {
        this.db.exec("PRAGMA trusted_schema=OFF");
      } else {
        this.db.exec("PRAGMA journal_mode=WAL");
        this.db.exec("PRAGMA synchronous=FULL");
        this.db.exec(TABLE);
        this.db.exec(
          "CREATE INDEX IF NOT EXISTS core_verdict ON core_event(seq) " +
            "WHERE kind='verdict.recorded'",
        );
        this.db.exec(
          "CREATE INDEX IF NOT EXISTS core_event_run ON core_event (run_id, seq)",
        );
      }
      const foreign = this.db.prepare(
        "SELECT 1 AS present FROM core_event WHERE run_id <> ? LIMIT 1",
      ).get(runId);
      if (foreign !== undefined) {
        throw new EventCorruption("ledger belongs to another run");
      }
    } catch (error) {
      try { this.db.close(); } catch { /* already closed */ }
      throw error;
    }
  }

  append(event: NewEvent): Event {
    return this.appendBatch([event])[0] as Event;
  }

  appendBatch(events: readonly NewEvent[]): Event[] {
    const prepared: Array<{
      normalized: NormalizedEvent;
      event_id: string;
      digest: string;
      payload_json: string;
      explicit_occurred_at: boolean;
    }> = [];
    for (const raw of events) {
      const normalized = normalizeNewEvent(raw);
      if (normalized.run_id !== this.run_id) {
        throw new InvalidEvent(
          `event run_id ${pyRepr(normalized.run_id)} != log run_id ${pyRepr(this.run_id)}`,
        );
      }
      const eventId = normalized.event_id ?? `evt_${randomUUID().replaceAll("-", "")}`;
      let payloadJson: string;
      try {
        payloadJson = canonicalJson(normalized.payload);
      } catch (error) {
        throw new InvalidEvent(
          `payload is not canonical JSON: ${(error as Error).message}`,
        );
      }
      const digest = contentHashForPayload(normalized, eventId, payloadJson);
      prepared.push({
        normalized,
        event_id: eventId,
        digest,
        payload_json: payloadJson,
        explicit_occurred_at: raw.occurred_at !== undefined,
      });
    }
    if (prepared.length === 0) return [];
    this.db.exec("BEGIN IMMEDIATE");
    try {
      let [seq, prevHash] = this.readHead();
      const appended: Event[] = [];
      for (const item of prepared) {
        const existing = this.byEventId(item.event_id);
        if (existing !== undefined) {
          const normalized = item.normalized;
          const sameContent =
            existing.kind === normalized.kind &&
            existing.producer === normalized.producer &&
            existing.run_id === normalized.run_id &&
            existing.attempt_id === normalized.attempt_id &&
            existing.causation_id === normalized.causation_id &&
            existing.correlation_id === normalized.correlation_id &&
            existing.schema_version === SCHEMA_VERSION &&
            canonicalJson(existing.payload) === item.payload_json &&
            (!item.explicit_occurred_at || existing.occurred_at === normalized.occurred_at);
          if (!sameContent) {
            throw new EventConflict(
              `event_id ${pyRepr(item.event_id)} reused with different content`,
            );
          }
          appended.push(existing);
          continue;
        }
        seq += 1;
        const recordDigest = recordHash(prevHash, item.digest);
        const {normalized} = item;
        this.db.prepare(
          "INSERT INTO core_event (" + COLUMNS + ") VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        ).run(
          seq,
          item.event_id,
          normalized.run_id,
          normalized.attempt_id,
          normalized.producer,
          trustTier(normalized.kind),
          normalized.kind,
          SCHEMA_VERSION,
          normalized.occurred_at,
          normalized.causation_id,
          normalized.correlation_id,
          item.payload_json,
          item.digest,
          prevHash,
          recordDigest,
        );
        const event: Event = {
          seq,
          event_id: item.event_id,
          run_id: normalized.run_id,
          attempt_id: normalized.attempt_id,
          producer: normalized.producer,
          trust_tier: trustTier(normalized.kind),
          kind: normalized.kind,
          schema_version: SCHEMA_VERSION,
          occurred_at: normalized.occurred_at,
          causation_id: normalized.causation_id,
          correlation_id: normalized.correlation_id,
          payload: {...normalized.payload},
          content_hash: item.digest,
          prev_hash: prevHash,
          record_hash: recordDigest,
        };
        prevHash = recordDigest;
        appended.push(event);
      }
      this.db.exec("COMMIT");
      return appended;
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* no active transaction */ }
      throw error;
    }
  }

  records(options: {sinceSeq?: number; limit?: number} = {}): Event[] {
    const sinceSeq = options.sinceSeq ?? 0;
    const limit = options.limit ?? -1;
    const rows = this.db.prepare(
      `SELECT ${COLUMNS} FROM core_event WHERE seq > ? ORDER BY seq LIMIT ?`,
    ).all(sinceSeq, limit) as unknown as Row[];
    if (rows.some((row) => row.run_id !== this.run_id)) {
      throw new EventCorruption("ledger belongs to another run");
    }
    return rows.map(rowToEvent);
  }

  latestVerdict(): Event | null {
    const row = this.db.prepare(
      `SELECT ${COLUMNS} FROM core_event WHERE kind='verdict.recorded' ` +
        "AND run_id=? ORDER BY seq DESC LIMIT 1",
    ).get(this.run_id) as unknown as Row | undefined;
    return row === undefined ? null : rowToEvent(row);
  }

  head(): [number, string] {
    return this.readHead();
  }

  verify(records?: readonly Event[]): void {
    let previous = GENESIS_HASH;
    let expectedSeq = 1;
    const rows = records === undefined ? this.records() : records;
    for (const event of rows) {
      if (event.seq !== expectedSeq) {
        throw new EventCorruption(
          `sequence gap at ${event.seq}: expected ${expectedSeq}`,
        );
      }
      if (event.prev_hash !== previous) {
        throw new EventCorruption(`hash chain broken at seq ${event.seq}`);
      }
      if (event.run_id !== this.run_id || event.trust_tier !== trustTier(event.kind)) {
        throw new EventCorruption(`event metadata mismatch at seq ${event.seq}`);
      }
      const normalized = normalizeNewEvent({
        kind: event.kind,
        producer: event.producer,
        run_id: event.run_id,
        payload: event.payload,
        attempt_id: event.attempt_id,
        causation_id: event.causation_id,
        correlation_id: event.correlation_id,
        event_id: event.event_id,
        occurred_at: event.occurred_at,
      });
      const payloadJson = canonicalJson(normalized.payload);
      const recomputed = contentHashForPayload(normalized, event.event_id, payloadJson);
      if (event.content_hash !== recomputed) {
        const legacy = legacyContentHashForPayload(normalized, event.event_id, payloadJson);
        if (event.content_hash !== legacy) {
          throw new EventCorruption(`content hash mismatch at seq ${event.seq}`);
        }
      }
      const expectedHash = recordHash(previous, event.content_hash);
      if (event.record_hash !== expectedHash) {
        throw new EventCorruption(`record hash mismatch at seq ${event.seq}`);
      }
      if (event.schema_version !== SCHEMA_VERSION) {
        throw new EventCorruption(`schema drift at seq ${event.seq}`);
      }
      previous = event.record_hash;
      expectedSeq += 1;
    }
  }

  close(): void {
    this.db.close();
  }

  private readHead(): [number, string] {
    const row = this.db.prepare(
      "SELECT seq, record_hash, run_id FROM core_event ORDER BY seq DESC LIMIT 1",
    ).get() as {seq: number; record_hash: string; run_id: string} | undefined;
    if (row === undefined) return [0, GENESIS_HASH];
    if (row.run_id !== this.run_id) {
      throw new EventCorruption("ledger belongs to another run");
    }
    return [Number(row.seq), String(row.record_hash)];
  }

  private byEventId(eventId: string): Event | undefined {
    const row = this.db.prepare(
      `SELECT ${COLUMNS} FROM core_event WHERE event_id = ?`,
    ).get(eventId) as unknown as Row | undefined;
    return row === undefined ? undefined : rowToEvent(row);
  }
}
