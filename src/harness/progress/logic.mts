import {
  USAGE_DIMENSION_SOURCES,
  exceededUsageDimension,
} from "../budget/logic.mts";

export type Fields = Record<string, unknown>;

export const STEER_BUCKET_NAMES = ["hint", "finalize", "submission", "verification"] as const;

export interface RestartConstants {
  CONTEXT_RESTART_TOOL_CALLS: number;
  CONTEXT_RESTART_BUDGET_FRACTION: number;
  CONTEXT_RESTART_TOKENS: number;
  CONTEXT_COMPACTION_FRACTION: number;
  CONTEXT_RESTART_LOAD_FRACTION: number;
  MAX_CONTEXT_RESTARTS: number;
}

export const DEFAULT_RESTART_CONSTANTS: RestartConstants = {
  CONTEXT_RESTART_TOOL_CALLS: 300,
  CONTEXT_RESTART_BUDGET_FRACTION: 0.6,
  CONTEXT_RESTART_TOKENS: 150_000,
  CONTEXT_COMPACTION_FRACTION: 0.40,
  CONTEXT_RESTART_LOAD_FRACTION: 0.70,
  MAX_CONTEXT_RESTARTS: 2,
};

function isRecord(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOwn(value: Fields, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function fieldOrNull(data: Fields, key: string): unknown {
  if (!hasOwn(data, key)) return null;
  const value = data[key];
  return value === undefined ? null : value;
}

function pyTruthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false) return false;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0 && !Number.isNaN(value);
  if (typeof value === "string") return value.length > 0;
  if (Array.isArray(value)) return value.length > 0;
  if (isRecord(value)) return Object.keys(value).length > 0;
  return true;
}

function pyStr(value: unknown): string {
  if (typeof value === "string") return value;
  if (value === null || value === undefined) return "None";
  if (typeof value === "boolean") return value ? "True" : "False";
  if (typeof value === "number" || typeof value === "bigint") return String(value);
  return String(value);
}

function num(value: unknown, fallback = 0): number {
  if (typeof value === "number" && !Number.isNaN(value)) return value;
  if (typeof value === "boolean") return value ? 1 : 0;
  return fallback;
}

function ensureRecord(state: Fields, key: string): Fields {
  const value = state[key];
  if (isRecord(value)) return value;
  const created: Fields = {};
  state[key] = created;
  return created;
}

function ensureList(state: Fields, key: string): unknown[] {
  const value = state[key];
  if (Array.isArray(value)) return value;
  const created: unknown[] = [];
  state[key] = created;
  return created;
}

function cloneState(state: Fields): Fields {
  return structuredClone(state);
}

function resolveConstants(input: unknown): RestartConstants {
  const data = isRecord(input) ? input : {};
  const read = (key: keyof RestartConstants): number => {
    const value = data[key];
    return typeof value === "number" ? value : DEFAULT_RESTART_CONSTANTS[key];
  };
  return {
    CONTEXT_RESTART_TOOL_CALLS: read("CONTEXT_RESTART_TOOL_CALLS"),
    CONTEXT_RESTART_BUDGET_FRACTION: read("CONTEXT_RESTART_BUDGET_FRACTION"),
    CONTEXT_RESTART_TOKENS: read("CONTEXT_RESTART_TOKENS"),
    CONTEXT_COMPACTION_FRACTION: read("CONTEXT_COMPACTION_FRACTION"),
    CONTEXT_RESTART_LOAD_FRACTION: read("CONTEXT_RESTART_LOAD_FRACTION"),
    MAX_CONTEXT_RESTARTS: read("MAX_CONTEXT_RESTARTS"),
  };
}

function actionIntentSkill(intent: unknown): unknown {
  if (!isRecord(intent)) return null;
  return intent["skill_id"] ?? null;
}

