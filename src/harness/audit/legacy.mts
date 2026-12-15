/** Complete legacy trace-run audit, ported from the Python implementation. */

import {createHash} from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  statSync,
} from "node:fs";
import {join} from "node:path";
import {
  isPythonInt,
  isRecord,
  parseJsonBytes,
  pyEqual,
  pyGet,
  pyTruthy,
} from "./json.mts";
import {resultMetricIssue} from "../offline/contract.mts";
import {validateObjectiveEvidence} from "./objective.mts";
import type {ObjectiveStatus} from "./objective.mts";
import {
  addIssue,
  defaultLimits,
  OPTIONAL,
  REQUIRED,
  SCHEMA_VERSION,
  STATEMENT,
} from "./types.mts";
import type {
  AuditIssue,
  AuditLimits,
  AuditReport,
  AuditStatus,
  Fields,
} from "./types.mts";

export interface PrefetchedEntry {
  name: string;
  kind: "skipped" | "data" | "error" | "os_error";
  raw?: string | undefined;
  summary?: unknown;
  code?: string | undefined;
  file?: string | undefined;
}

export interface LegacyAuditOptions {
  limits?: AuditLimits | undefined;
  run_name?: string | undefined;
  prefetched?: readonly PrefetchedEntry[] | undefined;
}

export type LegacyOutcome =
  | {kind: "report"; report: AuditReport}
  | {kind: "core"};

class AuditInputFailure extends Error {
  readonly code: string;
  readonly file: string;
  constructor(code: string, file: string) {
    super(code);
    this.code = code;
    this.file = file;
  }
}

class DirectoryReadFailure extends Error {}

interface Reading {
  raw: Buffer;
  summary: Fields;
}

interface ObjectiveVerdictRecord {
  line: number;
  status: ObjectiveStatus | null;
  data: Fields;
  evidenceValid: boolean;
}

type Counts = {
  claims: number;
  verified: number;
  contradicted: number;
  pending: number;
  unavailable: number;
  untraceable_verdicts: number;
  objective_verdicts: number;
  events: number;
} & Record<string, number>;

const ACTION_STATUSES = new Set(["verified", "contradicted", "pending", "unavailable"]);
const JSON_OBJECT_OPTIONS = {allowConstants: true, rejectNonFinite: false};
const JSON_LINE_OPTIONS = {allowConstants: false, rejectNonFinite: true};

export function pythonBasename(path: string): string {
  const parts = path.split("/").filter((part) => part !== "" && part !== ".");
  return parts.length === 0 ? "" : parts[parts.length - 1]!;
}

function errnoCode(error: unknown): string | undefined {
  if (isRecord(error)) {
    const code = error["code"];
    if (typeof code === "string") return code;
  }
  return undefined;
}

function flag(name: string): number | undefined {
  return (constants as Record<string, number | undefined>)[name];
}

function bigintStatsEqual(
  before: import("node:fs").BigIntStats,
  after: import("node:fs").BigIntStats,
): boolean {
  return (
    before.size === after.size &&
    before.mtimeNs === after.mtimeNs &&
    before.ctimeNs === after.ctimeNs &&
    before.ino === after.ino
  );
}

