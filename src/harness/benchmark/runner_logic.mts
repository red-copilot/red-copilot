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

export function evaluationRejection(input: {
  is_mapping: boolean;
  raw: unknown;
}): string | null {
  if (!input.is_mapping || !isRecord(input.raw) || !validRawEvaluation(input.raw)) {
    return "benchmark evaluator returned an inconsistent result";
  }
  return null;
}

export interface RuntimeResultRecord {
  executor_id: string;
  session_id: string;
  index: number;
  agent_id: string;
  model: string | null;
  provider: string | null;
  prompt: string | null;
  status: string;
  completed: boolean;
  submissions: number;
  budget_used: Fields;
  metrics: Fields;
  result_metrics: Fields | null;
  summary_present: boolean;
  summary_missing_sections: string[];
  restart_briefs: Fields[];
  loop_snapshot: Fields;
  first_submission_at: number | null;
}

export interface BuildBenchmarkResultInput {
  run_id: string;
  case_id: string;
  case_domain: string;
  case_difficulty: string | null;
  benchmark_type: string;
  session_metadata: Fields;
  agent_id: string;
  status: string;
  termination_reason: string | null;
  summary: Fields;
  agent_report: Fields;
  success: boolean;
  score: number;
  message: unknown;
  milestones: Fields;
  evaluation: Fields;
  submissions: Fields[];
  cleanup: Fields;
  world: Fields;
  network: Fields;
  progress: Fields;
  duration_ms: number;
  agent_metrics: Fields;
  started: number;
  runtimes: RuntimeResultRecord[];
  competing: boolean;
}