function applyProgressUpdate(state: Fields, data: Fields): void {
  const current = hasOwn(data, "current_subgoal") ? data["current_subgoal"] : data["subgoal"];
  if (typeof current === "string" && current) state["current_subgoal"] = current;

  const claimed = ensureList(state, "claimed_completed_subgoals");
  const completed = data["completed_subgoal"];
  if (typeof completed === "string" && !claimed.includes(completed)) claimed.push(completed);

  if (data["objective_completed"] === true) {
    const claims = ensureList(state, "completion_claims");
    const goal = pyTruthy(data["goal_id"])
      ? data["goal_id"]
      : pyTruthy(state["active_goal"])
        ? state["active_goal"]
        : "objective";
    const claim = pyStr(goal);
    if (!claims.includes(claim)) claims.push(claim);
  }

  const blockedList = ensureList(state, "blocked_subgoals");
  const blocked = data["blocked_subgoal"];
  if (typeof blocked === "string" && !blockedList.includes(blocked)) blockedList.push(blocked);

  const claims = ensureList(state, "claims");
  const fact = data["confirmed_fact"];
  if (typeof fact === "string" && !claims.includes(fact)) claims.push(fact);

  const expected = data["expected_observation"];
  if (typeof expected === "string" && expected) state["expected_observation"] = expected;

  const actual = data["actual_observation"];
  if (typeof actual === "string" && actual) state["actual_observation"] = actual;

  const hypothesis = data["hypothesis"];
  if (isRecord(hypothesis) && typeof hypothesis["id"] === "string") {
    const item: Fields = {
      id: hypothesis["id"],
      statement: hasOwn(hypothesis, "statement") ? hypothesis["statement"] : null,
      status: hasOwn(hypothesis, "status") ? hypothesis["status"] : "open",
      confidence: hasOwn(hypothesis, "confidence") ? hypothesis["confidence"] : null,
      evidence_for: Array.isArray(hypothesis["evidence_for"])
        ? [...hypothesis["evidence_for"]]
        : [],
      evidence_against: Array.isArray(hypothesis["evidence_against"])
        ? [...hypothesis["evidence_against"]]
        : [],
    };
    ensureRecord(state, "hypotheses")[hypothesis["id"]] = item;
  }

  if (data["made_progress"] === false) {
    state["no_progress_count"] = num(state["no_progress_count"]) + 1;
    state["unconfirmed_progress"] = num(state["unconfirmed_progress"]) + 1;
  }
}

function recordToolCall(state: Fields, data: Fields): void {
  state["tool_calls"] = num(state["tool_calls"]) + 1;
  state["actual_observation"] = null;
  state["consecutive_refusals"] = 0;
  state["last_refusal_reason"] = null;
  const action: Fields = {
    tool: fieldOrNull(data, "tool"),
    tool_call_id: fieldOrNull(data, "tool_call_id"),
    status: "running",
    skill_id: actionIntentSkill(state["action_intent"]),
  };
  state["last_action"] = action;
  const callId = action["tool_call_id"];
  if (typeof callId === "string" && callId) {
    ensureRecord(state, "active_actions")[callId] = {...action};
  }
  const expected = data["expected_observation"];
  if (typeof expected === "string" && expected) state["expected_observation"] = expected;
}

function recordToolResult(state: Fields, data: Fields): void {
  const failed = pyTruthy(fieldOrNull(data, "is_error") ?? false);
  const callId = fieldOrNull(data, "tool_call_id");
  let activeAction: Fields = {};
  if (typeof callId === "string") {
    const active = ensureRecord(state, "active_actions");
    const previous = active[callId];
    if (isRecord(previous)) activeAction = previous;
    delete active[callId];
  }
  const activeSkill = activeAction["skill_id"];
  const skillId = pyTruthy(activeSkill) ? activeSkill : actionIntentSkill(state["action_intent"]);
  const action: Fields = {
    tool: fieldOrNull(data, "tool"),
    tool_call_id: callId,
    status: failed ? "failed" : "succeeded",
    skill_id: skillId,
  };
  state["last_action"] = action;
  const actual = data["observation"];
  if (typeof actual === "string" && actual) state["actual_observation"] = actual;
  if (failed) {
    state["failure_count"] = num(state["failure_count"]) + 1;
    state["consecutive_tool_failures"] = num(state["consecutive_tool_failures"]) + 1;
    const toolName = action["tool"];
    if (typeof toolName === "string" && toolName) state["last_failed_tool"] = toolName;
    if (typeof skillId === "string" && skillId) {
      const counts = ensureRecord(state, "failed_skill_counts");
      counts[skillId] = num(counts[skillId]) + 1;
    }
  } else {
    state["execution_succeeded"] = num(state["execution_succeeded"]) + 1;
    state["consecutive_tool_failures"] = 0;
  }
  if (failed) state["no_progress_count"] = num(state["no_progress_count"]) + 1;
  state["unconfirmed_progress"] = num(state["unconfirmed_progress"]) + 1;
}

