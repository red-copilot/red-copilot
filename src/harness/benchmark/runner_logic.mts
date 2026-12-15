import {createHash} from "node:crypto";

export type Fields = Record<string, unknown>;

export const SLOW_TOOL_CALLS = 5;
const STEER_NAMES = ["hint", "finalize", "submission", "verification"] as const;

function isRecord(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function intValue(value: unknown): number {
  const number = Number(value ?? 0);
  return Number.isFinite(number) ? Math.trunc(number) : 0;
}

export function submissionHash(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function summaryKey(key: readonly (string | null)[]): string[] {
  return [key[0] ?? "", key[1] ?? "", key[2] ?? ""];
}

export function firstSubmissionMs(
  stamps: readonly (number | null)[],
  started: number,
): number | null {
  const present = stamps.filter((stamp): stamp is number => stamp !== null);
  if (present.length === 0) return null;
  return Math.max(0, Math.trunc((Math.min(...present) - started) * 1000));
}

export function mergedLoopMetrics(snapshots: Fields[]): Fields {
  const steerCounts: Record<string, number> = {};
  for (const name of STEER_NAMES) steerCounts[name] = 0;
  let toolCalls = 0;
  let toolFailures = 0;
  let toolTimeMs = 0;
  let contextTokensFinal = 0;
  let refusalCount = 0;
  let consecutiveRefusals = 0;
  let lastRefusalReason: string | null = null;
  const slow: Fields[] = [];
  for (const snapshot of snapshots) {
    const steers = isRecord(snapshot["steer_counts"]) ? snapshot["steer_counts"] : {};
    for (const [bucket, count] of Object.entries(steers)) {
      if (Object.prototype.hasOwnProperty.call(steerCounts, bucket)) {
        steerCounts[bucket] = (steerCounts[bucket] ?? 0) + intValue(count);
      }
    }
    toolCalls += intValue(snapshot["tool_calls"]);
    toolFailures += intValue(snapshot["tool_failures"]);
    toolTimeMs += intValue(snapshot["tool_time_ms"]);
    contextTokensFinal = Math.max(contextTokensFinal, intValue(snapshot["context_tokens_final"]));
    refusalCount += intValue(snapshot["refusal_count"] ?? 0);
    const consecutive = intValue(snapshot["consecutive_refusals"] ?? 0);
    if (consecutive > consecutiveRefusals) {
      consecutiveRefusals = consecutive;
      const reason = snapshot["last_refusal_reason"];
      lastRefusalReason = typeof reason === "string" ? reason : null;
    }
    const slowEntries = snapshot["slow_tool_calls"];
    if (Array.isArray(slowEntries)) {
      for (const entry of slowEntries) {
        if (isRecord(entry)) slow.push(entry);
      }
    }
  }
  slow.sort((left, right) => intValue(right["duration_ms"]) - intValue(left["duration_ms"]));
  return {
    steer_counts: steerCounts,
    tool_calls: toolCalls,
    tool_failures: toolFailures,
    tool_time_ms: toolTimeMs,
    slow_tool_calls: slow.slice(0, SLOW_TOOL_CALLS),
    context_tokens_final: contextTokensFinal,
    refusal_count: refusalCount,
    consecutive_refusals: consecutiveRefusals,
    last_refusal_reason: lastRefusalReason,
  };
}

export interface ExecutorSummaryInput {
  prompt: string | null;
  provider: string | null;
  model: string | null;
  submissions: number;
  completed: boolean;
  budget_used: Fields;
  result_metrics: Fields | null;
}

export function executorSummary(entries: ExecutorSummaryInput[]): Fields[] {
  const grouped = new Map<string, Fields>();
  for (const item of entries) {
    const key = `${item.prompt ?? ""}\u0000${item.provider ?? ""}\u0000${item.model ?? ""}`;
    let entry = grouped.get(key);
    if (entry === undefined) {
      entry = {
        prompt: item.prompt,
        provider: item.provider,
        model: item.model,
        sessions: 0,
        submissions: 0,
        completed_sessions: 0,
        budget_used: {},
        total_tokens: 0,
      };
      grouped.set(key, entry);
    }
    entry["sessions"] = intValue(entry["sessions"]) + 1;
    entry["submissions"] = intValue(entry["submissions"]) + item.submissions;
    entry["completed_sessions"] = intValue(entry["completed_sessions"]) +
      (item.completed ? 1 : 0);
    const budget = entry["budget_used"] as Fields;
    for (const [dimension, value] of Object.entries(item.budget_used)) {
      if (typeof value === "number" && Number.isFinite(value)) {
        budget[dimension] = Number(budget[dimension] ?? 0) + value;
      }
    }
    const tokens = item.result_metrics?.["total_tokens"];
    if (typeof tokens === "number" && Number.isInteger(tokens)) {
      entry["total_tokens"] = intValue(entry["total_tokens"]) + tokens;
    }
  }
  return [...grouped.entries()]
    .sort((left, right) => (left[0] < right[0] ? -1 : left[0] > right[0] ? 1 : 0))
    .map(([, entry]) => entry);
}

export function mergeResults(results: Fields[]): Fields {
  const totals: Fields = {
    input_tokens: 0,
    output_tokens: 0,
    total_tokens: 0,
    model_calls: 0,
    tool_calls: 0,
    cost_usd: 0.0,
  };
  for (const result of results) {
    const metrics = isRecord(result["metrics"]) ? result["metrics"] : {};
    for (const [key, value] of Object.entries(metrics)) {
      if (typeof value === "number") {
        totals[key] = Number(totals[key] ?? 0) + value;
      }
    }
  }
  let budgetExceeded: unknown = null;
  for (const result of results) {
    const value = result["budget_exceeded"];
    if (value) {
      budgetExceeded = value;
      break;
    }
  }
  return {
    returncode: results.every((result) => result["returncode"] === 0) ? 0 : 1,
    timed_out: results.some((result) => result["timed_out"] === true),
    budget_exceeded: budgetExceeded,
    metrics: totals,
  };
}

export function emptyBriefSections(brief: string): string[] {
  const lines = brief.split(/\r?\n/);
  const headings = new Set(["Established facts", "Ruled out", "Open intents"]);
  const empty: string[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    const raw = (lines[index] ?? "").trim();
    const heading = (raw.startsWith("## ") ? raw.slice(3) : raw).trim();
    if (!headings.has(heading)) continue;
    const body = (lines[index + 1] ?? "").trim();
    if (body === "- none recorded") empty.push(heading);
  }
  return empty;
}

export function validRawEvaluation(raw: unknown): boolean {
  if (!isRecord(raw)) return false;
  if (typeof raw["success"] !== "boolean") return false;
  const score = raw["score"] ?? 0;
  if (typeof score === "boolean" || typeof score !== "number") return false;
  return true;
}