function pythonRound(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

function submissionFraction(
  firstSubmissionMs: number | null,
  durationMs: number | null,
): number | null {
  if (firstSubmissionMs === null || durationMs === null || durationMs <= 0) return null;
  const fraction = firstSubmissionMs / durationMs;
  return pythonRound(Math.min(1.0, Math.max(0.0, fraction)), 3);
}

export function buildBenchmarkResult(input: BuildBenchmarkResultInput): Fields {
  const runtimes = input.runtimes;
  const stamps = runtimes.map((item) =>
    typeof item.first_submission_at === "number" ? item.first_submission_at : null
  );
  const firstMs = firstSubmissionMs(stamps, input.started);
  const loopSnapshots = runtimes.map((item) =>
    isRecord(item.loop_snapshot) ? item.loop_snapshot : {}
  );
  const result: Fields = {
    schema_version: "harness/result/v2",
    run_id: input.run_id,
    benchmark: {
      type: input.benchmark_type,
      case_id: input.case_id,
      domain: input.case_domain,
      difficulty: input.case_difficulty,
      session: input.session_metadata,
    },
    agent_id: input.agent_id,
    status: input.status,
    termination_reason: input.termination_reason,
    summary: input.summary,
    agent_report: input.agent_report,
    success: input.success,
    score: input.score,
    message: input.message,
    milestones: input.milestones,
    evaluation: input.evaluation,
    submissions: input.submissions,
    cleanup: input.cleanup,
    world: input.world,
    network: input.network,
    progress: input.progress,
    metrics: {
      duration_ms: input.duration_ms,
      ...input.agent_metrics,
      submissions_attempted: runtimes.reduce(
        (total, item) => total + intValue(item.submissions),
        0,
      ),
      first_submission_ms: firstMs,
      submitted_at_fraction: submissionFraction(firstMs, input.duration_ms),
      ...mergedLoopMetrics(loopSnapshots),
    },
  };
  const restartBriefs: Fields[] = [];
  for (const item of runtimes) {
    for (const entry of item.restart_briefs) {
      restartBriefs.push({
        executor_id: item.executor_id,
        session_id: item.session_id,
        ...entry,
      });
    }
  }
  if (restartBriefs.length > 0) result["restart_briefs"] = restartBriefs;
  if (input.competing) {
    result["executor_sessions"] = runtimes.map((item) => {
      const session: Fields = {
        id: item.session_id,
        executor_id: item.executor_id,
        index: item.index,
        agent_id: item.agent_id,
        model: item.model,
        provider: item.provider,
        prompt: item.prompt,
        status: item.status,
        objective_completed: item.completed,
        submissions: intValue(item.submissions),
        budget_used: item.budget_used,
        metrics: item.metrics,
        summary_present: item.summary_present,
        summary_sections_missing: item.summary_missing_sections,
      };
      if (item.restart_briefs.length > 0) {
        session["restart_briefs"] = item.restart_briefs;
      }
      return session;
    });
    result["executor_summary"] = executorSummary(
      runtimes.map((item) => ({
        prompt: item.prompt,
        provider: item.provider,
        model: item.model,
        submissions: intValue(item.submissions),
        completed: item.completed,
        budget_used: item.budget_used,
        result_metrics: item.result_metrics,
      })),
    );
  }
  return result;
}

export function submissionArtifacts(input: {
  submission_type: string;
  value_sha256: string;
  accepted: boolean;
  score_delta: number;
  completed: boolean;
  metadata: Fields;
}): Fields {
  const digest16 = input.value_sha256.slice(0, 16);
  const scoreDelta = Number.isInteger(input.score_delta)
    ? input.score_delta.toFixed(1)
    : String(input.score_delta);
  const completed = input.completed ? "True" : "False";
  const verdict = input.accepted ? "accepted" : "rejected";
  return {
    result_record: {
      accepted: input.accepted,
      score_delta: input.score_delta,
      completed: input.completed,
      metadata: input.metadata,
      value_sha256: input.value_sha256,
    },
    observation_id: `submission:${digest16}`,
    feedback_id: `benchmark-feedback:${digest16}`,
    rejection_id: `benchmark-rejection:${digest16}`,
    verdict_summary:
      `platform ${verdict} a ${input.submission_type} candidate ` +
      `(score delta ${scoreDelta}, completed=${completed})`,
    observation_content: {
      submission_type: input.submission_type,
      value_sha256: input.value_sha256,
      accepted: input.accepted,
      score_delta: input.score_delta,
      completed: input.completed,
      metadata: input.metadata,
    },
    failure_attributes: {
      submission_type: input.submission_type,
      value_sha256: input.value_sha256,
    },
    feedback_data: {
      submission_type: input.submission_type,
      accepted: input.accepted,
      score_delta: input.score_delta,
      completed: input.completed,
      metadata: input.metadata,
      value_sha256: input.value_sha256,
    },
  };
}

export function submissionRecords(input: {
  submission_type: string;
  value_sha256: string;
  accepted: boolean;
  score_delta: number;
  completed: boolean;
  metadata: Fields;
  benchmark: string;
  run_id: string;
  world_revision: number;
}): Fields {
  const artifacts = submissionArtifacts(input);
  const observationId = String(artifacts["observation_id"]);
  const observation: Fields = {
    id: observationId,
    type: "benchmark.submission.feedback",
    content: artifacts["observation_content"],
    confidence: 1.0,
    source: input.benchmark,
  };
  const failure: Fields | null = input.accepted ? null : {
    id: String(artifacts["rejection_id"]),
    type: "benchmark.candidate_rejected",
    message: "Benchmark rejected submitted candidate",
    recoverable: true,
    attributes: artifacts["failure_attributes"],
  };
  return {
    result_record: artifacts["result_record"],
    verdict_summary: artifacts["verdict_summary"],
    observation,
    failure,
    verdict_observation: {
      observation_id: observationId,
      run_id: input.run_id,
      producer: "benchmark_evaluator",
      world_revision: input.world_revision,
      kind: "benchmark.submission.verdict",
      summary: artifacts["verdict_summary"],
    },
    feedback: artifacts["feedback_data"],
  };
}
