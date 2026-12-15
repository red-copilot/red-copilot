export type Fields = Record<string, unknown>;

function isRecord(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function dictGet(
  mapping: Fields,
  key: string,
  fallback: unknown,
): unknown {
  return Object.prototype.hasOwnProperty.call(mapping, key) ? mapping[key] : fallback;
}

function intValue(value: unknown): number {
  if (typeof value === "boolean") return value ? 1 : 0;
  const number = Number(value);
  return Number.isFinite(number) ? Math.trunc(number) : 0;
}

export interface SweepOptions {
  error: string | null;
  concurrency: number;
  wall_time: number;
}

export function resolveSweepOptions(input: {
  parallel: number | null;
  concurrency: number;
  max_wall_time_seconds: number | null;
  wall_time: number;
  max_parallel_challenges: number;
  max_evaluation_wall_time_seconds: number;
}): SweepOptions {
  let concurrency = input.concurrency;
  if (input.parallel !== null) {
    if (input.parallel < 1) {
      return {error: "parallel must be at least 1", concurrency, wall_time: input.wall_time};
    }
    if (input.parallel > input.max_parallel_challenges) {
      return {
        error: `the platform allows at most ${input.max_parallel_challenges} running instances`,
        concurrency,
        wall_time: input.wall_time,
      };
    }
    if (concurrency !== 1 && concurrency !== input.parallel) {
      return {
        error: "parallel and concurrency disagree",
        concurrency,
        wall_time: input.wall_time,
      };
    }
    concurrency = input.parallel;
  }
  if (concurrency < 1 || concurrency > input.max_parallel_challenges) {
    return {
      error: `concurrency must be between 1 and ${input.max_parallel_challenges}`,
      concurrency,
      wall_time: input.wall_time,
    };
  }
  if (input.max_wall_time_seconds !== null && input.max_wall_time_seconds < 1) {
    return {
      error: "max_wall_time_seconds must be at least 1",
      concurrency,
      wall_time: input.wall_time,
    };
  }
  let wallTime = Math.min(
    input.wall_time,
    input.max_evaluation_wall_time_seconds,
  );
  if (input.max_wall_time_seconds !== null) {
    wallTime = Math.min(wallTime, input.max_wall_time_seconds);
  }
  return {error: null, concurrency, wall_time: wallTime};
}

export function sweepResult(input: {
  case_id: string;
  status: string;
  message: string;
}): Fields {
  return {
    run_id: null,
    benchmark: {challenge: input.case_id, case_id: input.case_id},
    status: input.status,
    success: false,
    score: 0.0,
    message: input.message,
  };
}

export function shapeCaseResult(input: {
  result: Fields;
  case_id: string;
  case_metadata: Fields;
}): Fields {
  const result = input.result;
  const benchmark = isRecord(result["benchmark"]) ? result["benchmark"] : {};
  const session = isRecord(benchmark["session"]) ? benchmark["session"] : {};
  const evaluation = isRecord(result["evaluation"]) ? result["evaluation"] : {};
  const updatedBenchmark: Fields = {
    ...benchmark,
    challenge: input.case_id,
    level: dictGet(input.case_metadata, "level", null),
    challenge_total_score: dictGet(input.case_metadata, "total_score", 0),
    hint_used: Boolean(session["hint_used"]),
    hint_trigger: session["hint_trigger"] ?? null,
  };
  const output: Fields = {...result};
  output["benchmark"] = updatedBenchmark;
  output["flags"] = {
    expected: intValue(dictGet(evaluation, "expected_flags", 0)),
    initial_correct: intValue(dictGet(evaluation, "initial_correct", 0)),
    remaining_at_start: intValue(dictGet(evaluation, "remaining_at_start", 0)),
    correct: intValue(dictGet(evaluation, "correct", 0)),
  };
  output["platform_cumulative_score"] = dictGet(
    evaluation,
    "platform_cumulative_score",
    null,
  );
  return output;
}

export function caseFailure(
  caseId: string,
  kind: string | null,
  errorType: string | null,
): Fields {
  const entry: Fields = {
    case_id: caseId,
    failure_kind: kind === null ? "case_error" : kind,
  };
  if (errorType !== null) entry["error_type"] = errorType;
  return entry;
}

export function conflictState(input: {
  kind: string | null;
  conflict_streak: number;
  cooldown_until: number;
  now: number;
  conflict_streak_limit: number;
  conflict_cooldown_seconds: number;
}): {conflict_streak: number; cooldown_until: number} {
  let streak = input.conflict_streak;
  let cooldown = input.cooldown_until;
  if (input.kind === "instance_conflict") {
    streak += 1;
    if (streak >= input.conflict_streak_limit) {
      streak = 0;
      cooldown = input.now + input.conflict_cooldown_seconds;
    }
  } else if (input.kind === null) {
    streak = 0;
  }
  return {conflict_streak: streak, cooldown_until: cooldown};
}

export function slotCanStart(input: {
  remaining: number;
  wall_time: number;
  rapid_failure_seconds: number;
}): boolean {
  const threshold = Math.min(
    input.rapid_failure_seconds,
    Math.max(1.0, input.wall_time / 2),
  );
  return !(input.remaining < threshold);
}

export function slotDecision(input: {
  result: Fields;
  best_correct: number;
  sessions_done: number;
  elapsed: number;
  wall_time: number;
  max_sessions: number;
  early_exit_fraction: number;
}): {best_correct: number; continue_slot: boolean; correct: number; gained: boolean} {
  const evaluation = isRecord(input.result["evaluation"]) ? input.result["evaluation"] : {};
  const correct = intValue(evaluation["correct"] || 0);
  const gained = correct > input.best_correct;
  const best = Math.max(input.best_correct, correct);
  if (input.result["success"]) {
    return {best_correct: best, continue_slot: false, correct, gained};
  }
  if (input.sessions_done >= input.max_sessions) {
    return {best_correct: best, continue_slot: false, correct, gained};
  }
  const earlyExit = input.elapsed < input.wall_time * input.early_exit_fraction;
  return {best_correct: best, continue_slot: earlyExit || gained, correct, gained};
}

export function dispatchBudget(input: {
  total_wall_time: number | null;
  elapsed: number;
  wall_time: number;
  floor_seconds: number;
  grace_seconds: number;
}): {allowed: boolean; wall_time: number} {
  if (input.total_wall_time === null) {
    return {allowed: true, wall_time: input.wall_time};
  }
  const remaining = input.total_wall_time - input.elapsed;
  if (remaining <= input.floor_seconds + input.grace_seconds) {
    return {allowed: false, wall_time: input.wall_time};
  }
  return {
    allowed: true,
    wall_time: input.wall_time > Math.trunc(remaining)
      ? Math.trunc(remaining)
      : input.wall_time,
  };
}

export function passWindowOpen(input: {
  total_wall_time: number | null;
  elapsed: number;
  floor_seconds: number;
  grace_seconds: number;
}): boolean {
  if (input.total_wall_time === null) return true;
  const remaining = input.total_wall_time - input.elapsed;
  return remaining > input.floor_seconds + input.grace_seconds;
}
