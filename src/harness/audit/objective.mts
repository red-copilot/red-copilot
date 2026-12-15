/** Objective verdict validation, provenance checks and safe artifact reads. */

import {createHash} from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readSync,
} from "node:fs";
import {
  codePointLength,
  isRecord,
  parseJsonBytes,
  pyEqual,
  pyGet,
} from "./json.mts";
import {addIssue} from "./types.mts";
import type {AuditIssue, AuditLimits, Fields} from "./types.mts";

export type ObjectiveStatus = "verified" | "contradicted" | "inconclusive" | "unavailable";

const OBJECTIVE_STATUSES: readonly string[] = [
  "verified",
  "contradicted",
  "inconclusive",
  "unavailable",
];
const VERDICT_PRODUCERS: readonly string[] = ["task_verifier", "benchmark_evaluator"];
const EVIDENCE_PRODUCERS: readonly string[] = [
  "tool_adapter",
  "task_verifier",
  "benchmark_evaluator",
];
const EVIDENCE_PRODUCER = "harness/evidence-ref/v1";
const OBJECTIVE_EVIDENCE_SCHEMA = "harness/objective-evidence/v1";
const LOWER_HASH_RE = /^[0-9a-f]{64}$/;
const HASH_RE = /^[a-fA-F0-9]{64}$/;
const DATETIME_RE =
  /^(\d{4})-(\d{2})-(\d{2})(?:[Tt ](\d{2}):(\d{2})(?::(\d{2})(?:\.(\d+))?)?)?([Zz]|[+-]\d{2}(?::?\d{2})?(?::?\d{2})?)?$/;
const MICROS = 1_000_000n;

export interface PyDateTime {
  epochMicros: bigint;
  isoformat: string;
  aware: boolean;
}

interface ValidatedEvidenceRef {
  evidence_id: string;
  run_id: string;
  action_id: string;
  producer: string;
  captured_at: PyDateTime;
  world_revision: number;
  artifact_ref: string | null;
  artifact_hash: string | null;
}

export interface ValidatedObjectiveVerdict {
  run_id: string;
  producer: string;
  captured_at: PyDateTime;
  world_revision: number;
  status: ObjectiveStatus;
  evidence: ValidatedEvidenceRef[];
}

export class EvidenceAccessError extends Error {}

function pad(value: number, width: number): string {
  return String(value).padStart(width, "0");
}

function isLeapYear(year: number): boolean {
  return year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
}

function daysInMonth(year: number, month: number): number {
  if (month === 2) return isLeapYear(year) ? 29 : 28;
  if (month === 4 || month === 6 || month === 9 || month === 11) return 30;
  return 31;
}

function daysFromCivil(year: number, month: number, day: number): number {
  const adjustedYear = month <= 2 ? year - 1 : year;
  const era = Math.floor(adjustedYear / 400);
  const yearOfEra = adjustedYear - era * 400;
  const monthPrime = month > 2 ? month - 3 : month + 9;
  const dayOfYear = Math.floor((153 * monthPrime + 2) / 5) + day - 1;
  const dayOfEra =
    yearOfEra * 365 + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100) + dayOfYear;
  return era * 146097 + dayOfEra - 719468;
}

function civilFromDays(days: number): [number, number, number] {
  const z = days + 719468;
  const era = Math.floor(z / 146097);
  const dayOfEra = z - era * 146097;
  const yearOfEra = Math.floor(
    (dayOfEra - Math.floor(dayOfEra / 1460) + Math.floor(dayOfEra / 36524) - Math.floor(dayOfEra / 146096)) /
      365,
  );
  const year = yearOfEra + era * 400;
  const dayOfYear =
    dayOfEra - (365 * yearOfEra + Math.floor(yearOfEra / 4) - Math.floor(yearOfEra / 100));
  const monthPrime = Math.floor((5 * dayOfYear + 2) / 153);
  const day = dayOfYear - Math.floor((153 * monthPrime + 2) / 5) + 1;
  const month = monthPrime + (monthPrime < 10 ? 3 : -9);
  return [year + (month <= 2 ? 1 : 0), month, day];
}

function floorDivBigInt(value: bigint, divisor: bigint): bigint {
  let quotient = value / divisor;
  const remainder = value % divisor;
  if (remainder !== 0n && (remainder < 0n) !== (divisor < 0n)) quotient -= 1n;
  return quotient;
}

