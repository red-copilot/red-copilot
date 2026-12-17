import {
  closeSync,
  constants,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import {randomUUID} from "node:crypto";
import {dirname} from "node:path";
import {DatabaseSync} from "node:sqlite";
import {
  isAgentActor,
  isLosslessInt,
  isRecord,
  losslessIntText,
  parseJsonLossless,
  stringifyJsonLossless,
} from "./util.mts";
import type {Fields} from "./util.mts";
import {reduceEvent} from "./reducer.mts";

const KIND_COLLECTIONS: Record<string, string> = {
  entity: "entities",
  relation: "relations",
  observation: "observations",
  artifact: "artifacts",
  capability: "capabilities",
  hypothesis: "hypotheses",
  goal: "goals",
  action: "actions",
  constraint: "constraints",
  failure: "failures",
};
const COLLECTIONS = ["entities", "relations", "observations", "artifacts", "capabilities",
  "hypotheses", "goals", "actions", "constraints", "failures"] as const;

const SCHEMA = `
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
CREATE INDEX IF NOT EXISTS idx_world_events_kind ON world_events(kind, sequence);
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
INSERT OR IGNORE INTO world_meta(key, value) VALUES ('revision', '0');
`;

class StoreError extends Error {
  readonly errorName: string;
  constructor(name: string, message: string) {
    super(message);
    this.name = name;
    this.errorName = name;
  }
}

function emptySnapshot(revision = 0): Fields {
  const snapshot: Fields = {schema_version: "harness/world/v1", revision};
  for (const collection of COLLECTIONS) snapshot[collection] = {};
  return snapshot;
}

function deepEqual(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (isLosslessInt(left) || isLosslessInt(right)) {
    return isLosslessInt(left) && isLosslessInt(right) &&
      losslessIntText(left) === losslessIntText(right);
  }
  if (typeof left !== typeof right) return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) {
      return false;
    }
    return left.every((item, index) => deepEqual(item, right[index]));
  }
  if (isRecord(left) && isRecord(right)) {
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    if (leftKeys.length !== rightKeys.length) return false;
    for (const key of leftKeys) {
      if (!Object.prototype.hasOwnProperty.call(right, key)) return false;
      if (!deepEqual(left[key], right[key])) return false;
    }
    return true;
  }
  return false;
}

export interface StorePaths {
  db_path: string;
  export_event_path: string;
  snapshot_path: string;
  snapshot_interval: number;
}

export class WorldStore {
  readonly db: DatabaseSync;
  readonly paths: StorePaths;
  readonly snapshotInterval: number;

  constructor(paths: StorePaths) {
    this.paths = paths;
    this.snapshotInterval = Number(paths.snapshot_interval ?? 500);
    mkdirSync(dirname(paths.db_path), {recursive: true});
    this.db = new DatabaseSync(paths.db_path);
    this.db.exec("PRAGMA foreign_keys=ON");
    this.db.exec("PRAGMA busy_timeout=5000");
    this.db.exec("PRAGMA synchronous=FULL");
    this.db.exec("PRAGMA journal_mode=WAL");
    this.db.exec(SCHEMA);
  }

  close(): void {
    try { this.db.close(); } catch { /* already closed */ }
  }

  private revisionValue(): number {
    const row = this.db.prepare("SELECT value FROM world_meta WHERE key='revision'").get() as
      {value?: string} | undefined;
    return row?.value === undefined ? 0 : Number(row.value);
  }

  revision(): number {
    return this.revisionValue();
  }

  snapshot(): Fields {
    const snapshot = emptySnapshot(this.revisionValue());
    const rows = this.db.prepare(
      "SELECT kind, object_id, payload_json FROM world_objects ORDER BY kind, object_id",
    ).all() as Array<{kind: string; object_id: string; payload_json: string}>;
    for (const row of rows) {
      const collectionName = KIND_COLLECTIONS[row.kind];
      if (!collectionName) continue;
      const collection = snapshot[collectionName] as Record<string, Fields>;
      collection[row.object_id] = parseJsonLossless(row.payload_json) as Fields;
    }
    return snapshot;
  }

  private currentRecord(kind: string, objectId: string): Fields | null {
    const row = this.db.prepare(
      "SELECT payload_json FROM world_objects WHERE kind=? AND object_id=?",
    ).get(kind, objectId) as {payload_json?: string} | undefined;
    if (row?.payload_json === undefined) return null;
    return parseJsonLossless(row.payload_json) as Fields;
  }

