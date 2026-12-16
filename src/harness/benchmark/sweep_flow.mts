import {caseFailure, conflictState} from "./sweep_logic.mts";
import {extractFlags, isInstanceConflict, registerInstance} from "./tsec_logic.mts";

export type Fields = Record<string, unknown>;

export const PLATFORM_FAILURE_VPN = "vpn_unreachable";

function countZero(value: number): string {
  return String(Math.round(value));
}

export function registerInstanceOutcome(input: {
  open: string[];
  code: string;
  limit: number;
}): {message: string | null; open: string[]} {
  const result = registerInstance(input);
  const message = result.error === "duplicate"
    ? `challenge already has a running instance: ${input.code}`
    : result.error === "limit"
    ? `concurrent instance limit reached (${input.limit}); retry this case on a later pass`
    : null;
  return {message, open: result.open};
}

export function startRetryAction(input: {
  error_name: string;
  message: string;
  resource_attempts: number;
  resource_retries: number;
  conflict_attempts: number;
  conflict_attempts_limit: number;
}): "resource" | "conflict" | "raise" {
  if (
    input.error_name === "ResourceUnavailable" &&
    input.resource_attempts < input.resource_retries
  ) {
    return "resource";
  }
  if (
    isInstanceConflict(input.error_name, input.message) &&
    input.conflict_attempts < input.conflict_attempts_limit
  ) {
    return "conflict";
  }
  return "raise";
}

export function uniqueFlagValues(rawJsonl: string): string[] {
  const seen = new Set<string>();
  const values: string[] = [];
  for (const value of extractFlags(rawJsonl)) {
    if (seen.has(value)) continue;
    seen.add(value);
    values.push(value);
  }
  return values;
}

export function discoverAction(input: {
  kind: string | null;
  attempt: number;
  attempts: number;
}): "raise" | "retry" {
  if (input.kind === PLATFORM_FAILURE_VPN) return "raise";
  if (input.attempt >= input.attempts - 1) return "raise";
  return "retry";
}

export function failurePlan(input: {
  case_id: string;
  kind: string | null;
  error_type: string;
  conflict_streak: number;
  cooldown_until: number;
  now: number;
  conflict_streak_limit: number;
  conflict_cooldown_seconds: number;
  fatal_kinds: string[];
}): Fields {
  const failure = caseFailure(input.case_id, input.kind, input.error_type);
  const state = conflictState({
    kind: input.kind,
    conflict_streak: input.conflict_streak,
    cooldown_until: input.cooldown_until,
    now: input.now,
    conflict_streak_limit: input.conflict_streak_limit,
    conflict_cooldown_seconds: input.conflict_cooldown_seconds,
  });
  const fatal = input.kind !== null && input.fatal_kinds.includes(input.kind);
  return {
    failure,
    conflict_streak: state.conflict_streak,
    cooldown_until: state.cooldown_until,
    fatal,
    platform_message: `platform failure: ${input.kind}`,
    case_message: `case failed: ${input.error_type}`,
  };
}

export function cooldownMessage(delay: number): string {
  return `[tsec] cooling dispatch ${countZero(delay)}s after persistent instance conflicts`;
}

export function continuingMessage(input: {
  case_id: string;
  sessions_done: number;
  elapsed: number;
  correct: number;
}): string {
  return `[tsec] ${input.case_id} session ${input.sessions_done} ended in ` +
    `${countZero(input.elapsed)}s (flags ${input.correct}); continuing in the same slot`;
}

export function conflictWaitMessage(input: {
  case_id: string;
  wait: number;
  attempt: number;
  limit: number;
}): string {
  return `[tsec] instance slots full for ${input.case_id}; waiting ` +
    `${countZero(input.wait)}s (${input.attempt}/${input.limit})`;
}

export function passMessage(input: {
  pass_index: number;
  max_passes: number;
  cases: number;
  completed: number;
}): string {
  return `[tsec] pass ${input.pass_index + 1}/${input.max_passes}: ` +
    `${input.cases} cases, ${input.completed} newly completed`;
}

export function scorelessMessage(count: number): string {
  return `[tsec] scoreless pass ${count}; continuing the endgame`;
}

export function reapedMessage(count: number): string {
  return `[tsec] re-closed ${count} leaked challenge instance(s) at the pass boundary`;
}

export function teardownFailureMessage(input: {
  case_id: string;
  error_name: string;
}): string {
  return `[tsec] closing challenge ${input.case_id} failed after retries ` +
    `(${input.error_name}); the platform will reclaim the container`;
}

export function discoverRetryMessage(input: {
  error_name: string;
  wait: number;
  attempt: number;
  attempts: number;
}): string {
  return `[tsec] challenge listing failed (${input.error_name}); retrying in ` +
    `${countZero(input.wait)}s (${input.attempt}/${input.attempts})`;
}

export function preflightRetryMessage(input: {
  error_name: string;
  wait: number;
  attempt: number;
  attempts: number;
}): string {
  return `[tsec] platform preflight failed (${input.error_name}); retrying in ` +
    `${countZero(input.wait)}s (${input.attempt}/${input.attempts})`;
}

export function passOutcome(input: {
  pass_results: Fields[];
  pass_index: number;
  max_passes: number;
  cases: number;
  zero_score_passes: number;
}): Fields {
  const rawByCase: Record<string, Fields> = {};
  for (const item of input.pass_results) {
    const rawBenchmark = item["benchmark"];
    const benchmark = typeof rawBenchmark === "object" && rawBenchmark !== null
      ? rawBenchmark as Fields
      : {};
    const caseId = benchmark["challenge"];
    if (caseId) rawByCase[String(caseId)] = item;
  }
  const completedNow = input.pass_results.filter((item) => Boolean(item["success"])).length;
  const zeroScore = completedNow === 0 ? input.zero_score_passes + 1 : 0;
  const messages = [
    passMessage({
      pass_index: input.pass_index,
      max_passes: input.max_passes,
      cases: input.cases,
      completed: completedNow,
    }),
  ];
  if (zeroScore > 0) messages.push(scorelessMessage(zeroScore));
  return {
    raw_by_case: rawByCase,
    completed_now: completedNow,
    zero_score_passes: zeroScore,
    messages,
  };
}