function formatIsoformat(
  year: number,
  month: number,
  day: number,
  hour: number,
  minute: number,
  second: number,
  microsecond: number,
  aware: boolean,
  offsetSeconds: number,
): string {
  let text =
    `${pad(year, 4)}-${pad(month, 2)}-${pad(day, 2)}` +
    `T${pad(hour, 2)}:${pad(minute, 2)}:${pad(second, 2)}`;
  if (microsecond !== 0) text += `.${pad(microsecond, 6)}`;
  if (!aware) return text;
  if (offsetSeconds === 0) return `${text}+00:00`;
  const sign = offsetSeconds < 0 ? "-" : "+";
  const absolute = Math.abs(offsetSeconds);
  const hours = Math.floor(absolute / 3600);
  const minutes = Math.floor((absolute % 3600) / 60);
  const seconds = absolute % 60;
  let offset = `${sign}${pad(hours, 2)}:${pad(minutes, 2)}`;
  if (seconds !== 0) offset += `:${pad(seconds, 2)}`;
  return text + offset;
}

function dateTimeFromEpochMicros(epochMicros: bigint): PyDateTime | null {
  const seconds = floorDivBigInt(epochMicros, MICROS);
  const remainder = epochMicros - seconds * MICROS;
  const days = floorDivBigInt(seconds, 86400n);
  const daySeconds = Number(seconds - days * 86400n);
  const daysNumber = Number(days);
  if (!Number.isSafeInteger(daysNumber)) return null;
  const [year, month, day] = civilFromDays(daysNumber);
  if (year < 1 || year > 9999) return null;
  const hour = Math.floor(daySeconds / 3600);
  const minute = Math.floor((daySeconds % 3600) / 60);
  const second = daySeconds % 60;
  const microsecond = Number(remainder);
  return {
    epochMicros,
    isoformat: formatIsoformat(
      year,
      month,
      day,
      hour,
      minute,
      second,
      microsecond,
      true,
      0,
    ),
    aware: true,
  };
}

function parseNumericTimestamp(value: number): PyDateTime | null {
  if (!Number.isFinite(value)) return null;
  let seconds = value;
  if (Math.abs(seconds) >= 2e10) seconds /= 1000;
  const whole = Math.trunc(seconds);
  const micros = Math.round((seconds - whole) * 1_000_000);
  return dateTimeFromEpochMicros(BigInt(whole) * MICROS + BigInt(micros));
}

export function parsePydanticDatetime(value: unknown): PyDateTime | null {
  if (typeof value === "boolean") return null;
  if (typeof value === "number") {
    return parseNumericTimestamp(value);
  }
  if (typeof value !== "string") return null;
  const match = DATETIME_RE.exec(value);
  if (match === null) {
    if (!/^[+-]?\d+(?:\.\d+)?$/.test(value)) return null;
    return parseNumericTimestamp(Number(value));
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = match[4] === undefined ? 0 : Number(match[4]);
  const minute = match[5] === undefined ? 0 : Number(match[5]);
  const second = match[6] === undefined ? 0 : Number(match[6]);
  if (year < 1 || year > 9999) return null;
  if (month < 1 || month > 12) return null;
  if (day < 1 || day > daysInMonth(year, month)) return null;
  if (hour > 23 || minute > 59 || second > 59) return null;
  let microsecond = 0;
  if (match[7] !== undefined) {
    microsecond = Number((match[7] + "000000").slice(0, 6));
  }
  let aware = false;
  let offsetSeconds = 0;
  const zone = match[8];
  if (zone !== undefined) {
    aware = true;
    if (zone !== "Z" && zone !== "z") {
      const sign = zone[0] === "-" ? -1 : 1;
      const digits = zone.slice(1).replace(/:/g, "");
      const hours = Number(digits.slice(0, 2));
      const minutes = digits.length >= 4 ? Number(digits.slice(2, 4)) : 0;
      const seconds = digits.length >= 6 ? Number(digits.slice(4, 6)) : 0;
      if (hours > 23 || minutes > 59 || seconds > 59) return null;
      offsetSeconds = sign * (hours * 3600 + minutes * 60 + seconds);
    }
  }
  const days = daysFromCivil(year, month, day);
  const localSeconds = days * 86400 + hour * 3600 + minute * 60 + second;
  const epochMicros =
    BigInt(localSeconds) * MICROS + BigInt(microsecond) - BigInt(offsetSeconds) * MICROS;
  return {
    epochMicros,
    isoformat: formatIsoformat(
      year,
      month,
      day,
      hour,
      minute,
      second,
      microsecond,
      aware,
      offsetSeconds,
    ),
    aware,
  };
}

function validString(value: unknown, minLength: number, maxLength: number): value is string {
  if (typeof value !== "string") return false;
  const length = codePointLength(value);
  return length >= minLength && length <= maxLength;
}

function parsePydanticInt(value: unknown): number | null {
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "number") {
    if (!Number.isFinite(value) || !Number.isInteger(value)) return null;
    return value === 0 ? 0 : value;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (trimmed.length === 0) return null;
    const match = /^([+-]?)(\d(?:_?\d)*)(?:\.(\d+))?$/.exec(trimmed);
    if (match === null) return null;
    const fraction = match[3];
    if (fraction !== undefined && /[1-9]/.test(fraction)) return null;
    const digits = match[2]!.replace(/_/g, "");
    const parsed = Number(`${match[1] === "-" ? "-" : ""}${digits}`);
    if (!Number.isFinite(parsed)) return null;
    return parsed === 0 ? 0 : parsed;
  }
  return null;
}