export function recordEvent(stateInput: Fields, event: Fields): Fields {
  const state = cloneState(stateInput);
  state["event_count"] = num(state["event_count"]) + 1;
  state["last_event_type"] = event["type"] ?? null;
  state["last_event_id"] = event["event_id"] ?? null;
  const data: Fields = isRecord(event["data"]) ? event["data"] : {};
  const type = event["type"];
  if (type === "tool.call") {
    recordToolCall(state, data);
  } else if (type === "tool.result") {
    recordToolResult(state, data);
  } else if (type === "progress.updated") {
    applyProgressUpdate(state, data);
  } else if (type === "goal.completed") {
    const raw = pyTruthy(data["goal_id"])
      ? data["goal_id"]
      : pyTruthy(state["active_goal"])
        ? state["active_goal"]
        : "objective";
    if (typeof raw === "string") {
      const claims = ensureList(state, "completion_claims");
      if (!claims.includes(raw)) claims.push(raw);
    }
  } else if (type === "model.response") {
    if (data["refusal"] === true) {
      const reason = data["refusal_reason"];
      state["refusal_count"] = num(state["refusal_count"]) + 1;
      state["consecutive_refusals"] = num(state["consecutive_refusals"]) + 1;
      state["last_refusal_reason"] = typeof reason === "string" && reason ? reason : "refusal";
    } else {
      state["consecutive_refusals"] = 0;
      state["last_refusal_reason"] = null;
    }
  } else if (type === "model.request") {
    const raw = hasOwn(data, "count") ? data["count"] : 1;
    if (typeof raw === "boolean") {
      if (raw) state["model_calls"] = num(state["model_calls"]) + 1;
    } else if (typeof raw === "number" && Number.isInteger(raw) && raw > 0) {
      state["model_calls"] = num(state["model_calls"]) + raw;
    }
  } else if (type === "model.usage") {
    for (const [field, source] of [["tokens", "total_tokens"], ["cost_usd", "cost_usd"]] as const) {
      const value = data[source];
      let amount: number | null = null;
      if (typeof value === "boolean") amount = value ? 1 : 0;
      else if (typeof value === "number" && value >= 0) amount = value;
      if (amount !== null) {
        const used = ensureRecord(state, "budget_used");
        used[field] = num(used[field], 0) + amount;
      }
    }
    let prompt = 0;
    for (const key of ["input_tokens", "cache_read_tokens"]) {
      const value = data[key];
      if (typeof value === "number" && Number.isInteger(value) && value > 0) prompt += value;
    }
    if (prompt) state["context_tokens_final"] = prompt;
  }
  return state;
}

export function recordIntent(stateInput: Fields, intent: Fields): Fields {
  const state = cloneState(stateInput);
  state["action_intent"] = structuredClone(intent);
  if (pyTruthy(intent["subgoal_id"])) state["current_subgoal"] = intent["subgoal_id"];
  const expected = intent["expected_observations"];
  state["expected_observation"] =
    Array.isArray(expected) && expected.length > 0 ? expected[0] : null;
  state["actual_observation"] = null;
  return state;
}

