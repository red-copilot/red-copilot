/** Wire types and defaults shared by the legacy trace-run auditor. */

export const SCHEMA_VERSION = "harness/audit/v1";
export const MAX_INPUT_BYTES = 64 * 1024 * 1024;
export const MAX_TRACE_EVENTS = 100_000;
export const MAX_JSONL_LINE_BYTES = 256 * 1024;
export const MAX_EVIDENCE_BYTES = 1024 * 1024;
export const REQUIRED = ["result.json", "trace.jsonl"] as const;
export const OPTIONAL = [
  "progress.json",
  "world.events.jsonl",
  "world.snapshot.json",
] as const;
export const STATEMENT = "Consistency only; source labels do not prove authenticity.";

export type Severity = "error" | "warning";
export type AuditStatus = "consistent" | "contradictory" | "incomplete";
export type Fields = Record<string, unknown>;

export interface AuditIssue {
  code: string;
  severity: Severity;
  file: string;
  line: number | null;
  field: string | null;
  event_id: string | null;
}

export interface AuditLimits {
  max_input_bytes: number;
  max_trace_events: number;
  max_jsonl_line_bytes: number;
  max_evidence_bytes: number;
}

export interface AuditReport {
  schema_version: string;
  run_id: string | null;
  status: AuditStatus;
  inputs: Record<string, Fields>;
  counts: Record<string, number>;
  issues: AuditIssue[];
  statement: string;
}

export interface IssueOptions {
  line?: number | null | undefined;
  field?: string | null | undefined;
  event_id?: unknown;
}

export function defaultLimits(): AuditLimits {
  return {
    max_input_bytes: MAX_INPUT_BYTES,
    max_trace_events: MAX_TRACE_EVENTS,
    max_jsonl_line_bytes: MAX_JSONL_LINE_BYTES,
    max_evidence_bytes: MAX_EVIDENCE_BYTES,
  };
}

export function addIssue(
  issues: AuditIssue[],
  code: string,
  severity: Severity,
  file: string,
  options: IssueOptions = {},
): void {
  const line = options.line ?? null;
  const field = options.field ?? null;
  const rawEventId = options.event_id;
  const eventId = typeof rawEventId === "string" ? rawEventId : null;
  issues.push({
    code,
    severity,
    file,
    line,
    field,
    event_id: eventId,
  });
}
