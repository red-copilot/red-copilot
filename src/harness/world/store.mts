import {
  chmodSync,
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
import {isUtf8} from "node:buffer";
import {randomUUID} from "node:crypto";
import {dirname, resolve} from "node:path";
import {DatabaseSync} from "node:sqlite";
import {
  canonicalJson,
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

const HYPOTHESIS_STATUSES = new Set(["open", "supported", "refuted", "superseded"]);
const GOAL_STATUSES = new Set(["pending", "active", "completed", "failed", "abandoned"]);
const ACTION_STATUSES = new Set(["planned", "running", "succeeded", "failed", "unknown"]);
const CONSTRAINT_STATUSES = new Set(["active", "satisfied", "violated", "expired"]);
const BLOCKED_BY = new Set([
  "missing_credential",
  "missing_session",
  "missing_privilege",
  "target_scope",
]);
const TIMESTAMP_RE =
  /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})$/;
const EVENT_TIMESTAMP_RE =
  /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?$/;

function invalidRecord(message: string): never {
  throw new StoreError("ValueError", `invalid world record: ${message}`);
}

function isOptionalString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isUnitNumber(value: unknown): value is number {
  return isFiniteNumber(value) && value >= 0 && value <= 1;
}

function isTimestamp(value: unknown): value is string {
  return typeof value === "string" && TIMESTAMP_RE.test(value) &&
    Number.isFinite(Date.parse(value));
}

function isEventTimestamp(value: unknown): value is string {
  return typeof value === "string" && EVENT_TIMESTAMP_RE.test(value) &&
    Number.isFinite(Date.parse(value));
}

function parseLegacyEvent(
  line: string,
  defaultTs: string,
): {event: Fields; payloadJson: string} {
  const invalid = (): never => {
    throw new StoreError("ValueError", "invalid legacy world event");
  };
  let parsed: unknown;
  try {
    parsed = parseJsonLossless(line);
  } catch {
    return invalid();
  }
  if (!isRecord(parsed)) return invalid();
  const raw = parsed as Fields;
  const schemaVersion = raw["schema_version"] ?? "harness/world/v1";
  if (schemaVersion !== "harness/world/v1") return invalid();
  const kind = raw["kind"];
  if (typeof kind !== "string" || !Object.hasOwn(KIND_COLLECTIONS, kind)) return invalid();
  const op = raw["op"] ?? "upsert";
  if (op !== "upsert" && op !== "remove") return invalid();
  const id = raw["id"] ?? `wevt_${randomUUID().replaceAll("-", "")}`;
  if (typeof id !== "string") return invalid();
  const ts = raw["ts"] ?? defaultTs;
  if (!isEventTimestamp(ts)) return invalid();
  const actor = raw["actor"] ?? "harness";
  if (typeof actor !== "string") return invalid();
  const sourceEventId = raw["source_event_id"] ?? null;
  if (sourceEventId !== null && typeof sourceEventId !== "string") return invalid();
  const object = raw["object"];
  if (!isRecord(object)) return invalid();
  const preliminary: Fields = {
    schema_version: "harness/world/v1",
    id,
    ts,
    kind,
    op,
    object,
    actor,
    source_event_id: sourceEventId,
  };
  const reduced = (() => {
    try {
      return reduceEvent(preliminary);
    } catch {
      return invalid();
    }
  })();
  let canonicalObject: Fields;
  if (op === "remove") {
    canonicalObject = {id: reduced.object["id"]};
  } else {
    try {
      validateRecord(kind, reduced.object);
    } catch {
      return invalid();
    }
    canonicalObject = reduced.object;
  }
  const canonical: Fields = {
    schema_version: "harness/world/v1",
    id,
    ts,
    kind,
    op,
    object: canonicalObject,
    actor,
    source_event_id: sourceEventId,
  };
  return {event: canonical, payloadJson: canonicalJson(canonical)};
}

function validateLinkList(value: readonly unknown[], name: string): void {
  const seen = new Set<string>();
  for (const item of value) {
    if (!isNonEmptyString(item) || seen.has(item)) {
      invalidRecord(`${name} must contain unique non-empty IDs`);
    }
    seen.add(item);
  }
}