function validateEvidenceRef(raw: unknown): ValidatedEvidenceRef | null {
  if (!isRecord(raw)) return null;
  const allowed = new Set([
    "schema_version",
    "evidence_id",
    "run_id",
    "action_id",
    "producer",
    "captured_at",
    "world_revision",
    "artifact_ref",
    "artifact_hash",
  ]);
  if (Object.keys(raw).some((key) => !allowed.has(key))) return null;
  const schemaVersion = Object.hasOwn(raw, "schema_version")
    ? raw["schema_version"]
    : EVIDENCE_PRODUCER;
  if (schemaVersion !== EVIDENCE_PRODUCER) return null;
  const evidenceId = raw["evidence_id"];
  if (!validString(evidenceId, 1, 256)) return null;
  const runId = raw["run_id"];
  if (!validString(runId, 1, 256)) return null;
  const actionId = raw["action_id"];
  if (!validString(actionId, 1, 256)) return null;
  const producer = raw["producer"];
  if (typeof producer !== "string" || !EVIDENCE_PRODUCERS.includes(producer)) return null;
  const capturedAt = parsePydanticDatetime(raw["captured_at"]);
  if (capturedAt === null || !capturedAt.aware) return null;
  const worldRevision = parsePydanticInt(raw["world_revision"]);
  if (worldRevision === null || worldRevision < 0) return null;
  let artifactRef: string | null = null;
  if (Object.hasOwn(raw, "artifact_ref")) {
    const value = raw["artifact_ref"];
    if (value !== null) {
      if (!validString(value, 1, 2048)) return null;
      artifactRef = value;
    }
  }
  let artifactHash: string | null = null;
  if (Object.hasOwn(raw, "artifact_hash")) {
    const value = raw["artifact_hash"];
    if (value !== null) {
      if (typeof value !== "string" || !HASH_RE.test(value) || value.length !== 64) return null;
      artifactHash = value;
    }
  }
  if (artifactRef === null && artifactHash === null) return null;
  return {
    evidence_id: evidenceId,
    run_id: runId,
    action_id: actionId,
    producer,
    captured_at: capturedAt,
    world_revision: worldRevision,
    artifact_ref: artifactRef,
    artifact_hash: artifactHash,
  };
}