function readInputFile(path: string, name: string, remaining: number): Reading {
  const nofollow = flag("O_NOFOLLOW");
  if (nofollow === undefined) {
    throw new AuditInputFailure("unsafe_or_invalid_input", name);
  }
  const nonblock = flag("O_NONBLOCK") ?? 0;
  const cloexec = flag("O_CLOEXEC") ?? 0;
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | nofollow | nonblock | cloexec);
  } catch (error) {
    if (errnoCode(error) === "ENOENT") {
      throw new AuditInputFailure("missing_required_file", name);
    }
    throw new AuditInputFailure("unsafe_or_invalid_input", name);
  }
  try {
    let initial: import("node:fs").BigIntStats;
    try {
      initial = fstatSync(fd, {bigint: true});
    } catch {
      throw new AuditInputFailure("unsafe_or_invalid_input", name);
    }
    if (!initial.isFile()) {
      throw new AuditInputFailure("unsafe_or_invalid_input", name);
    }
    let before: import("node:fs").BigIntStats;
    try {
      before = fstatSync(fd, {bigint: true});
    } catch {
      throw new DirectoryReadFailure();
    }
    if (before.size > BigInt(remaining)) {
      throw new AuditInputFailure("input_size_limit_exceeded", name);
    }
    const cap = remaining + 1;
    const chunks: Buffer[] = [];
    let length = 0;
    let after: import("node:fs").BigIntStats;
    try {
      while (length < cap) {
        const want = Math.min(1024 * 1024, cap - length);
        const buffer = Buffer.allocUnsafe(want);
        const read = readSync(fd, buffer, 0, want, null);
        if (read === 0) break;
        chunks.push(read === want ? buffer : buffer.subarray(0, read));
        length += read;
      }
      after = fstatSync(fd, {bigint: true});
    } catch {
      throw new AuditInputFailure("input_read_error", name);
    }
    if (length > remaining) {
      throw new AuditInputFailure("input_size_limit_exceeded", name);
    }
    const data = length === 0 ? Buffer.alloc(0) : Buffer.concat(chunks, length);
    const changed = !bigintStatsEqual(before, after) || BigInt(data.length) !== after.size;
    const summary: Fields = {
      size_bytes: data.length,
      sha256: createHash("sha256").update(data).digest("hex"),
      changed_during_read: changed,
    };
    return {raw: data, summary};
  } finally {
    try {
      closeSync(fd);
    } catch {
      // Ignore close failure on a read-only descriptor.
    }
  }
}

function entryExists(path: string): boolean {
  try {
    return lstatSync(path, {bigint: true, throwIfNoEntry: false}) !== undefined;
  } catch {
    throw new DirectoryReadFailure();
  }
}

function parseJsonObject(raw: Buffer, file: string, issues: AuditIssue[]): Fields | null {
  let value: unknown;
  try {
    value = parseJsonBytes(raw, JSON_OBJECT_OPTIONS);
  } catch {
    addIssue(issues, "invalid_json", "warning", file);
    return null;
  }
  if (!isRecord(value)) {
    addIssue(issues, "invalid_json_shape", "warning", file);
    return null;
  }
  return value;
}

function isBlankBytes(line: Buffer): boolean {
  for (const byte of line) {
    if (
      byte !== 0x20 &&
      byte !== 0x09 &&
      byte !== 0x0a &&
      byte !== 0x0b &&
      byte !== 0x0c &&
      byte !== 0x0d
    ) {
      return false;
    }
  }
  return true;
}

function parseJsonLines(
  raw: Buffer,
  file: string,
  issues: AuditIssue[],
  limits: AuditLimits,
  maxEvents: number | null = limits.max_trace_events,
): Array<[number, Fields]> {
  const events: Array<[number, Fields]> = [];
  const lineLimit = (maxEvents === null ? limits.max_trace_events : maxEvents) + 1;
  let offset = 0;
  let number = 0;
  while (offset < raw.length) {
    const lineStart = offset;
    const newline = raw.indexOf(0x0a, offset);
    const end = newline < 0 ? raw.length : newline;
    const contentEnd = end > offset && raw[end - 1] === 0x0d ? end - 1 : end;
    offset = newline < 0 ? raw.length : newline + 1;
    number += 1;
    if (number > lineLimit) {
      addIssue(issues, "line_count_limit_exceeded", "warning", file, {line: number});
      break;
    }
    if (contentEnd - lineStart > limits.max_jsonl_line_bytes) {
      addIssue(issues, "event_size_limit_exceeded", "warning", file, {line: number});
      break;
    }
    const line = raw.subarray(lineStart, contentEnd);
    if (isBlankBytes(line)) continue;
    let value: unknown;
    try {
      value = parseJsonBytes(line, JSON_LINE_OPTIONS);
    } catch {
      const code = offset >= raw.length ? "truncated_event" : "invalid_event_json";
      addIssue(issues, code, "warning", file, {line: number});
      continue;
    }
    if (!isRecord(value)) {
      addIssue(issues, "invalid_event_shape", "warning", file, {line: number});
      continue;
    }
    if (maxEvents !== null && events.length >= maxEvents) {
      addIssue(issues, "event_count_limit_exceeded", "warning", file, {line: number});
      break;
    }
    events.push([number, value]);
  }
  return events;
}

