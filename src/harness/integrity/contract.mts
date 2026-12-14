/** Wire types at the read-only ledger boundary. */
export type Fields = Record<string, unknown>;
export const EVENT_SCHEMA = "harness/core-event/v1";
export const AUDIT_SCHEMA = "harness/audit/v1";
export const MAX_EVENTS = 100_000;
export const MAX_BYTES = 64 * 1024 * 1024;

export const tiers = {
  "action.intent": "claim", "claim.recorded": "claim",
  "observation.recorded": "observation", "evidence.recorded": "evidence",
  "verdict.recorded": "verdict", "run.opened": "control", "run.terminal": "control",
  "hint.recorded": "control", "lease.issued": "control", "action.admitted": "control",
  "action.denied": "control", "action.dispatched": "control", "action.settled": "control",
  "action.unknown": "control", "action.reconciled": "control", "budget.reserved": "control",
  "budget.released": "control", "budget.charged": "control", "session.turn_started": "control",
  "session.context_delivered": "control",
} as const;

export type Kind = keyof typeof tiers;
export interface LedgerEvent {
  kind: Kind;
  producer: string;
  payload: Fields;
  id: string;
  cause: string | null;
}
export type Status = "consistent" | "contradictory" | "incomplete";
export type Artifact = "result.json" | "core.db" | "core.db-wal";
export interface Issue {
  code: string;
  severity: "warning" | "error";
  file: Artifact;
  field: string | null;
  line: null;
  event_id: null;
}
export interface Report {
  schema_version: typeof AUDIT_SCHEMA;
  run_id: string | null;
  status: Status;
  inputs: Partial<Record<Artifact, {
    size_bytes: number; sha256: string; changed_during_read: boolean;
  }>>;
  counts: Record<string, number>;
  issues: Issue[];
  statement: string;
}

export function reportFor(run: string | null): Report {
  return {
    schema_version: AUDIT_SCHEMA, run_id: run, status: "incomplete",
    inputs: {}, counts: {}, issues: [],
    statement: "Consistency only; source labels do not prove authenticity.",
  };
}

export function issue(report: Report, code: string, file: Artifact,
                      field: string | null = null, severity: Issue["severity"] = "error") {
  report.issues.push({code, file, severity, field, line: null, event_id: null});
  report.status = severity === "error" ? "contradictory" : "incomplete";
  return report;
}

export class InvalidLedger extends Error {}
export function check(condition: unknown): asserts condition {
  if (!condition) throw new InvalidLedger("invalid core ledger");
}
export function fields(value: unknown): Fields {
  check(value !== null && typeof value === "object" && !Array.isArray(value));
  return value as Fields;
}
export function string(value: unknown): string {
  check(typeof value === "string" && value.length > 0);
  return value;
}
export function nonnegative(value: unknown): number {
  check(typeof value === "number" && Number.isFinite(value) && value >= 0);
  return value;
}
export function isAgent(producer: string) {
  return producer === "agent" || producer.startsWith("agent:");
}