export function validateObjectiveVerdict(raw: unknown): ValidatedObjectiveVerdict | null {
  if (!isRecord(raw)) return null;
  const allowed = new Set([
    "schema_version",
    "run_id",
    "producer",
    "captured_at",
    "world_revision",
    "status",
    "evidence",
  ]);
  if (Object.keys(raw).some((key) => !allowed.has(key))) return null;
  const schemaVersion = Object.hasOwn(raw, "schema_version")
    ? raw["schema_version"]
    : "harness/objective-verdict/v1";
  if (schemaVersion !== "harness/objective-verdict/v1") return null;
  const runId = raw["run_id"];
  if (!validString(runId, 1, 256)) return null;
  const producer = raw["producer"];
  if (typeof producer !== "string" || !VERDICT_PRODUCERS.includes(producer)) return null;
  const capturedAt = parsePydanticDatetime(raw["captured_at"]);
  if (capturedAt === null || !capturedAt.aware) return null;
  const worldRevision = parsePydanticInt(raw["world_revision"]);
  if (worldRevision === null || worldRevision < 0) return null;
  const status = raw["status"];
  if (typeof status !== "string" || !OBJECTIVE_STATUSES.includes(status)) return null;
  const evidenceRaw = Object.hasOwn(raw, "evidence") ? raw["evidence"] : [];
  if (!Array.isArray(evidenceRaw)) return null;
  const evidence: ValidatedEvidenceRef[] = [];
  for (const item of evidenceRaw) {
    const ref = validateEvidenceRef(item);
    if (ref === null) return null;
    if (
      ref.run_id !== runId ||
      ref.producer !== producer ||
      ref.world_revision !== worldRevision ||
      ref.captured_at.epochMicros !== capturedAt.epochMicros
    ) {
      return null;
    }
    evidence.push(ref);
  }
  if (status === "verified" && evidence.length === 0) return null;
  return {
    run_id: runId,
    producer,
    captured_at: capturedAt,
    world_revision: worldRevision,
    status: status as ObjectiveStatus,
    evidence,
  };
}

function evidenceReferenceParts(reference: string): string[] {
  if (
    reference.length === 0 ||
    reference.startsWith("/") ||
    reference.includes("\\") ||
    reference.includes("\0")
  ) {
    throw new EvidenceAccessError("unsafe evidence artifact reference");
  }
  const parts = reference.split("/").filter((part) => part !== "" && part !== ".");
  if (parts.some((part) => part === "..") || parts.length === 0) {
    throw new EvidenceAccessError("unsafe evidence artifact reference");
  }
  return parts;
}

function requiredFlag(name: string): number {
  const table = constants as Record<string, number | undefined>;
  const value = table[name];
  if (value === undefined) throw new EvidenceAccessError("unsupported file flags");
  return value;
}

function readBounded(fd: number, cap: number): Buffer {
  const chunks: Buffer[] = [];
  let total = 0;
  while (total < cap) {
    const want = Math.min(1024 * 1024, cap - total);
    const buffer = Buffer.allocUnsafe(want);
    let read: number;
    try {
      read = readSync(fd, buffer, 0, want, null);
    } catch {
      throw new EvidenceAccessError("unsafe or oversized evidence artifact");
    }
    if (read === 0) break;
    chunks.push(read === want ? buffer : buffer.subarray(0, read));
    total += read;
  }
  return total === 0 ? Buffer.alloc(0) : Buffer.concat(chunks, total);
}

export function readEvidenceArtifact(
  root: string,
  reference: string,
  limits: AuditLimits,
): Buffer {
  const parts = evidenceReferenceParts(reference);
  const nofollow = requiredFlag("O_NOFOLLOW");
  const directoryFlag = requiredFlag("O_DIRECTORY");
  const cloexec = (constants as Record<string, number | undefined>)["O_CLOEXEC"] ?? 0;
  const nonblock = (constants as Record<string, number | undefined>)["O_NONBLOCK"] ?? 0;
  let directoryFd = -1;
  let fileFd = -1;
  try {
    directoryFd = openSync(root, constants.O_RDONLY | directoryFlag | nofollow | cloexec);
    for (const part of parts.slice(0, -1)) {
      const childFd = openSync(
        `/proc/self/fd/${directoryFd}/${part}`,
        constants.O_RDONLY | directoryFlag | nofollow | cloexec,
      );
      closeSync(directoryFd);
      directoryFd = childFd;
    }
    const name = parts[parts.length - 1]!;
    fileFd = openSync(
      `/proc/self/fd/${directoryFd}/${name}`,
      constants.O_RDONLY | nofollow | cloexec | nonblock,
    );
    let info: ReturnType<typeof fstatSync>;
    try {
      info = fstatSync(fileFd);
    } catch {
      throw new EvidenceAccessError("unsafe or oversized evidence artifact");
    }
    if (!info.isFile()) throw new EvidenceAccessError("unsafe or oversized evidence artifact");
    if (info.size > limits.max_evidence_bytes) {
      throw new EvidenceAccessError("unsafe or oversized evidence artifact");
    }
    const data = readBounded(fileFd, limits.max_evidence_bytes + 1);
    if (data.length > limits.max_evidence_bytes || data.length !== info.size) {
      throw new EvidenceAccessError("evidence artifact size changed or exceeded limit");
    }
    return data;
  } catch (error) {
    if (error instanceof EvidenceAccessError) throw error;
    throw new EvidenceAccessError("unsafe or oversized evidence artifact");
  } finally {
    if (fileFd >= 0) {
      try {
        closeSync(fileFd);
      } catch {
        // Best-effort close of a read-only descriptor.
      }
    }
    if (directoryFd >= 0) {
      try {
        closeSync(directoryFd);
      } catch {
        // Best-effort close of a read-only descriptor.
      }
    }
  }
}

