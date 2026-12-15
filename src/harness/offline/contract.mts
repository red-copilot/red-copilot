/** Shared saved-result model for offline reports, comparisons and ledger audits. */
export const TEXT_MEASUREMENT = "harness/offline-ctf/v1";
export const RESULT_VERSIONS = [
  "harness/result/v1",
  "harness/result/v2",
  TEXT_MEASUREMENT,
] as const;

export type Fields = Record<string, unknown>;
export type SavedResult = Fields & {
  run_id: string;
  schema_version?: string | null;
  metrics?: Fields | null;
  success?: boolean | null;
  score?: number | null;
  status?: string | null;
};

export class ReportError extends Error {}

export function record(value: unknown): value is Fields {
  return !!value && typeof value === "object" && !Array.isArray(value);
}

export function id(value: unknown): string {
  if (typeof value !== "string" || !value.trim() || value.length > 512 || /\p{C}/u.test(value)) {
    throw new ReportError("Missing or invalid run or task identity");
  }
  return value;
}

export interface ContractIssue {
  field: string;
  message: string;
}

export function resultContractIssue(result: Fields): ContractIssue | null {
  if (result.success != null && typeof result.success !== "boolean") {
    return {field: "success", message: "Invalid success field"};
  }
  if (result.score != null &&
      (typeof result.score !== "number" || !Number.isFinite(result.score))) {
    return {field: "score", message: "Invalid score field"};
  }
  if (result.status != null && typeof result.status !== "string") {
    return {field: "status", message: "Invalid status field"};
  }
  if (result.metrics != null && !record(result.metrics)) {
    return {field: "metrics", message: "Invalid metrics object"};
  }
  return null;
}

export function resultMetricIssue(result: Fields): ContractIssue | null {
  const metrics = result.metrics;
  if (!record(metrics)) return null;
  const calls = metrics.tool_calls;
  const failures = metrics.tool_failures;
  if (
    typeof calls === "number" && Number.isFinite(calls) &&
    typeof failures === "number" && Number.isFinite(failures) &&
    failures > calls
  ) {
    return {field: "metrics.tool_failures", message: "Tool failures exceed calls"};
  }
  return null;
}

export function validateResultContract(result: unknown): asserts result is SavedResult {
  if (!record(result)) throw new ReportError("Expected a saved run");
  id(result.run_id);
  const version = result.schema_version;
  if (version != null && !(RESULT_VERSIONS as readonly unknown[]).includes(version)) {
    throw new ReportError("Unsupported result version");
  }
  const issue = resultContractIssue(result);
  if (issue !== null) throw new ReportError(issue.message);
  const metricIssue = resultMetricIssue(result);
  if (metricIssue !== null) throw new ReportError(metricIssue.message);
}
