import {randomUUID} from "node:crypto";

export type Fields = Record<string, unknown>;

const ISO_PATTERN =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:\d{2})?$/;

function isRecord(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fail(message: string): never {
  const error = new Error(message);
  error.name = "ValueError";
  throw error;
}

interface ParsedTimestamp {
  micros: number;
  aware: boolean;
}

function parseTimestamp(value: unknown): ParsedTimestamp | null {
  if (typeof value !== "string") return null;
  const match = ISO_PATTERN.exec(value);
  if (match === null) return null;
  const timezone = match[8];
  let offsetMinutes = 0;
  if (timezone !== undefined && timezone !== "Z") {
    const sign = timezone[0] === "-" ? -1 : 1;
    offsetMinutes =
      sign * (Number(timezone.slice(1, 3)) * 60 + Number(timezone.slice(4, 6)));
  }
  const fraction = (match[7] ?? "").padEnd(6, "0").slice(0, 6);
  const base = Date.UTC(
    Number(match[1]),
    Number(match[2]) - 1,
    Number(match[3]),
    Number(match[4]),
    Number(match[5]),
    Number(match[6]),
  );
  return {
    micros: (base - offsetMinutes * 60_000) * 1000 + Number(fraction),
    aware: timezone !== undefined,
  };
}

function requireAware(value: unknown): ParsedTimestamp {
  const parsed = parseTimestamp(value);
  if (parsed === null || !parsed.aware) fail("captured_at must be timezone-aware");
  return parsed as ParsedTimestamp;
}

function evidenceList(payload: Fields): Fields[] {
  return Array.isArray(payload["evidence"])
    ? (payload["evidence"] as unknown[]).filter((item): item is Fields => isRecord(item))
    : [];
}

function hasValue(payload: Fields, key: string): boolean {
  const value = payload[key];
  return value !== null && value !== undefined;
}

export function validateEvidenceRef(payload: Fields): null {
  requireAware(payload["captured_at"]);
  if (!hasValue(payload, "artifact_ref") && !hasValue(payload, "artifact_hash")) {
    fail("evidence requires an artifact_ref or artifact_hash");
  }
  return null;
}

export function validateObservation(payload: Fields): null {
  requireAware(payload["captured_at"]);
  return null;
}

export function validateActionVerdict(payload: Fields): null {
  requireAware(payload["captured_at"]);
  if (payload["execution_status"] === "failed" && payload["status"] === "verified") {
    fail("failed execution cannot verify an observed effect");
  }
  const evidence = evidenceList(payload);
  if (payload["status"] === "verified" && evidence.length === 0) {
    fail("verified action verdict requires evidence");
  }
  if (payload["status"] === "unavailable" && evidence.length > 0) {
    fail("an unavailable verdict cannot carry evidence");
  }
  const evidenceIds = new Set<unknown>();
  for (const ref of evidence) {
    if (evidenceIds.has(ref["evidence_id"])) {
      fail("action verdict cannot contain conflicting duplicate evidence IDs");
    }
    evidenceIds.add(ref["evidence_id"]);
    if (ref["run_id"] !== payload["run_id"] || ref["action_id"] !== payload["action_id"]) {
      fail("evidence run_id and action_id must match the verdict");
    }
    if (ref["world_revision"] !== payload["world_revision"]) {
      fail("evidence world_revision must match the verdict");
    }
    if (
      payload["producer"] !== "harness_verifier" &&
      ref["producer"] !== payload["producer"]
    ) {
      fail("evidence producer must match the verdict producer");
    }
  }
  return null;
}

export function validateObjectiveVerdict(payload: Fields): null {
  const captured = requireAware(payload["captured_at"]);
  const evidence = evidenceList(payload);
  if (payload["status"] === "verified" && evidence.length === 0) {
    fail("verified objective verdict requires evidence");
  }
  for (const ref of evidence) {
    if (ref["run_id"] !== payload["run_id"]) {
      fail("evidence run_id must match the objective verdict");
    }
    if (ref["producer"] !== payload["producer"]) {
      fail("evidence producer must match the objective verdict");
    }
    if (ref["world_revision"] !== payload["world_revision"]) {
      fail("evidence world_revision must match the objective verdict");
    }
    const refCaptured = parseTimestamp(ref["captured_at"]);
    if (refCaptured === null || !refCaptured.aware || refCaptured.micros !== captured.micros) {
      fail("evidence captured_at must match the objective verdict");
    }
  }
  return null;
}

export function newToken(): string {
  return randomUUID().replaceAll("-", "");
}

export function validateAuthority(payload: Fields): null {
  const authority = isRecord(payload["authority"]) ? payload["authority"] : {};
  const capabilities = isRecord(payload["capabilities"]) ? payload["capabilities"] : {};
  const expected = payload["expected_producer"];
  if (
    typeof expected !== "string" ||
    typeof payload["registry_nonce"] !== "string" ||
    typeof authority["producer"] !== "string" ||
    typeof authority["nonce"] !== "string" ||
    typeof authority["capability"] !== "string" ||
    authority["producer"] !== expected ||
    authority["nonce"] !== payload["registry_nonce"] ||
    capabilities[expected] !== authority["capability"]
  ) {
    fail("verifier authority is invalid for this producer");
  }
  return null;
}

export function isAuthorized(payload: Fields): boolean {
  const capabilities = isRecord(payload["capabilities"]) ? payload["capabilities"] : {};
  const producer = payload["producer"];
  if (
    typeof producer !== "string" ||
    typeof payload["nonce"] !== "string" ||
    typeof payload["registry_nonce"] !== "string" ||
    typeof payload["capability"] !== "string"
  ) {
    return false;
  }
  return (
    payload["nonce"] === payload["registry_nonce"] &&
    capabilities[producer] === payload["capability"]
  );
}