export function recordVerification(stateInput: Fields, data: Fields): Fields {
  const state = cloneState(stateInput);
  state["last_verification"] = structuredClone(data);
  const status = data["status"];
  if (status === "verified") {
    state["verified_actions"] = num(state["verified_actions"]) + 1;
    state["evidence_confirmed"] = num(state["evidence_confirmed"]) + 1;
    state["no_progress_count"] = 0;
    state["unconfirmed_progress"] = 0;
  } else if (status === "contradicted") {
    state["contradicted_actions"] = num(state["contradicted_actions"]) + 1;
    const lastAction = isRecord(state["last_action"]) ? state["last_action"] : {};
    if (lastAction["status"] !== "failed") {
      state["failure_count"] = num(state["failure_count"]) + 1;
      state["no_progress_count"] = num(state["no_progress_count"]) + 1;
    }
    state["unconfirmed_progress"] = num(state["unconfirmed_progress"]) + 1;
  } else if (status === "pending") {
    state["pending_actions"] = num(state["pending_actions"]) + 1;
  } else if (status === "unavailable") {
    state["unavailable_actions"] = num(state["unavailable_actions"]) + 1;
  }
  return state;
}

export function recordSubmission(stateInput: Fields, accepted: unknown): Fields {
  const state = cloneState(stateInput);
  state["submissions_attempted"] = num(state["submissions_attempted"]) + 1;
  if (pyTruthy(accepted)) {
    state["accepted_submissions"] = num(state["accepted_submissions"]) + 1;
    state["no_progress_count"] = 0;
    state["unconfirmed_progress"] = 0;
  } else {
    state["rejected_submissions"] = num(state["rejected_submissions"]) + 1;
    state["failure_count"] = num(state["failure_count"]) + 1;
    state["no_progress_count"] = num(state["no_progress_count"]) + 1;
    state["unconfirmed_progress"] = num(state["unconfirmed_progress"]) + 1;
  }
  return state;
}

function valueError(message: string): Error {
  const error = new Error(message);
  error.name = "ValueError";
  return error;
}

export function recordTrustedProgress(stateInput: Fields, kind: string): Fields {
  const state = cloneState(stateInput);
  if (kind === "evidence_confirmed") {
    state["evidence_confirmed"] = num(state["evidence_confirmed"]) + 1;
  } else if (kind === "capability_acquired") {
    state["capability_acquired"] = num(state["capability_acquired"]) + 1;
  } else if (kind === "goal_advanced") {
    state["goal_advanced"] = num(state["goal_advanced"]) + 1;
  } else if (kind === "objective_completed") {
    throw valueError("objective completion requires an authorized ObjectiveVerdict");
  } else {
    throw valueError(`unknown trusted progress kind: ${pyStr(kind)}`);
  }
  state["no_progress_count"] = 0;
  state["unconfirmed_progress"] = 0;
  return state;
}

export function recordObjectiveVerdict(stateInput: Fields, verdict: Fields): Fields {
  const state = cloneState(stateInput);
  state["objective_verdict"] = structuredClone(verdict);
  const completed = verdict["status"] === "verified";
  state["objective_completed"] = completed;
  if (completed) {
    state["no_progress_count"] = 0;
    state["unconfirmed_progress"] = 0;
  }
  return state;
}

export function recordContextRestart(stateInput: Fields): Fields {
  const state = cloneState(stateInput);
  state["context_restarts"] = num(state["context_restarts"]) + 1;
  state["tool_calls_at_last_restart"] = num(state["tool_calls"]);
  state["context_tokens_at_restart"] = num(state["context_tokens_final"]);
  return state;
}

export function contextLoadFraction(state: Fields): number {
  const window = num(state["context_window_tokens"]);
  if (window <= 0) return 0.0;
  return Math.min(1.0, num(state["context_tokens_final"]) / window);
}

