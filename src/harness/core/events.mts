import {createHash} from "node:crypto";
import {isRecord} from "./util.mts";

export const SCHEMA_VERSION = "harness/core-event/v1";
export const GENESIS_HASH = "0".repeat(64);
export const MAX_IDENTIFIER_CHARS = 256;

export const CLAIM = "claim";
export const OBSERVATION = "observation";
export const EVIDENCE = "evidence";
export const VERDICT = "verdict";
export const CONTROL = "control";

export const KINDS: ReadonlySet<string> = new Set([
  "run.opened",
  "run.terminal",
  "claim.recorded",
  "hint.recorded",
  "observation.recorded",
  "evidence.recorded",
  "verdict.recorded",
  "lease.issued",
  "action.intent",
  "action.admitted",
  "action.denied",
  "action.dispatched",
  "action.settled",
  "action.unknown",
  "action.reconciled",
  "budget.reserved",
  "budget.released",
  "budget.charged",
  "session.turn_started",
  "session.context_delivered",
]);

const KIND_TIERS: Readonly<Record<string, string>> = {
  "action.intent": CLAIM,
  "claim.recorded": CLAIM,
};

const TIER_PREFIXES: ReadonlyArray<readonly [string, string]> = [
  ["claim.", CLAIM],
  ["hint.", CONTROL],
  ["observation.", OBSERVATION],
  ["evidence.", EVIDENCE],
  ["verdict.", VERDICT],
];

const AGENT_PRODUCER = "agent";

export class CoreError extends Error {
  constructor(message: string) {
    super(message);
    this.name = new.target.name;
  }
}

export class InvalidEvent extends CoreError {}
export class TrustViolation extends CoreError {}
export class EventConflict extends CoreError {}
export class EventCorruption extends CoreError {}

export class ValueError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ValueError";
  }
}

export class TypeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "TypeError";
  }
}

export function trustTier(kind: string): string {
  const fixed = KIND_TIERS[kind];
  if (fixed !== undefined) return fixed;
  for (const [prefix, candidate] of TIER_PREFIXES) {
    if (kind.startsWith(prefix)) return candidate;
  }
  return CONTROL;
}

export function isAgentProducer(producer: string): boolean {
  return producer === AGENT_PRODUCER || producer.startsWith(`${AGENT_PRODUCER}:`);
}

function pyRepr(value: string): string {
  return `'${value.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`;
}

function serializeCanonical(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new ValueError("Out of range float values are not JSON compliant");
    }
    return JSON.stringify(value);
  }
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return "[" + value.map(serializeCanonical).join(",") + "]";
  }
  if (isRecord(value)) {
    const keys = Object.keys(value).sort((a, b) => {
      const left = Array.from(a);
      const right = Array.from(b);
      for (let index = 0; index < Math.min(left.length, right.length); index++) {
        const delta = (left[index]?.codePointAt(0) ?? 0) - (right[index]?.codePointAt(0) ?? 0);
        if (delta !== 0) return delta;
      }
      return left.length - right.length;
    });
    const parts: string[] = [];
    for (const key of keys) {
      parts.push(JSON.stringify(key) + ":" + serializeCanonical(value[key]));
    }
    return "{" + parts.join(",") + "}";
  }
  throw new TypeError(`Object of type ${typeof value} is not JSON serializable`);
}

export function canonicalJson(value: unknown): string {
  return serializeCanonical(value);
}

function requireIdentifier(value: unknown, field: string): string {
  if (typeof value !== "string" || !value || Array.from(value).length > MAX_IDENTIFIER_CHARS) {
    throw new InvalidEvent(
      `${field} must be a non-empty string up to ${MAX_IDENTIFIER_CHARS}`,
    );
  }
  return value;
}

function optionalIdentifier(value: unknown, field: string): string | null {
  if (value === null || value === undefined) return null;
  return requireIdentifier(value, field);
}

export interface NewEvent {
  kind: string;
  producer: string;
  run_id: string;
  payload: Record<string, unknown>;
  attempt_id?: string | null;
  causation_id?: string | null;
  correlation_id?: string | null;
  event_id?: string | null;
  occurred_at?: string | null;
}