function mathIsClose(a: number, b: number, relTol: number, absTol: number): boolean {
  if (a === b) return true;
  if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
  const difference = Math.abs(a - b);
  return difference <= Math.max(relTol * Math.max(Math.abs(a), Math.abs(b)), absTol);
}

function same(a: unknown, b: unknown): boolean {
  if (typeof a === "boolean" || typeof b === "boolean") {
    return typeof a === "boolean" && typeof b === "boolean" && a === b;
  }
  if (typeof a === "number" && typeof b === "number") {
    return mathIsClose(a, b, 1e-9, 1e-9);
  }
  return pyEqual(a, b);
}

function resultContractIssue(result: Fields): string | null {
  if (Object.hasOwn(result, "run_id")) {
    const runId = pyGet(result, "run_id");
    if (
      typeof runId !== "string" || !runId.trim() || runId.length > 512 || /\p{C}/u.test(runId)
    ) {
      return "run_id";
    }
  }
  const success = pyGet(result, "success");
  if (success !== null && typeof success !== "boolean") return "success";
  const score = pyGet(result, "score");
  if (
    score !== null &&
    (typeof score === "boolean" || typeof score !== "number" || !Number.isFinite(score))
  ) {
    return "score";
  }
  const status = pyGet(result, "status");
  if (status !== null && typeof status !== "string") return "status";
  const metrics = pyGet(result, "metrics");
  if (metrics !== null && !isRecord(metrics)) return "metrics";
  const metricIssue = resultMetricIssue(result);
  if (metricIssue !== null) return metricIssue.field;
  return null;
}

function addIfDiff(
  issues: AuditIssue[],
  line: number,
  event: Fields,
  eventKey: string,
  result: Fields,
  resultKey: string,
): void {
  const data = pyGet(event, "data");
  if (!isRecord(data) || !Object.hasOwn(data, eventKey) || !Object.hasOwn(result, resultKey)) {
    return;
  }
  if (!same(data[eventKey], result[resultKey])) {
    addIssue(issues, "terminal_result_mismatch", "error", "trace.jsonl", {
      line,
      field: resultKey,
      event_id: pyGet(event, "event_id"),
    });
  }
}

function isAgentActor(actor: string | null): boolean {
  return actor === "agent" || (actor ?? "").startsWith("agent:");
}

function versionSupported(value: unknown, versions: readonly string[]): boolean {
  if (value === null) return true;
  return typeof value === "string" && versions.includes(value);
}

function maxOr(values: readonly number[], fallback: number): number {
  let result = fallback;
  for (const value of values) {
    if (value > result) result = value;
  }
  return result;
}