function validateAttributes(record: Fields): void {
  if (!isRecord(record["attributes"])) invalidRecord("attributes must be an object");
}

function validateProvenance(record: Fields): void {
  const provenance = record["provenance"];
  if (!isRecord(provenance)) invalidRecord("provenance must be an object");
  for (const field of ["actor", "source", "event_id", "source_event_id"]) {
    if (!isOptionalString(provenance[field])) {
      invalidRecord(`provenance.${field} must be a string or null`);
    }
  }
}

function validateRecord(kind: string, record: Fields): void {
  validateProvenance(record);
  for (const field of ["observed_at", "valid_from", "expires_at"]) {
    const value = record[field];
    if (value !== null && !isTimestamp(value)) {
      invalidRecord(`${field} must be a timezone-aware timestamp or null`);
    }
  }
  const validFrom = record["valid_from"];
  const expiresAt = record["expires_at"];
  if (
    isTimestamp(validFrom) && isTimestamp(expiresAt) &&
    Date.parse(expiresAt) < Date.parse(validFrom)
  ) {
    invalidRecord("expires_at must be greater than or equal to valid_from");
  }
  validateLinkList(record["supersedes"] as unknown[], "supersedes");
  validateLinkList(record["contradicts"] as unknown[], "contradicts");
  if (kind !== "observation") validateAttributes(record);
  switch (kind) {
    case "entity":
      if (!isNonEmptyString(record["type"])) invalidRecord("type must be non-empty");
      break;
    case "relation":
      if (typeof record["source"] !== "string" || typeof record["target"] !== "string") {
        invalidRecord("relation source and target must be strings");
      }
      if (!isNonEmptyString(record["type"])) invalidRecord("type must be non-empty");
      break;
    case "observation": {
      if (!isNonEmptyString(record["type"])) invalidRecord("type must be non-empty");
      if (!isRecord(record["content"])) invalidRecord("content must be an object");
      const confidence = record["confidence"];
      if (confidence !== null && !isUnitNumber(confidence)) {
        invalidRecord("confidence must be null or between 0 and 1");
      }
      if (!isOptionalString(record["source"])) {
        invalidRecord("source must be a string or null");
      }
      break;
    }
    case "artifact":
      if (!isNonEmptyString(record["type"])) invalidRecord("type must be non-empty");
      if (!isOptionalString(record["uri"])) invalidRecord("uri must be a string or null");
      break;
    case "capability":
      if (!isNonEmptyString(record["type"])) invalidRecord("type must be non-empty");
      for (const field of ["subject", "scope"]) {
        if (!isOptionalString(record[field])) {
          invalidRecord(`${field} must be a string or null`);
        }
      }
      break;
    case "hypothesis": {
      if (!isNonEmptyString(record["statement"])) invalidRecord("statement must be non-empty");
      if (!isUnitNumber(record["confidence"])) {
        invalidRecord("confidence must be between 0 and 1");
      }
      if (
        typeof record["status"] !== "string" || !HYPOTHESIS_STATUSES.has(record["status"])
      ) {
        invalidRecord("hypothesis status is invalid");
      }
      const blockedBy = record["blocked_by"];
      if (!Array.isArray(blockedBy)) invalidRecord("blocked_by must be a list");
      const seen = new Set<string>();
      for (const item of blockedBy) {
        if (typeof item !== "string" || !BLOCKED_BY.has(item) || seen.has(item)) {
          invalidRecord("blocked_by is invalid");
        }
        seen.add(item);
      }
      break;
    }
    case "goal":
      if (!isNonEmptyString(record["description"])) invalidRecord("description must be non-empty");
      if (typeof record["status"] !== "string" || !GOAL_STATUSES.has(record["status"])) {
        invalidRecord("goal status is invalid");
      }
      if (!isUnitNumber(record["priority"])) {
        invalidRecord("priority must be between 0 and 1");
      }
      if (!isOptionalString(record["parent_id"])) {
        invalidRecord("parent_id must be a string or null");
      }
      break;
    case "action":
      if (!isNonEmptyString(record["type"])) invalidRecord("type must be non-empty");
      if (typeof record["status"] !== "string" || !ACTION_STATUSES.has(record["status"])) {
        invalidRecord("action status is invalid");
      }
      if (!isOptionalString(record["target"])) invalidRecord("target must be a string or null");
      break;
    case "constraint":
      if (!isNonEmptyString(record["type"])) invalidRecord("type must be non-empty");
      if (!isNonEmptyString(record["description"])) invalidRecord("description must be non-empty");
      if (
        typeof record["status"] !== "string" || !CONSTRAINT_STATUSES.has(record["status"])
      ) {
        invalidRecord("constraint status is invalid");
      }
      if (!isOptionalString(record["scope"])) invalidRecord("scope must be a string or null");
      break;
    case "failure":
      if (!isNonEmptyString(record["type"])) invalidRecord("type must be non-empty");
      if (!isNonEmptyString(record["message"])) invalidRecord("message must be non-empty");
      if (!isOptionalString(record["action_id"])) {
        invalidRecord("action_id must be a string or null");
      }
      if (record["recoverable"] !== null && typeof record["recoverable"] !== "boolean") {
        invalidRecord("recoverable must be a boolean or null");
      }
      break;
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
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = this.appendInside(event, payloadJson, expectedRevision);
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* no active transaction */ }
      throw error;
    }
  }

  private appendInside(
    event: Fields,
    payloadJson: string,
    expectedRevision: number | null,
  ): Fields {
    const rawObject = event["object"];
    if (!isRecord(rawObject)) throw new StoreError("ValueError", "world events require object.id");
    const objectId = rawObject["id"];
    if (typeof objectId !== "string" || !objectId) {
      throw new StoreError("ValueError", "world events require object.id");
    }
    const kind = String(event["kind"] ?? "");
    const eventId = String(event["id"] ?? "");
    const actor = typeof event["actor"] === "string" ? event["actor"] : "harness";
    if (
      event["ts"] !== undefined &&
      (typeof event["ts"] !== "string" || !isTimestamp(event["ts"]))
    ) {
      throw new StoreError("ValueError", "world event timestamp is invalid");
    }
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
    if (reduced.op !== "remove") validateRecord(reduced.kind, reduced.object);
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
    return {
      duplicate: false,
      revision: newRevision,
      previous_revision: currentRevision,
      kind: reduced.kind,
      op,
      object_id: objectId,
      record: reduced.object,
    };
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
    try {
      const data = this.exportData();
      const publish = this.paths.export_event_path;
      const snapshot = this.paths.snapshot_path;
      const suffix = `${randomUUID().replaceAll("-", "")}.tmp`;
      const tempEvents = `${publish}.${suffix}`;
      const tempSnapshot = `${snapshot}.${suffix}`;
      mkdirSync(dirname(publish), {recursive: true});
      mkdirSync(dirname(snapshot), {recursive: true});
      let eventsPublished = false;
      let snapshotPublished = false;
      try {
        writeDurableText(tempEvents, data.events_text);
        writeDurableText(tempSnapshot, data.snapshot_text);
        renameSync(tempEvents, publish);
        eventsPublished = true;
        renameSync(tempSnapshot, snapshot);
        snapshotPublished = true;
        fsyncDirectory(dirname(publish));
        if (dirname(snapshot) !== dirname(publish)) fsyncDirectory(dirname(snapshot));
      } finally {
        if (!eventsPublished) removeIfExistsQuietly(tempEvents);
        if (!snapshotPublished) removeIfExistsQuietly(tempSnapshot);
      }
    } catch (error) {
      mapStoreError(error);
    }
  }

  importLegacy(): null {
    if (this.revision() !== 0) return null;
    let bytes: Buffer;
    try {
      bytes = readFileSync(this.paths.export_event_path);
    } catch (error) {
      if (errorCode(error) === "ENOENT") return null;
      mapStoreError(error);
    }
    if (!isUtf8(bytes)) {
      throw new StoreError("ValueError", "invalid legacy world event");
    }
    const text = bytes.toString("utf8");
    const defaultTs = new Date().toISOString();
    const events: Array<{event: Fields; payloadJson: string}> = [];
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      events.push(parseLegacyEvent(line, defaultTs));
    }
    if (events.length === 0) return null;
    this.db.exec("BEGIN IMMEDIATE");
    try {
      if (this.revisionValue() !== 0) {
        this.db.exec("ROLLBACK");
        return null;
      }
      for (const parsed of events) {
        this.appendInside(parsed.event, parsed.payloadJson, null);
      }
      this.db.exec("COMMIT");
    } catch (error) {
      try { this.db.exec("ROLLBACK"); } catch { /* no active transaction */ }
      throw error;
    }
    return null;
  }

  backup(destination: string): null {
    try {
      if (!destination) throw new StoreError("ValueError", "backup destination is required");
      this.flushExports();
      const dest = resolve(destination);
      const sourcePaths = new Set<string>();
      for (const path of [
        this.paths.db_path,
        this.paths.export_event_path,
        this.paths.snapshot_path,
      ]) {
        const resolved = resolve(path);
        sourcePaths.add(resolved);
        for (const suffix of ["-wal", "-shm", "-journal"]) sourcePaths.add(resolved + suffix);
      }
      if (sourcePaths.has(dest)) {
        throw new StoreError(
          "ValueError",
          "backup destination must not overwrite the source world database",
        );
      }
      for (const suffix of ["-wal", "-shm", "-journal"]) {
        if (statSyncExist(dest + suffix)) {
          throw new StoreError("ValueError", "backup destination is in use");
        }
      }
      const destDir = dirname(dest);
      mkdirSync(destDir, {recursive: true});
      let existingMode: number | null = null;
      try {
        existingMode = statSync(dest).mode & 0o777;
      } catch (error) {
        if (errorCode(error) !== "ENOENT") throw error;
      }
      const temp = `${dest}.${randomUUID().replaceAll("-", "")}.tmp`;
      let tempCreated = false;
      try {
        const escaped = temp.replaceAll("'", "''");
        this.db.exec(`VACUUM INTO '${escaped}'`);
        tempCreated = true;
        let fd = -1;
        try {
          fd = openSync(
            temp,
            constants.O_RDONLY | requiredFlag("O_NOFOLLOW") | flag("O_CLOEXEC"),
          );
          fsyncSync(fd);
        } finally {
          if (fd >= 0) closeSync(fd);
        }
        chmodSync(temp, existingMode ?? 0o600);
        renameSync(temp, dest);
        tempCreated = false;
        fsyncDirectory(destDir);
      } finally {
        if (tempCreated) removeIfExistsQuietly(temp);
      }
      return null;
    } catch (error) {
      mapStoreError(error);
    }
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

function requiredFlag(name: string): number {
  const value = flag(name);
  if (value === 0) {
    throw new StoreError("OSError", `platform does not support ${name}`);
  }
  return value;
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

function mapStoreError(error: unknown): never {
  if (error instanceof StoreError) throw error;
  const code = errorCode(error);
  let name = "OSError";
  if (code === "ENOENT") name = "FileNotFoundError";
  else if (code === "EEXIST") name = "FileExistsError";
  else if (code === "EACCES" || code === "EPERM") name = "PermissionError";
  else if (code === "ENOTDIR") name = "NotADirectoryError";
  else if (code === "EISDIR") name = "IsADirectoryError";
  throw new StoreError(name, errorMessage(error));
}

function removeIfExistsQuietly(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // Only ever called for unique temporary files owned by this operation.
  }
}

function writeDurableText(path: string, text: string): void {
  const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL |
    requiredFlag("O_NOFOLLOW") | flag("O_CLOEXEC");
  let fd = -1;
  let created = false;
  try {
    fd = openSync(path, flags, 0o600);
    created = true;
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
  } catch (error) {
    if (fd >= 0) {
      try { closeSync(fd); } catch { /* already closed */ }
    }
    if (created) removeIfExistsQuietly(path);
    throw error;
  }
}

function fsyncDirectory(path: string): void {
  const flags = constants.O_RDONLY | requiredFlag("O_DIRECTORY") | flag("O_CLOEXEC");
  const fd = openSync(path, flags);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}
