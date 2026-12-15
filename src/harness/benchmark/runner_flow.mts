import {createHash} from "node:crypto";
import {buildBenchmarkResult} from "./runner_logic.mts";
import type {RuntimeResultRecord} from "./runner_logic.mts";

export type Fields = Record<string, unknown>;

function isRecord(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function pyStr(value: unknown): string {
  if (value === null || value === undefined) return "None";
  if (value === true) return "True";
  if (value === false) return "False";
  if (typeof value === "string") return value;
  if (Array.isArray(value) || isRecord(value)) return JSON.stringify(value);
  return String(value);
}

export function goalSpec(input: {
  benchmark: string;
  case_id: string;
  description: string;
}): Fields {
  return {
    id: `goal:${input.case_id}:objective`,
    description: input.description,
    status: "active",
    priority: 1.0,
    attributes: {benchmark: input.benchmark, case_id: input.case_id},
  };
}

export function targetSpecs(input: {
  targets: Array<{id: string; address: string; metadata: Fields}>;
}): Fields[] {
  return input.targets.map((target) => ({
    id: target.id,
    type: "benchmark.target",
    attributes: {address: target.address, ...target.metadata},
  }));
}

export function taskSpec(input: {
  case_id: string;
  benchmark: string;
  difficulty: string | null;
  objective_description: string;
}): Fields {
  return {
    apiVersion: "harness/v1",
    id: input.case_id,
    name: input.case_id,
    category: input.benchmark,
    difficulty: input.difficulty,
    objective: {description: input.objective_description},
  };
}

export function startEvents(input: {
  benchmark: string;
  case_id: string;
  agent_id: string;
  seed: number;
  world_revision: number;
  competing: boolean;
  shared_findings: string | null;
  runtimes: Array<{
    executor_id: string;
    session_id: string;
    model: string | null;
    root: string;
  }>;
}): Fields {
  return {
    run_started: {
      benchmark: input.benchmark,
      case_id: input.case_id,
      agent_id: input.agent_id,
      seed: input.seed,
      world_revision: input.world_revision,
    },
    sessions_planned: {
      count: input.runtimes.length,
      competing: input.competing,
      shared_findings: input.shared_findings,
      sessions: input.runtimes.map((item) => ({
        executor_id: item.executor_id,
        session_id: item.session_id,
        model: item.model,
        root: item.root,
      })),
    },
  };
}

export function executorStartEvents(input: {
  executor_id: string;
  session_id: string;
  model: string | null;
  budgets: Fields;
  live_steer: boolean;
  typed_event_channel: string;
  submission_channels: string[];
}): Fields {
  return {
    started: {
      executor_id: input.executor_id,
      session_id: input.session_id,
      model: input.model,
      budgets: input.budgets,
    },
    capabilities: {
      executor_id: input.executor_id,
      live_steer: input.live_steer,
      typed_event_channel: input.typed_event_channel,
      submission_channels: input.submission_channels,
    },
  };
}

export function executorFinishedEvent(input: {
  executor_id: string;
  status: string;
  submissions: number;
}): Fields {
  return {
    executor_id: input.executor_id,
    status: input.status,
    submissions: input.submissions,
  };
}

export function summaryIncompleteEvent(input: {
  executor_id: string;
  has_file: boolean;
  sections: string[];
}): Fields | null {
  if (input.sections.length === 0) return null;
  return {
    executor_id: input.executor_id,
    reason: input.has_file ? "sections_missing" : "summary_missing",
    sections_missing: input.sections,
  };
}

export function restartPlan(input: {
  reason: string;
  restarts: number;
  brief: string;
  notes_count: number;
  empty_sections: string[];
  from_session: string | null;
}): Fields {
  const briefChars = Array.from(input.brief).length;
  const briefMetrics = {
    brief_chars: briefChars,
    notes_count: input.notes_count,
    empty_sections: input.empty_sections,
  };
  const attempt = input.restarts + 1;
  return {
    attempt,
    event_base: {
      reason: input.reason,
      from_session: input.from_session,
      degraded: true,
      ...briefMetrics,
    },
    record: {index: attempt, reason: input.reason, ...briefMetrics},
    observation: {
      reason: input.reason,
      brief_file: "carry-forward.md",
      brief_chars: briefChars,
      message: input.brief,
    },
  };
}

export function restartEvent(input: {
  reason: string;
  from_session: string | null;
  to_session: string | null;
  degraded: boolean;
  brief_chars: number;
  notes_count: number;
  empty_sections: string[];
  restart?: number | null;
  error_type?: string | null;
  stage?: string | null;
}): Fields {
  const data: Fields = {
    reason: input.reason,
    from_session: input.from_session,
    to_session: input.to_session,
    degraded: input.degraded,
    brief_chars: input.brief_chars,
    notes_count: input.notes_count,
    empty_sections: input.empty_sections,
  };
  if (input.restart !== undefined && input.restart !== null) {
    data["restart"] = input.restart;
  }
  if (typeof input.error_type === "string") {
    data["error_type"] = input.error_type;
    data["stage"] = input.stage ?? null;
  }
  return data;
}

export function raceErrorEvent(input: {
  executor_id: string;
  error_type: string;
  kind: "error" | "stop_error";
}): Fields {
  return {
    executor_id: input.executor_id,
    error_type: input.error_type,
    message: input.kind === "error"
      ? "competing session failed; details omitted"
      : "session failed while stopping; details omitted",
  };
}

export function finalizeOutcome(input: {
  evaluation: Fields | null;
  evaluation_error: string | null;
  objective_completed: boolean;
  timed_out: boolean;
  agent_budget_exceeded: unknown;
  remaining_budget_fraction: number;
}): Fields {
  const available = input.evaluation_error === null && input.evaluation !== null;
  const failureType = input.evaluation_error ?? "RuntimeError";
  const budgetExhausted =
    Boolean(input.agent_budget_exceeded) || input.remaining_budget_fraction <= 0.0;
  let status: string;
  if (input.evaluation_error !== null) {
    status = "error";
  } else if (input.objective_completed) {
    status = "objective_completed";
  } else if (input.timed_out) {
    status = "timeout";
  } else if (budgetExhausted) {
    status = "budget_exceeded";
  } else {
    status = "finished";
  }
  const terminationReason = input.objective_completed
    ? "objective-complete"
    : budgetExhausted
    ? "budget-exhausted"
    : null;
  const success = available && Boolean(input.evaluation?.["success"]);
  const score = available ? Number(input.evaluation?.["score"] ?? 0) : 0.0;
  const fallback = {
    success: false,
    score: 0.0,
    message: "benchmark evaluator unavailable",
    milestones: {},
    metadata: {available: false, error_type: failureType},
  };
  const effective = available && input.evaluation !== null ? input.evaluation : fallback;
  return {
    available,
    budget_exhausted: budgetExhausted,
    status,
    termination_reason: terminationReason,
    success,
    score,
    failure_type: failureType,
    fallback_evaluation: available ? null : fallback,
    message: effective["message"] ?? null,
    milestones: isRecord(effective["milestones"]) ? effective["milestones"] : {},
    evaluation_metadata: isRecord(effective["metadata"]) ? effective["metadata"] : {},
  };
}

export interface RuntimeResultEntry {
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
  result_present: boolean;
  summary_present: boolean;
  summary_missing_sections: string[];
  restart_briefs: Fields[];
  loop_snapshot: Fields;
  first_submission_at: number | null;
}

export interface AssembleRunResultInput {
  run_id: string;
  case_id: string;
  case_domain: string;
  case_difficulty: string | null;
  benchmark_type: string;
  session_metadata: Fields;
  agent_id: string;
  outcome: Fields;
  summary: Fields;
  agent_report: Fields;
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
  runtimes: RuntimeResultEntry[];
  competing: boolean;
}

export function assembleRunResult(input: AssembleRunResultInput): Fields {
  const runtimes: RuntimeResultRecord[] = input.runtimes.map((item) => ({
    executor_id: item.executor_id,
    session_id: item.session_id,
    index: item.index,
    agent_id: item.agent_id,
    model: item.model,
    provider: item.provider,
    prompt: item.prompt,
    status: item.status,
    completed: item.completed,
    submissions: item.submissions,
    budget_used: item.budget_used,
    metrics: item.metrics,
    result_metrics: item.result_present ? item.metrics : null,
    summary_present: item.summary_present,
    summary_missing_sections: item.summary_missing_sections,
    restart_briefs: item.restart_briefs,
    loop_snapshot: item.loop_snapshot,
    first_submission_at: item.first_submission_at,
  }));
  return buildBenchmarkResult({
    run_id: input.run_id,
    case_id: input.case_id,
    case_domain: input.case_domain,
    case_difficulty: input.case_difficulty,
    benchmark_type: input.benchmark_type,
    session_metadata: input.session_metadata,
    agent_id: input.agent_id,
    status: String(input.outcome["status"] ?? ""),
    termination_reason: (input.outcome["termination_reason"] ?? null) as string | null,
    summary: input.summary,
    agent_report: input.agent_report,
    success: Boolean(input.outcome["success"]),
    score: Number(input.outcome["score"] ?? 0),
    message: input.message,
    milestones: input.milestones,
    evaluation: input.evaluation,
    submissions: input.submissions,
    cleanup: input.cleanup,
    world: input.world,
    network: input.network,
    progress: input.progress,
    duration_ms: input.duration_ms,
    agent_metrics: input.agent_metrics,
    started: input.started,
    runtimes,
    competing: input.competing,
  });
}

export function submissionProposedEvent(input: {
  submission_type: string;
  value_sha256: string;
  executor_id: string | null;
}): Fields {
  return {
    type: input.submission_type,
    value_sha256: input.value_sha256,
    executor_id: input.executor_id,
  };
}

export function rejectionRecord(input: {
  rejection_id: string;
  failure_attributes: Fields;
}): Fields {
  return {
    id: input.rejection_id,
    type: "benchmark.candidate_rejected",
    message: "Benchmark rejected submitted candidate",
    recoverable: true,
    attributes: input.failure_attributes,
  };
}

export function coreSubmissionObservation(input: {
  attempted: number;
  accepted: boolean;
  completed: boolean;
  value: string;
}): Fields {
  return {
    observation_id: `submit:${input.attempted}`,
    producer: "harness.evaluator",
    kind: "benchmark.submission",
    payload: {
      accepted: input.accepted,
      completed: input.completed,
      value_sha256: createHash("sha256").update(input.value).digest("hex"),
    },
  };
}

export function coreEvaluationWitness(input: {
  case_id: string;
  objective: string;
  score: number;
}): Fields {
  return {
    observation: {
      observation_id: "platform-evaluation",
      producer: "harness.evaluator",
      kind: "benchmark.evaluation",
      payload: {success: true, score: input.score},
    },
    evidence: {
      evidence_id: `${input.case_id}:objective`,
      proposition: input.objective,
      observations: ["platform-evaluation"],
      producer: "harness.evaluator",
      supports: true,
    },
  };
}

export function coreCaseResult(input: {
  run_id: string;
  case_id: string;
  error_type: string | null;
  objective_closed: boolean;
  reason: string;
  duration_ms: number;
  submissions_attempted: number;
  submissions_accepted: number;
  terminal_reason: string | null;
  verdict: string | null;
  metrics: Fields;
  score: number;
}): Fields {
  return {
    run_id: input.run_id,
    case_id: input.case_id,
    status: input.error_type ? "error" : input.objective_closed ? "solved" : "ended",
    success: input.objective_closed,
    score: input.score,
    reason: input.reason,
    duration_ms: input.duration_ms,
    submissions_attempted: input.submissions_attempted,
    submissions_accepted: input.submissions_accepted,
    terminal_reason: input.terminal_reason,
    verdict: input.verdict,
    metrics: input.metrics,
    error_type: input.error_type,
  };
}

export function coreContextObservation(input: {
  text: string;
  revision: number;
}): Fields {
  return {type: "core.context", data: {text: input.text, revision: input.revision}};
}

export function teardownFailure(input: {error_type: string}): Fields {
  return {
    error: `${input.error_type}: details omitted`,
    event_data: {
      error_type: input.error_type,
      message: "benchmark teardown failed; details omitted",
    },
  };
}

export function coreStatement(input: {
  case_id: string;
  benchmark: string;
  metadata: Fields;
}): {statement: string; placeholder: boolean} {
  const statement = input.metadata["statement"];
  if (typeof statement === "string" && statement.length > 0) {
    return {statement, placeholder: false};
  }
  return {
    statement: `Solve challenge ${input.case_id} (${input.benchmark}).`,
    placeholder: true,
  };
}

export function competitionState(input: {competition: Fields}): Fields {
  const competition = input.competition;
  const competitionId = pyStr(competition["id"] ?? null);
  const nameValue = Object.prototype.hasOwnProperty.call(competition, "name")
    ? competition["name"]
    : competitionId;
  const competitionName = pyStr(nameValue);
  const status = competition["status"] ?? null;
  return {
    competition_id: competitionId,
    competition_name: competitionName,
    error: status === "running"
      ? null
      : `competition '${competitionName}' is ${pyStr(status)}; wait for it to start`,
  };
}

export function selectRunCases(input: {
  cases: Fields[];
  challenge_ids: string[];
  max_cases: number | null;
}): Fields[] {
  let cases = input.cases;
  if (input.challenge_ids.length > 0) {
    const wanted = new Set(input.challenge_ids);
    cases = cases.filter((item) => {
      const metadata = isRecord(item["metadata"]) ? item["metadata"] : {};
      const id = item["id"];
      const name = metadata["name"];
      return (typeof id === "string" && wanted.has(id)) ||
        (typeof name === "string" && wanted.has(name));
    });
  }
  if (input.max_cases !== null) cases = cases.slice(0, input.max_cases);
  return cases;
}