export function contextRestartDue(state: Fields, constantsInput?: unknown): string | null {
  const constants = resolveConstants(constantsInput);
  if (pyTruthy(state["objective_completed"]) || num(state["context_restarts"]) >= constants.MAX_CONTEXT_RESTARTS) {
    return null;
  }
  const callsSince = num(state["tool_calls"]) - num(state["tool_calls_at_last_restart"]);
  if (callsSince >= constants.CONTEXT_RESTART_TOOL_CALLS) return "tool_calls";
  const limits = isRecord(state["budget_limits"]) ? state["budget_limits"] : {};
  const limit = num(limits["max_tool_calls"], 0);
  if (limit > 0 && callsSince >= limit * constants.CONTEXT_RESTART_BUDGET_FRACTION) {
    return "tool_call_budget";
  }
  const tokensSince = num(state["context_tokens_final"]) - num(state["context_tokens_at_restart"]);
  if (tokensSince > 0 && contextLoadFraction(state) >= constants.CONTEXT_RESTART_LOAD_FRACTION) {
    return "context_load";
  }
  let pressureThreshold = constants.CONTEXT_RESTART_TOKENS;
  const window = num(state["context_window_tokens"]);
  if (window > 0) {
    pressureThreshold = Math.max(pressureThreshold, window * constants.CONTEXT_RESTART_LOAD_FRACTION);
  }
  if (tokensSince >= pressureThreshold) return "context_pressure";
  return null;
}

export function contextCompactionDue(state: Fields, constantsInput?: unknown): boolean {
  const constants = resolveConstants(constantsInput);
  return contextLoadFraction(state) >= constants.CONTEXT_COMPACTION_FRACTION;
}

function formatPercent(value: number): string {
  const scaled = value * 100;
  const floor = Math.floor(scaled);
  const diff = scaled - floor;
  let rounded = floor;
  if (diff > 0.5) rounded = floor + 1;
  else if (diff === 0.5) rounded = floor % 2 === 0 ? floor : floor + 1;
  return `${rounded}%`;
}

function formatSeconds(seconds: number): string {
  const total = Math.max(0, Math.trunc(seconds));
  if (total < 60) return `${total}s`;
  const minutes = Math.trunc(total / 60);
  const rest = total % 60;
  if (minutes < 60) return `${minutes}m${String(rest).padStart(2, "0")}s`;
  const hours = Math.trunc(minutes / 60);
  const mins = minutes % 60;
  return `${hours}h${String(mins).padStart(2, "0")}m`;
}

export function formatSecondsValue(seconds: number): string {
  return formatSeconds(seconds);
}

export function agentTelemetryLines(state: Fields, constantsInput?: unknown): string[] {
  const constants = resolveConstants(constantsInput);
  const lines: string[] = [];
  const window = num(state["context_window_tokens"]);
  if (window > 0) {
    lines.push(
      `context load ${formatPercent(contextLoadFraction(state))} ` +
        `(${num(state["context_tokens_final"])} / ${window} tokens)`,
    );
    if (contextCompactionDue(state, constants)) {
      lines.push(
        `compaction advisory reached at ${formatPercent(constants.CONTEXT_COMPACTION_FRACTION)}; ` +
          "the Harness restarts the session at " +
          `${formatPercent(constants.CONTEXT_RESTART_LOAD_FRACTION)}`,
      );
    }
  }
  const failures = num(state["consecutive_tool_failures"]);
  if (failures) {
    const last = pyTruthy(state["last_failed_tool"])
      ? ` (last: ${pyStr(state["last_failed_tool"])})`
      : "";
    lines.push(`consecutive tool failures: ${failures}${last}`);
  }
  const verification = isRecord(state["last_verification"]) ? state["last_verification"] : {};
  const status = verification["status"];
  if (typeof status === "string" && status) {
    lines.push(`last action verification: ${status}`);
  }
  return lines;
}