export interface NormalizedEvent {
  kind: string;
  producer: string;
  run_id: string;
  payload: Record<string, unknown>;
  attempt_id: string | null;
  causation_id: string | null;
  correlation_id: string | null;
  event_id: string | null;
  occurred_at: string;
}

export function normalizeNewEvent(raw: NewEvent): NormalizedEvent {
  if (!KINDS.has(raw.kind)) {
    throw new InvalidEvent(`unknown event kind: ${pyRepr(String(raw.kind))}`);
  }
  const producer = requireIdentifier(raw.producer, "producer");
  const tier = trustTier(raw.kind);
  if (isAgentProducer(producer) && tier !== CLAIM) {
    throw new TrustViolation(
      `agent producer ${pyRepr(producer)} cannot write ${pyRepr(tier)} event ${pyRepr(raw.kind)}`,
    );
  }
  if (!isRecord(raw.payload)) {
    throw new InvalidEvent("payload must be a mapping");
  }
  const occurredAt = raw.occurred_at || new Date().toISOString();
  return {
    kind: raw.kind,
    producer,
    run_id: requireIdentifier(raw.run_id, "run_id"),
    payload: {...raw.payload},
    attempt_id: optionalIdentifier(raw.attempt_id, "attempt_id"),
    causation_id: optionalIdentifier(raw.causation_id, "causation_id"),
    correlation_id: optionalIdentifier(raw.correlation_id, "correlation_id"),
    event_id: optionalIdentifier(raw.event_id, "event_id"),
    occurred_at: occurredAt,
  };
}

export interface Event {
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
  payload: Record<string, unknown>;
  content_hash: string;
  prev_hash: string;
  record_hash: string;
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export function contentHashForPayload(
  event: NormalizedEvent,
  eventId: string,
  payloadJson: string,
): string {
  const keys = [
    "attempt_id",
    "causation_id",
    "correlation_id",
    "event_id",
    "kind",
    "occurred_at",
    "payload",
    "producer",
    "run_id",
    "schema_version",
    "trust_tier",
  ];
  const values: Record<string, unknown> = {
    attempt_id: event.attempt_id,
    causation_id: event.causation_id,
    correlation_id: event.correlation_id,
    event_id: eventId,
    kind: event.kind,
    occurred_at: event.occurred_at,
    producer: event.producer,
    run_id: event.run_id,
    schema_version: SCHEMA_VERSION,
    trust_tier: trustTier(event.kind),
  };
  const parts = keys.map((key) => {
    const serialized = key === "payload" ? payloadJson : JSON.stringify(values[key]);
    return JSON.stringify(key) + ":" + serialized;
  });
  return sha256("{" + parts.join(",") + "}");
}

/** Pre-hardening content hash retained only to verify existing v1 ledgers. */
export function legacyContentHashForPayload(
  event: NormalizedEvent,
  eventId: string,
  payloadJson: string,
): string {
  const keys = [
    "attempt_id",
    "causation_id",
    "correlation_id",
    "event_id",
    "kind",
    "payload",
    "producer",
    "run_id",
    "schema_version",
    "trust_tier",
  ];
  const values: Record<string, unknown> = {
    attempt_id: event.attempt_id,
    causation_id: event.causation_id,
    correlation_id: event.correlation_id,
    event_id: eventId,
    kind: event.kind,
    producer: event.producer,
    run_id: event.run_id,
    schema_version: SCHEMA_VERSION,
    trust_tier: trustTier(event.kind),
  };
  const parts = keys.map((key) => {
    const serialized = key === "payload" ? payloadJson : JSON.stringify(values[key]);
    return JSON.stringify(key) + ":" + serialized;
  });
  return sha256("{" + parts.join(",") + "}");
}

export function contentHash(event: NormalizedEvent, eventId: string): string {
  let payloadJson: string;
  try {
    payloadJson = canonicalJson(event.payload);
  } catch (error) {
    throw new InvalidEvent(`payload is not canonical JSON: ${(error as Error).message}`);
  }
  return contentHashForPayload(event, eventId, payloadJson);
}

export function recordHash(prevHash: string, contentDigest: string): string {
  return sha256(`${prevHash}:${contentDigest}`);
}