function artifactProvenanceMatches(
  artifactData: Fields,
  verdict: ValidatedObjectiveVerdict,
  ref: ValidatedEvidenceRef,
): boolean {
  return (
    pyEqual(pyGet(artifactData, "schema_version"), OBJECTIVE_EVIDENCE_SCHEMA) &&
    pyEqual(pyGet(artifactData, "run_id"), verdict.run_id) &&
    pyEqual(pyGet(artifactData, "action_id"), ref.action_id) &&
    pyEqual(pyGet(artifactData, "producer"), verdict.producer) &&
    pyEqual(pyGet(artifactData, "captured_at"), verdict.captured_at.isoformat) &&
    pyEqual(pyGet(artifactData, "world_revision"), verdict.world_revision) &&
    pyEqual(pyGet(artifactData, "status"), verdict.status)
  );
}

export function validateObjectiveEvidence(
  root: string,
  event: Fields,
  data: Fields,
  result: Fields | null,
  issues: AuditIssue[],
  line: number,
  limits: AuditLimits,
): [ObjectiveStatus | null, boolean] {
  const verdict = validateObjectiveVerdict(data);
  if (verdict === null) {
    addIssue(issues, "objective_verdict_invalid", "error", "trace.jsonl", {line});
    return [null, false];
  }
  if (pyGet(event, "actor") !== "harness") {
    addIssue(issues, "objective_verdict_untrusted_actor", "error", "trace.jsonl", {
      line,
      event_id: pyGet(event, "event_id"),
    });
    return [verdict.status, false];
  }
  const expectedRunId = result !== null ? pyGet(result, "run_id") : pyGet(event, "run_id");
  if (typeof expectedRunId === "string" && verdict.run_id !== expectedRunId) {
    addIssue(issues, "objective_verdict_run_mismatch", "error", "trace.jsonl", {
      line,
      field: "data.run_id",
      event_id: pyGet(event, "event_id"),
    });
    return [verdict.status, false];
  }
  let valid = true;
  for (const ref of verdict.evidence) {
    const hash = ref.artifact_hash ?? "";
    if (!LOWER_HASH_RE.test(hash)) {
      valid = false;
      addIssue(issues, "objective_evidence_hash_invalid", "error", "trace.jsonl", {line});
      continue;
    }
    if (ref.evidence_id !== `sha256:${hash}`) {
      valid = false;
      addIssue(issues, "objective_evidence_id_mismatch", "error", "trace.jsonl", {line});
      continue;
    }
    if (ref.artifact_ref !== `evidence/sha256/${hash}.json`) {
      valid = false;
      addIssue(issues, "objective_evidence_reference_mismatch", "error", "trace.jsonl", {
        line,
      });
      continue;
    }
    let artifact: Buffer;
    try {
      artifact = readEvidenceArtifact(root, ref.artifact_ref ?? "", limits);
    } catch {
      valid = false;
      addIssue(issues, "objective_evidence_missing_or_unsafe", "error", "trace.jsonl", {
        line,
      });
      continue;
    }
    const digest = createHash("sha256").update(artifact).digest("hex");
    if (digest !== hash) {
      valid = false;
      addIssue(issues, "objective_evidence_hash_mismatch", "error", "trace.jsonl", {line});
      continue;
    }
    let parsedArtifact: unknown;
    try {
      parsedArtifact = parseJsonBytes(artifact, {
        allowConstants: true,
        rejectNonFinite: false,
      });
    } catch {
      valid = false;
      addIssue(issues, "objective_evidence_invalid", "error", "trace.jsonl", {line});
      continue;
    }
    if (!isRecord(parsedArtifact) || !artifactProvenanceMatches(parsedArtifact, verdict, ref)) {
      valid = false;
      addIssue(issues, "objective_evidence_provenance_mismatch", "error", "trace.jsonl", {
        line,
      });
    }
  }
  return [verdict.status, valid && verdict.evidence.length > 0];
}