export function auditLegacy(
  directory: string,
  options: LegacyAuditOptions = {},
): LegacyOutcome {
  const limits = options.limits ?? defaultLimits();
  const runName =
    options.run_name === undefined ? pythonBasename(directory) : options.run_name;
  const issues: AuditIssue[] = [];
  const inputs: Record<string, Fields> = {};
  const rawFiles = new Map<string, Buffer>();
  let total = 0;

  const earlyReport = (): LegacyOutcome => ({
    kind: "report",
    report: {
      schema_version: SCHEMA_VERSION,
      run_id: runName || null,
      status: "incomplete",
      inputs,
      counts: {},
      issues,
      statement: STATEMENT,
    },
  });

  if (options.prefetched === undefined) {
    let isDirectory = false;
    try {
      const info = statSync(directory, {throwIfNoEntry: false});
      isDirectory = info?.isDirectory() === true;
    } catch {
      isDirectory = false;
    }
    if (!isDirectory) {
      addIssue(issues, "run_directory_missing", "warning", ".");
      return earlyReport();
    }
    try {
      for (const name of [...REQUIRED, ...OPTIONAL]) {
        const path = join(directory, name);
        if (
          (OPTIONAL as readonly string[]).includes(name) &&
          !entryExists(path)
        ) {
          continue;
        }
        let reading: Reading;
        try {
          reading = readInputFile(path, name, limits.max_input_bytes - total);
        } catch (error) {
          if (error instanceof AuditInputFailure) {
            addIssue(issues, error.code, "warning", error.file);
            continue;
          }
          if (error instanceof DirectoryReadFailure) {
            addIssue(issues, "run_directory_read_error", "warning", ".");
            return earlyReport();
          }
          throw error;
        }
        rawFiles.set(name, reading.raw);
        inputs[name] = reading.summary;
        total += reading.raw.length;
        if (pyTruthy(reading.summary["changed_during_read"])) {
          addIssue(issues, "input_changed_during_read", "warning", name);
        }
      }
    } catch (error) {
      if (error instanceof DirectoryReadFailure) {
        addIssue(issues, "run_directory_read_error", "warning", ".");
        return earlyReport();
      }
      throw error;
    }
  } else {
    for (const entry of options.prefetched) {
      if (entry.kind === "skipped") continue;
      if (entry.kind === "data") {
        if (typeof entry.raw !== "string" || !isRecord(entry.summary)) {
          throw new Error("invalid prefetched audit entry");
        }
        rawFiles.set(entry.name, Buffer.from(entry.raw, "base64"));
        inputs[entry.name] = entry.summary;
        if (pyTruthy(entry.summary["changed_during_read"])) {
          addIssue(issues, "input_changed_during_read", "warning", entry.name);
        }
        continue;
      }
      if (entry.kind === "error") {
        addIssue(
          issues,
          entry.code ?? "unsafe_or_invalid_input",
          "warning",
          entry.file ?? entry.name,
        );
        continue;
      }
      if (entry.kind === "os_error") {
        addIssue(issues, "run_directory_read_error", "warning", ".");
        return earlyReport();
      }
      throw new Error("invalid prefetched audit entry");
    }
  }

  const result =
    rawFiles.has("result.json") && rawFiles.get("result.json") !== undefined
      ? parseJsonObject(rawFiles.get("result.json")!, "result.json", issues)
      : null;
  if (
    result !== null &&
    Object.hasOwn(result, "case_id") &&
    Object.hasOwn(result, "terminal_reason") &&
    Object.hasOwn(result, "verdict")
  ) {
    return {kind: "core"};
  }
  const trace =
    rawFiles.get("trace.jsonl") !== undefined
      ? parseJsonLines(rawFiles.get("trace.jsonl")!, "trace.jsonl", issues, limits)
      : [];

  const unique: Array<[number, Fields]> = [];
  const seen = new Map<string, Fields>();
  for (const [line, event] of trace) {
    const eventId = pyGet(event, "event_id");
    if (typeof eventId !== "string" || eventId.length === 0) {
      addIssue(issues, "event_id_missing", "warning", "trace.jsonl", {line});
      unique.push([line, event]);
      continue;
    }
    const previous = seen.get(eventId);
    if (previous === undefined) {
      seen.set(eventId, event);
      unique.push([line, event]);
    } else if (pyEqual(previous, event)) {
      addIssue(issues, "duplicate_event", "warning", "trace.jsonl", {
        line,
        event_id: eventId,
      });
    } else {
      addIssue(issues, "event_id_conflict", "error", "trace.jsonl", {
        line,
        event_id: eventId,
      });
      unique.push([line, event]);
    }
  }

  const counts: Counts = {
    claims: 0,
    verified: 0,
    contradicted: 0,
    pending: 0,
    unavailable: 0,
    untraceable_verdicts: 0,
    objective_verdicts: 0,
    events: unique.length,
  };
  const terminal: Array<[number, Fields]> = [];
  const grader: Array<[number, Fields]> = [];
  const objectiveVerdicts: ObjectiveVerdictRecord[] = [];
  const actionIds = new Set<string>();
  for (const [, event] of unique) {
    if (pyGet(event, "type") === "action.verified") continue;
    const actionId = pyGet(event, "action_id");
    if (typeof actionId === "string" && actionId.length > 0) actionIds.add(actionId);
    const rawData = pyGet(event, "data");
    if (isRecord(rawData)) {
      const toolCallId = pyGet(rawData, "tool_call_id");
      if (typeof toolCallId === "string") actionIds.add(toolCallId);
    }
  }
  for (const [line, event] of unique) {
    const kind = pyGet(event, "type");
    const rawData = pyGet(event, "data");
    const data: Fields = isRecord(rawData) ? rawData : {};
    if (kind === "progress.updated" && typeof pyGet(data, "confirmed_fact") === "string") {
      counts.claims += 1;
      addIssue(issues, "claim_without_linked_evidence", "warning", "trace.jsonl", {
        line,
        field: "data.confirmed_fact",
        event_id: pyGet(event, "event_id"),
      });
    }
    if (kind === "objective.verdict") {
      counts.objective_verdicts += 1;
      const [objectiveStatus, evidenceValid] = validateObjectiveEvidence(
        directory,
        event,
        data,
        result,
        issues,
        line,
        limits,
      );
      objectiveVerdicts.push({
        line,
        status: objectiveStatus,
        data,
        evidenceValid,
      });
    }
    if (
      kind === "goal.completed" ||
      kind === "objective.completed" ||
      pyGet(data, "objective_completed") === true
    ) {
      counts.claims += 1;
      addIssue(issues, "completion_claim", "warning", "trace.jsonl", {
        line,
        field: "data.objective_completed",
        event_id: pyGet(event, "event_id"),
      });
    }
    if (kind === "action.verified") {
      const status = pyGet(data, "status");
      if (typeof status === "string" && ACTION_STATUSES.has(status)) {
        if (status === "verified") counts.verified += 1;
        else if (status === "contradicted") counts.contradicted += 1;
        else if (status === "pending") counts.pending += 1;
        else counts.unavailable += 1;
        const evidence = pyGet(data, "evidence");
        if (
          status === "verified" &&
          (!Array.isArray(evidence) ||
            evidence.length === 0 ||
            evidence.some((item) => {
              if (!isRecord(item)) return true;
              const evidenceId = pyGet(item, "evidence_id");
              return typeof evidenceId !== "string" || evidenceId.length === 0;
            }))
        ) {
          addIssue(issues, "verdict_evidence_missing", "error", "trace.jsonl", {
            line,
            field: "data.evidence",
            event_id: pyGet(event, "event_id"),
          });
        }
        const firstActionId = pyGet(event, "action_id");
        const actionId = pyTruthy(firstActionId)
          ? firstActionId
          : pyGet(data, "action_id");
        if (typeof actionId !== "string" || !actionIds.has(actionId)) {
          counts.untraceable_verdicts += 1;
          addIssue(issues, "verdict_untraceable", "warning", "trace.jsonl", {
            line,
            field: "action_id",
            event_id: pyGet(event, "event_id"),
          });
        }
      } else {
        addIssue(issues, "verification_status_unknown", "warning", "trace.jsonl", {
          line,
          field: "data.status",
          event_id: pyGet(event, "event_id"),
        });
      }
    } else if (kind === "run.finished") {
      terminal.push([line, event]);
    } else if (kind === "grader.result") {
      grader.push([line, event]);
    }
  }

  if (result !== null) {
    const version = pyGet(result, "schema_version");
    if (!versionSupported(version, ["harness/result/v1", "harness/result/v2"])) {
      addIssue(issues, "unsupported_result_version", "warning", "result.json", {
        field: "schema_version",
      });
    }
    const invalidField = resultContractIssue(result);
    if (invalidField !== null) {
      addIssue(issues, "invalid_result_field", "error", "result.json", {
        field: invalidField,
      });
    }
    if (terminal.length === 0) {
      addIssue(issues, "terminal_event_missing", "warning", "trace.jsonl");
    }
    for (const [line, event] of terminal) {
      for (const key of ["status", "success", "score"] as const) {
        const data = pyGet(event, "data");
        if (!isRecord(data) || !Object.hasOwn(data, key)) {
          addIssue(issues, "terminal_event_field_missing", "warning", "trace.jsonl", {
            line,
            field: `data.${key}`,
            event_id: pyGet(event, "event_id"),
          });
          continue;
        }
        addIfDiff(issues, line, event, key, result, key);
      }
    }
    for (const [line, event] of grader) {
      for (const key of ["success", "score"] as const) {
        const data = pyGet(event, "data");
        if (!isRecord(data) || !Object.hasOwn(data, key)) {
          addIssue(issues, "grader_event_field_missing", "warning", "trace.jsonl", {
            line,
            field: `data.${key}`,
            event_id: pyGet(event, "event_id"),
          });
          continue;
        }
        addIfDiff(issues, line, event, key, result, key);
      }
    }
    if (["success", "status", "score"].some((key) => !Object.hasOwn(result, key))) {
      addIssue(issues, "result_fields_missing", "warning", "result.json");
    }
    if (version === "harness/result/v2" && pyGet(result, "success") === true) {
      const terminalLine = maxOr(
        terminal.map(([line]) => line),
        -1,
      );
      const precedingVerdicts = objectiveVerdicts.filter(
        (verdict) => verdict.line < terminalLine,
      );
      const revisions: number[] = [];
      for (const verdict of precedingVerdicts) {
        const revision = pyGet(verdict.data, "world_revision");
        if (
          isPythonInt(revision, verdict.data, "world_revision") &&
          (revision as number) >= 0
        ) {
          revisions.push(revision as number);
        }
      }
      const latestRevision = maxOr(revisions, -1);
      const currentVerdicts = precedingVerdicts.filter((verdict) =>
        pyEqual(pyGet(verdict.data, "world_revision"), latestRevision),
      );
      let latestVerdict: ObjectiveVerdictRecord | null = null;
      for (const verdict of currentVerdicts) {
        if (latestVerdict === null || verdict.line >= latestVerdict.line) {
          latestVerdict = verdict;
        }
      }
      for (const verdict of precedingVerdicts) {
        const revision = pyGet(verdict.data, "world_revision");
        if (
          isPythonInt(revision, verdict.data, "world_revision") &&
          (revision as number) < latestRevision
        ) {
          addIssue(issues, "objective_verdict_superseded", "warning", "trace.jsonl", {
            line: verdict.line,
          });
        }
      }
      const hasVerifiedObjective =
        latestVerdict !== null &&
        latestVerdict.status === "verified" &&
        latestVerdict.evidenceValid;
      const statuses = new Set<string>();
      for (const verdict of currentVerdicts) {
        if (pyTruthy(verdict.status)) statuses.add(verdict.status as string);
      }
      if (statuses.size > 1) {
        addIssue(issues, "objective_verdict_conflict", "error", "trace.jsonl");
      }
      if (!hasVerifiedObjective) {
        addIssue(issues, "objective_verdict_missing_or_untraceable", "error", "trace.jsonl");
      }
      const resultProgress = pyGet(result, "progress");
      const projectedVerdict = isRecord(resultProgress)
        ? pyGet(resultProgress, "objective_verdict")
        : null;
      const projectionMatches =
        latestVerdict !== null &&
        pyEqual(projectedVerdict, latestVerdict.data) &&
        latestVerdict.status === "verified" &&
        latestVerdict.evidenceValid;
      if (!projectionMatches) {
        addIssue(issues, "objective_verdict_projection_mismatch", "error", "result.json", {
          field: "progress.objective_verdict",
        });
      }
    }
  }

  if (rawFiles.has("progress.json")) {
    const progress = parseJsonObject(rawFiles.get("progress.json")!, "progress.json", issues);
    if (
      progress !== null &&
      !versionSupported(pyGet(progress, "schema_version"), [
        "harness/progress/v1",
        "harness/progress/v2",
        "harness/progress/v3",
        "harness/progress/v4",
      ])
    ) {
      addIssue(issues, "unsupported_progress_version", "warning", "progress.json", {
        field: "schema_version",
      });
    }
    if (
      progress !== null &&
      result !== null &&
      typeof pyGet(progress, "objective_completed") === "boolean" &&
      !pyEqual(pyGet(progress, "objective_completed"), pyGet(result, "success"))
    ) {
      addIssue(issues, "completion_state_mismatch", "error", "progress.json", {
        field: "objective_completed",
      });
    }
  }

  if (rawFiles.has("world.events.jsonl")) {
    const worldEvents = parseJsonLines(
      rawFiles.get("world.events.jsonl")!,
      "world.events.jsonl",
      issues,
      limits,
    );
    for (const [line, event] of worldEvents) {
      const version = pyGet(event, "schema_version");
      if (!versionSupported(version, ["harness/world/v1"])) {
        addIssue(issues, "unsupported_world_event_version", "warning", "world.events.jsonl", {
          line,
          event_id: pyGet(event, "id"),
        });
      }
      const object = pyGet(event, "object");
      const actor = pyGet(event, "actor");
      if (
        pyGet(event, "kind") === "goal" &&
        isRecord(object) &&
        pyGet(object, "status") === "completed" &&
        isAgentActor(typeof actor === "string" ? actor : null)
      ) {
        counts.claims += 1;
        addIssue(issues, "completion_claim", "warning", "world.events.jsonl", {
          line,
          field: "object.status",
          event_id: pyGet(event, "id"),
        });
      }
    }
  }

  if (rawFiles.has("world.snapshot.json")) {
    const snapshot = parseJsonObject(
      rawFiles.get("world.snapshot.json")!,
      "world.snapshot.json",
      issues,
    );
    if (
      snapshot !== null &&
      !versionSupported(pyGet(snapshot, "schema_version"), ["harness/world/v1"])
    ) {
      addIssue(issues, "unsupported_world_snapshot_version", "warning", "world.snapshot.json", {
        field: "schema_version",
      });
    }
    if (snapshot !== null && result !== null) {
      const goalsRaw = Object.hasOwn(snapshot, "goals") ? snapshot["goals"] : {};
      const roots = isRecord(goalsRaw)
        ? Object.values(goalsRaw).filter(
            (goal): goal is Fields =>
              isRecord(goal) && pyGet(goal, "parent_id") === null,
          )
        : [];
      const completed = roots.some((goal) => pyGet(goal, "status") === "completed");
      const activeOrFailed = roots.some((goal) => {
        const status = pyGet(goal, "status");
        return status === "active" || status === "failed";
      });
      const success = pyGet(result, "success");
      if (
        (success === true && activeOrFailed) ||
        (success === false && completed)
      ) {
        addIssue(issues, "world_goal_result_mismatch", "error", "world.snapshot.json", {
          field: "goals",
        });
      }
    }
  }

  let reportStatus: AuditStatus;
  if (issues.some((issue) => issue.severity === "error")) {
    reportStatus = "contradictory";
  } else if (
    result === null ||
    REQUIRED.some((name) => !rawFiles.has(name)) ||
    issues.length > 0
  ) {
    reportStatus = "incomplete";
  } else {
    reportStatus = "consistent";
  }
  const resultRunId = result !== null ? pyGet(result, "run_id") : null;
  const runId = typeof resultRunId === "string" ? resultRunId : runName;
  return {
    kind: "report",
    report: {
      schema_version: SCHEMA_VERSION,
      run_id: runId,
      status: reportStatus,
      inputs,
      counts,
      issues,
      statement: STATEMENT,
    },
  };
}