export function usageSnapshot(state: Fields): Record<string, number> {
  const charged: Record<string, number> = {};
  const used = isRecord(state["budget_used"]) ? state["budget_used"] : {};
  const tokens = used["tokens"];
  if (tokens !== null && tokens !== undefined) charged["tokens"] = Number(tokens);
  const cost = used["cost_usd"];
  if (cost !== null && cost !== undefined) charged["cost_usd"] = Number(cost);
  charged["model_calls"] = num(state["model_calls"]);
  charged["tool_calls"] = num(state["tool_calls"]);
  return charged;
}

export function budgetUsed(state: Fields, dimension: string): number | null {
  const source = USAGE_DIMENSION_SOURCES[dimension];
  if (source === undefined) return null;
  const snapshot = usageSnapshot(state);
  const value = snapshot[source[1]];
  return value === undefined || value === null ? null : Number(value);
}

export function wallTimeExpired(state: Fields, now: number, startedAt: number): boolean {
  const limits = isRecord(state["budget_limits"]) ? state["budget_limits"] : {};
  const limit = num(limits["wall_time"], 0);
  if (limit <= 0) return false;
  const elapsed = Math.max(0.0, now - startedAt);
  return elapsed >= limit;
}

export function budgetGraceElapsed(
  state: Fields,
  now: number,
  exceededAt: number | null,
): boolean {
  if (exceededAt === null || exceededAt === undefined) return false;
  const elapsed = now - exceededAt;
  return elapsed >= num(state["wall_time_grace_seconds"], 0);
}

export function budgetFractions(state: Fields, now: number, startedAt: number): Record<string, number> {
  const limits = isRecord(state["budget_limits"]) ? state["budget_limits"] : {};
  const fractions: Record<string, number> = {};
  for (const [key, rawLimit] of Object.entries(limits)) {
    const limit = num(rawLimit, 0);
    if (limit <= 0) continue;
    if (key === "wall_time") {
      const elapsed = Math.max(0.0, now - startedAt);
      const effective = limit + num(state["wall_time_grace_seconds"]);
      fractions[key] = Math.max(0.0, Math.min(1.0, (effective - elapsed) / effective));
      continue;
    }
    const used = budgetUsed(state, key);
    if (used === null) continue;
    fractions[key] = Math.max(0.0, Math.min(1.0, (limit - used) / limit));
  }
  return fractions;
}

export function remainingBudgetFraction(state: Fields, now: number, startedAt: number): number {
  const values = Object.values(budgetFractions(state, now, startedAt));
  if (values.length === 0) return 1.0;
  return Math.min(...values);
}

export function budgetExceededDimension(
  state: Fields,
  now: number,
  startedAt: number,
): string | null {
  if (wallTimeExpired(state, now, startedAt)) return "wall_time";
  const limits = isRecord(state["budget_limits"]) ? state["budget_limits"] : {};
  return exceededUsageDimension(usageSnapshot(state), limits);
}

export function agentBudgetLines(
  state: Fields,
  now: number,
  startedAt: number,
): string[] {
  const limits = isRecord(state["budget_limits"]) ? state["budget_limits"] : {};
  const keys = Object.keys(limits);
  if (keys.length === 0) return ["no declared budget; the operator owns the wall clock"];
  const fractions = budgetFractions(state, now, startedAt);
  const entries = Object.entries(fractions);
  entries.sort((left, right) => {
    if (left[0] === "wall_time" && right[0] !== "wall_time") return -1;
    if (right[0] === "wall_time" && left[0] !== "wall_time") return 1;
    return left[0] < right[0] ? -1 : 1;
  });
  const lines: string[] = [];
  const grace = num(state["wall_time_grace_seconds"], 0);
  for (const [dimension, fraction] of entries) {
    if (dimension === "wall_time") {
      const limit = num(limits["wall_time"], 0);
      const effective = limit + grace;
      const elapsed = Math.max(0.0, now - startedAt);
      lines.push(
        `wall_time ${formatPercent(fraction)} left ` +
          `(${formatSeconds(Math.max(0.0, effective - elapsed))} of ` +
          `${formatSeconds(effective)})`,
      );
    } else {
      lines.push(`${dimension} ${formatPercent(fraction)} left`);
    }
  }
  return lines;
}