  append(event: Fields, payloadJson: string, expectedRevision: number | null): Fields {
    const rawObject = event["object"];
    if (!isRecord(rawObject)) throw new StoreError("ValueError", "world events require object.id");
    const objectId = rawObject["id"];
    if (typeof objectId !== "string" || !objectId) {
      throw new StoreError("ValueError", "world events require object.id");
    }
    const kind = String(event["kind"] ?? "");
    const eventId = String(event["id"] ?? "");
    const actor = typeof event["actor"] === "string" ? event["actor"] : "harness";
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const currentRevision = this.revisionValue();
      const existing = this.db.prepare(
        "SELECT payload_json FROM world_events WHERE event_id=?",
      ).get(eventId) as {payload_json?: string} | undefined;
      if (existing !== undefined) {
        if (existing.payload_json !== payloadJson) {
          throw new StoreError(
            "ValueError",
            `world event id ${eventId} already exists with different payload`,
          );
        }
        this.db.exec("COMMIT");
        return {duplicate: true, revision: currentRevision};
      }
      if (expectedRevision !== null && expectedRevision !== currentRevision) {
        throw new StoreError(
          "WorldConflictError",
          `world revision conflict: expected ${expectedRevision}, current ${currentRevision}`,
        );
      }
      if (isAgentActor(actor)) {
        const prior = this.currentRecord(kind, objectId);
        if (prior !== null) {
          const provenance = isRecord(prior["provenance"]) ? prior["provenance"] : {};
          if (provenance["actor"] !== actor) {
            throw new StoreError("ValueError", "only the owner may change another World record");
          }
        }
      }
      const reduced = reduceEvent(event);
      const newRevision = currentRevision + 1;
      const op = reduced.op;
      this.db.prepare(
        "INSERT INTO world_events(event_id, schema_version, ts, kind, op, object_id, " +
          "payload_json, actor, source_event_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
      ).run(
        eventId,
        String(event["schema_version"] ?? "harness/world/v1"),
        String(event["ts"] ?? ""),
        reduced.kind,
        op,
        objectId,
        payloadJson,
        actor,
        typeof event["source_event_id"] === "string" ? event["source_event_id"] : null,
      );
      if (op === "remove") {
        this.db.prepare("DELETE FROM world_objects WHERE kind=? AND object_id=?")
          .run(reduced.kind, objectId);
      } else {
        const recordJson = stringifyJsonLossless(reduced.object);
        this.db.prepare(
          "INSERT INTO world_objects(kind, object_id, revision, payload_json) " +
            "VALUES (?, ?, ?, ?) ON CONFLICT(kind, object_id) DO UPDATE SET " +
            "revision=excluded.revision, payload_json=excluded.payload_json",
        ).run(reduced.kind, objectId, newRevision, recordJson);
      }
      this.db.prepare("UPDATE world_meta SET value=? WHERE key='revision'")
        .run(String(newRevision));
      this.db.exec("COMMIT");
      return {
        duplicate: false,
        revision: newRevision,
        previous_revision: currentRevision,
        kind: reduced.kind,
        op,
        object_id: objectId,
        record: reduced.object,
      };
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* no active transaction */ }
      throw error;
    }
  }

  events(limit: number | null, afterSequence: number | null): string[] {
    let query = "SELECT payload_json FROM world_events";
    const params: number[] = [];
    if (afterSequence !== null) {
      query += " WHERE sequence > ?";
      params.push(afterSequence);
    }
    query += " ORDER BY sequence";
    if (limit !== null) {
      query += " LIMIT ?";
      params.push(limit);
    }
    const rows = this.db.prepare(query).all(...params) as Array<{payload_json: string}>;
    return rows.map((row) => row.payload_json);
  }

  sequencedEvents(limit: number | null, afterSequence: number | null): Array<[number, string]> {
    let query = "SELECT sequence, payload_json FROM world_events";
    const params: number[] = [];
    if (afterSequence !== null) {
      query += " WHERE sequence > ?";
      params.push(afterSequence);
    }
    query += " ORDER BY sequence";
    if (limit !== null) {
      query += " LIMIT ?";
      params.push(limit);
    }
    const rows = this.db.prepare(query).all(...params) as Array<
      {sequence: number; payload_json: string}
    >;
    return rows.map((row) => [Number(row.sequence), row.payload_json]);
  }

  replay(): Fields {
    const snapshot = emptySnapshot(0);
    const rows = this.db.prepare(
      "SELECT payload_json FROM world_events ORDER BY sequence",
    ).all() as Array<{payload_json: string}>;
    for (const row of rows) {
      const event = parseJsonLossless(row.payload_json) as Fields;
      const reduced = reduceEvent(event);
      const collectionName = KIND_COLLECTIONS[reduced.kind];
      if (!collectionName) continue;
      const collection = snapshot[collectionName] as Record<string, Fields>;
      const objectId = String(reduced.object["id"]);
      if (reduced.op === "remove") delete collection[objectId];
      else collection[objectId] = reduced.object;
      snapshot["revision"] = Number(snapshot["revision"]) + 1;
    }
    return snapshot;
  }

  exportData(): {events_text: string; snapshot_text: string} {
    const rows = this.db.prepare(
      "SELECT payload_json FROM world_events ORDER BY sequence",
    ).all() as Array<{payload_json: string}>;
    const eventsText = rows.map((row) => row.payload_json + "\n").join("");
    const snapshotText = stringifyJsonLossless(this.snapshot(), 2) + "\n";
    return {events_text: eventsText, snapshot_text: snapshotText};
  }

  flushExports(): void {
    const data = this.exportData();
    const tempEvents = this.paths.export_event_path + ".tmp";
    const tempSnapshot = this.paths.snapshot_path + ".tmp";
    const publish = this.paths.export_event_path;
    const snapshot = this.paths.snapshot_path;
    mkdirSync(dirname(publish), {recursive: true});
    mkdirSync(dirname(snapshot), {recursive: true});
    try {
      writeDurableText(tempEvents, data.events_text);
      writeDurableText(tempSnapshot, data.snapshot_text);
      renameSync(tempEvents, publish);
      renameSync(tempSnapshot, snapshot);
      fsyncDirectory(dirname(publish));
    } finally {
      removeIfExists(tempEvents);
      removeIfExists(tempSnapshot);
    }
  }

  importLegacy(): null {
    if (this.revision() !== 0) return null;
    let text: string;
    try {
      text = readFileSync(this.paths.export_event_path, "utf8");
    } catch (error) {
      if (errorCode(error) === "ENOENT") return null;
      throw new StoreError("OSError", errorMessage(error));
    }
    const events: Fields[] = [];
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      let parsed: unknown;
      try {
        parsed = parseJsonLossless(line);
      } catch {
        throw new StoreError("ValueError", "invalid legacy world event");
      }
      if (!isRecord(parsed)) {
        throw new StoreError("ValueError", "invalid legacy world event");
      }
      const event: Fields = {...parsed};
      if (event["schema_version"] === undefined) event["schema_version"] = "harness/world/v1";
      if (event["schema_version"] !== "harness/world/v1") {
        throw new StoreError("ValueError", "invalid legacy world event");
      }
      const kind = event["kind"];
      if (typeof kind !== "string" || !Object.hasOwn(KIND_COLLECTIONS, kind)) {
        throw new StoreError("ValueError", "invalid legacy world event");
      }
      if (event["op"] === undefined) event["op"] = "upsert";
      if (event["op"] !== "upsert" && event["op"] !== "remove") {
        throw new StoreError("ValueError", "invalid legacy world event");
      }
      if (event["id"] === undefined) event["id"] = `wevt_${randomUUID().replaceAll("-", "")}`;
      if (typeof event["id"] !== "string") {
        throw new StoreError("ValueError", "invalid legacy world event");
      }
      if (event["ts"] === undefined) event["ts"] = new Date().toISOString();
      if (typeof event["ts"] !== "string") {
        throw new StoreError("ValueError", "invalid legacy world event");
      }
      if (event["actor"] === undefined) event["actor"] = "harness";
      if (typeof event["actor"] !== "string") {
        throw new StoreError("ValueError", "invalid legacy world event");
      }
      if (event["source_event_id"] === undefined) event["source_event_id"] = null;
      if (
        event["source_event_id"] !== null && typeof event["source_event_id"] !== "string"
      ) {
        throw new StoreError("ValueError", "invalid legacy world event");
      }
      if (!isRecord(event["object"])) {
        throw new StoreError("ValueError", "invalid legacy world event");
      }
      try {
        reduceEvent(event);
      } catch {
        throw new StoreError("ValueError", "invalid legacy world event");
      }
      events.push(event);
    }
    for (const event of events) {
      this.append(event, stringifyJsonLossless(event), null);
    }
    return null;
  }

  backup(destination: string): null {
    this.flushExports();
    mkdirSync(dirname(destination), {recursive: true});
    removeIfExists(destination);
    const escaped = destination.replaceAll("'", "''");
    this.db.exec(`VACUUM INTO '${escaped}'`);
    let fd = -1;
    try {
      fd = openSync(destination, constants.O_RDONLY);
      fsyncSync(fd);
    } finally {
      if (fd >= 0) closeSync(fd);
    }
    fsyncDirectory(dirname(destination));
    return null;
  }

  integrity(): Fields {
    this.db.exec("BEGIN");
    let sqliteResults: string[] = [];
    let materialized: Fields;
    let replayed: Fields;
    let eventCount = 0;
    try {
      sqliteResults = (this.db.prepare("PRAGMA integrity_check").all() as Array<Record<string, unknown>>)
        .map((row) => String(Object.values(row)[0]));
      materialized = this.snapshot();
      replayed = this.replay();
      const countRow = this.db.prepare("SELECT COUNT(*) AS count FROM world_events").get() as
        {count?: number | bigint} | undefined;
      eventCount = Number(countRow?.count ?? 0);
    } finally {
      try { this.db.exec("COMMIT"); } catch { /* no active transaction */ }
    }
    const issues: string[] = [];
    if (sqliteResults.length !== 1 || sqliteResults[0] !== "ok") {
      issues.push("sqlite_integrity_check_failed");
    }
    if (!deepEqual(replayed, materialized)) issues.push("event_replay_mismatch");
    if (statSyncExist(this.paths.snapshot_path)) {
      try {
        const exported = parseJsonLossless(readFileSync(this.paths.snapshot_path, "utf8")) as unknown;
        if (!deepEqual(exported, materialized)) issues.push("snapshot_mismatch");
      } catch {
        issues.push("snapshot_corrupt");
      }
    }
    if (statSyncExist(this.paths.export_event_path)) {
      try {
        const replayedExport = emptySnapshot(0);
        const text = readFileSync(this.paths.export_event_path, "utf8");
        for (const line of text.split(/\r?\n/)) {
          if (!line.trim()) continue;
          const event = parseJsonLossless(line) as Fields;
          const reduced = reduceEvent(event);
          const collectionName = KIND_COLLECTIONS[reduced.kind];
          if (!collectionName) continue;
          const collection = replayedExport[collectionName] as Record<string, Fields>;
          const objectId = String(reduced.object["id"]);
          if (reduced.op === "remove") delete collection[objectId];
          else collection[objectId] = reduced.object;
          replayedExport["revision"] = Number(replayedExport["revision"]) + 1;
        }
        if (!deepEqual(replayedExport, materialized)) issues.push("event_export_mismatch");
      } catch {
        issues.push("event_export_corrupt");
      }
    }
    return {
      ok: issues.length === 0,
      sqlite: sqliteResults,
      revision: materialized["revision"],
      event_count: eventCount,
      issues,
    };
  }

  compact(): void {
    this.db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
    this.db.exec("VACUUM");
  }
}

function statSyncExist(path: string): boolean {
  try {
    statSync(path);
    return true;
  } catch {
    return false;
  }
}

function flag(name: string): number {
  return (constants as Record<string, number | undefined>)[name] ?? 0;
}

function errorCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as {code?: unknown}).code;
    if (typeof code === "string") return code;
  }
  return undefined;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function removeIfExists(path: string): void {
  try {
    unlinkSync(path);
  } catch (error) {
    if (errorCode(error) !== "ENOENT") throw error;
  }
}

function writeDurableText(path: string, text: string): void {
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC | flag("O_CLOEXEC");
  let fd = -1;
  try {
    fd = openSync(path, flags, 0o666);
    const data = Buffer.from(text, "utf8");
    let offset = 0;
    while (offset < data.length) {
      const written = writeSync(fd, data, offset, data.length - offset);
      if (written <= 0) throw new Error("short write");
      offset += written;
    }
    fsyncSync(fd);
    closeSync(fd);
    fd = -1;
  } finally {
    if (fd >= 0) closeSync(fd);
  }
}

function fsyncDirectory(path: string): void {
  const flags = constants.O_RDONLY | constants.O_DIRECTORY | flag("O_CLOEXEC");
  const fd = openSync(path, flags);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
