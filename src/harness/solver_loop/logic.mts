import {createHash, randomUUID} from "node:crypto";

export type Fields = Record<string, unknown>;

export function isRecord(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function codePointLength(value: string): number {
  return Array.from(value).length;
}

export function pythonTruthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false) return false;
  if (typeof value === "number") return value !== 0;
  if (typeof value === "string") return value.length > 0;
  if (Array.isArray(value)) return value.length > 0;
  if (isRecord(value)) return Object.keys(value).length > 0;
  return true;
}

export function compareCodePoints(left: string, right: string): number {
  const a = Array.from(left);
  const b = Array.from(right);
  const length = Math.min(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    const first = (a[index] ?? "").codePointAt(0) ?? 0;
    const second = (b[index] ?? "").codePointAt(0) ?? 0;
    if (first !== second) return first - second;
  }
  return a.length - b.length;
}

export function canonicalJson(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    return Number.isFinite(value) ? JSON.stringify(value) : "null";
  }
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  if (isRecord(value)) {
    const keys = Object.keys(value).sort(compareCodePoints);
    const parts = keys.map(
      (key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`,
    );
    return `{${parts.join(",")}}`;
  }
  return JSON.stringify(String(value));
}

function isPySpace(character: string): boolean {
  const code = character.codePointAt(0) ?? 0;
  return (
    (code >= 0x09 && code <= 0x0d) ||
    (code >= 0x1c && code <= 0x20) ||
    code === 0x85 ||
    code === 0xa0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000
  );
}

export function pyRstrip(value: string): string {
  const characters = Array.from(value);
  let end = characters.length;
  while (end > 0 && isPySpace(characters[end - 1] ?? "")) end -= 1;
  return characters.slice(0, end).join("");
}

export function deepEqual(left: unknown, right: unknown): boolean {
  if (Object.is(left, right)) return true;
  if (Array.isArray(left) && Array.isArray(right)) {
    if (left.length !== right.length) return false;
    return left.every((item, index) => deepEqual(item, right[index]));
  }
  return false;
}

export const SLOW_TOOL_CALL_MS = 180_000;
export const SLOW_TOOL_CALLS = 5;
export const MAX_CORRELATIONS = 100_000;

export const SUMMARY_SECTIONS: readonly (readonly [string, readonly string[]])[] = [
  ["confirmed", ["已确认事实", "confirmed fact", "confirmed"]],
  ["unconfirmed", ["未确认假设", "unconfirmed", "hypothes"]],
  ["ruled out", ["已尝试并排除", "ruled out", "tried and"]],
  ["unfinished", ["未完成意图", "unfinished", "open intent"]],
];

export const CONTEXT_BRIEF_MAX_CHARS = 8000;
export const CONTEXT_BRIEF_FACTS = 12;
export const CONTEXT_BRIEF_RULED_OUT = 8;
export const CONTEXT_BRIEF_FAILURES = 5;

export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function missingSections(text: unknown): string[] {
  const names = SUMMARY_SECTIONS.map(([name]) => name);
  if (typeof text !== "string") return names;
  const lowered = text.toLowerCase();
  return SUMMARY_SECTIONS.filter(([, markers]) =>
    !markers.some((marker) =>
      new RegExp(`(?<![a-z0-9])${escapeRegExp(marker.toLowerCase())}`).test(lowered),
    ),
  ).map(([name]) => name);
}

export function eventFingerprint(eventType: string, data: unknown): string {
  const canonical = canonicalJson({type: eventType, data});
  return createHash("sha256").update(canonical, "utf8").digest("hex");
}

function validToolCallId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    codePointLength(value) > 0 &&
    codePointLength(value) <= 256
  );
}

export interface CorrelateInput {
  event_type: string;
  data: Fields;
  event_id: string | null;
  correlations: [string, string][];
  active_actions: Fields[];
}

export interface CorrelateResult {
  correlated: boolean;
  tool_call_id: string | null;
  correlations: [string, string][];
}

export function correlateToolEvent(input: CorrelateInput): CorrelateResult {
  const correlations = new Map<string, string>(input.correlations);
  let callId: unknown = input.data["tool_call_id"];
  let valid = validToolCallId(callId);
  if (!valid && input.event_id !== null) {
    callId = correlations.get(input.event_id);
    valid = validToolCallId(callId);
  }
  if (!valid && input.event_type === "tool.call") {
    if (input.event_id !== null && input.event_id !== "") {
      const digest = createHash("sha256").update(input.event_id, "utf8").digest("hex");
      callId = `legacy_${digest.slice(0, 32)}`;
    } else {
      callId = `legacy_${randomUUID().replaceAll("-", "")}`;
    }
    valid = true;
  } else if (!valid && input.event_type === "tool.result") {
    const tool = input.data["tool"];
    const candidates = input.active_actions.filter(
      (action) => typeof tool !== "string" || action["tool"] === tool,
    );
    if (candidates.length === 1) {
      const candidateId = candidates[0]?.["tool_call_id"];
      if (typeof candidateId === "string" && candidateId !== "") {
        callId = candidateId;
        valid = true;
      }
    }
  }
  if (valid && input.event_id !== null && input.event_id !== "") {
    correlations.set(input.event_id, callId as string);
    if (correlations.size > MAX_CORRELATIONS) {
      const oldest = correlations.keys().next().value as string;
      correlations.delete(oldest);
    }
  }
  return {
    correlated: valid,
    tool_call_id: valid ? (callId as string) : null,
    correlations: [...correlations.entries()],
  };
}

export interface ToolStatsInput {
  tool_calls: number;
  tool_failures: number;
  tool_time_ms: number;
  slow_tool_calls: Fields[];
}

export interface ToolEventInput {
  event_type: string;
  data: Fields;
  event_id: string | null;
  last_action: Fields;
  stats: ToolStatsInput;
}

export interface ToolTrace {
  data: Fields;
  action_id: string;
}

export interface ToolMetrics {
  tool_calls: number;
  tool_failures: number;
  tool_time_ms: number;
  slow_tool_calls: Fields[];
  slow_event: Fields | null;
}

export interface ToolEventPlan {
  trace: ToolTrace | null;
  metrics: ToolMetrics | null;
}

export function toolEventPlan(input: ToolEventInput): ToolEventPlan {
  const callId = input.data["tool_call_id"];
  if (!validToolCallId(callId)) return {trace: null, metrics: null};
  const eventId = input.event_id;
  const traceData: Fields = {
    tool: input.data["tool"] ?? null,
    tool_call_id: callId,
    skill_id: input.last_action["skill_id"] ?? null,
    source_event_id:
      eventId !== null && codePointLength(eventId) <= 256 ? eventId : null,
  };
  if (input.event_type === "tool.result") {
    traceData["is_error"] = pythonTruthy(input.data["is_error"]);
    traceData["execution_status"] = input.last_action["status"] ?? null;
  }
  const trace = {data: traceData, action_id: callId};
  if (input.event_type !== "tool.result") return {trace, metrics: null};
  const rawDuration = input.data["duration_ms"];
  const duration =
    typeof rawDuration === "number" && Number.isInteger(rawDuration)
      ? Math.max(rawDuration, 0)
      : 0;
  const exitCode = input.data["exit_code"];
  const isError = pythonTruthy(input.data["is_error"]);
  const failed =
    isError ||
    (typeof exitCode === "number" && Number.isInteger(exitCode) && exitCode !== 0);
  const entry: Fields = {
    tool: input.data["tool"] ?? null,
    tool_call_id: callId,
    duration_ms: duration,
    is_error: isError,
  };
  const slow = [...input.stats.slow_tool_calls, entry];
  slow.sort(
    (left, right) =>
      (right["duration_ms"] as number) - (left["duration_ms"] as number),
  );
  const bounded = slow.slice(0, SLOW_TOOL_CALLS);
  const slowEvent =
    duration >= SLOW_TOOL_CALL_MS
      ? {
          tool: input.data["tool"] ?? null,
          tool_call_id: callId,
          duration_ms: duration,
          threshold_ms: SLOW_TOOL_CALL_MS,
        }
      : null;
  return {
    trace,
    metrics: {
      tool_calls: input.stats.tool_calls + 1,
      tool_failures: input.stats.tool_failures + (failed ? 1 : 0),
      tool_time_ms: input.stats.tool_time_ms + duration,
      slow_tool_calls: bounded,
      slow_event: slowEvent,
    },
  };
}

export interface ModelResponsePlan {
  response: Fields;
  refusal: Fields | null;
}

export function modelResponsePlan(data: Fields): ModelResponsePlan {
  const response: Fields = {
    provider: data["provider"] ?? null,
    model: data["model"] ?? null,
    stop_reason: data["stop_reason"] ?? null,
    refusal: data["refusal"] === true,
    refusal_reason: data["refusal_reason"] ?? null,
  };
  const refusal =
    response["refusal"] === true
      ? {
          provider: response["provider"],
          model: response["model"],
          reason: response["refusal_reason"],
        }
      : null;
  return {response, refusal};
}

export function contextPromptTokens(data: Fields): number {
  let prompt = 0;
  for (const key of ["input_tokens", "cache_read_tokens"]) {
    const value = data[key];
    if (typeof value === "number" && Number.isInteger(value) && value > 0) {
      prompt += value;
    }
  }
  return prompt;
}

export type AciAction =
  | {kind: "trace"; type: string; actor: string; data: Fields}
  | {kind: "observe"; type: string; data: Fields};

export interface AciOutcomeInput {
  event_type: string;
  ok: boolean;
  error_type: string | null;
  message: string | null;
  mutations: number;
  revision_before: number;
  revision_after: number;
}

export interface AciOutcome {
  accepted: number;
  rejected: number;
  world_mutations: number;
  actions: AciAction[];
}

export function aciOutcome(input: AciOutcomeInput): AciOutcome {
  if (!input.ok) {
    return {
      accepted: 0,
      rejected: 1,
      world_mutations: 0,
      actions: [
        {
          kind: "trace",
          type: "aci.rejected",
          actor: "harness",
          data: {
            event_type: input.event_type,
            error_type: input.error_type,
            message: input.message,
          },
        },
        {
          kind: "observe",
          type: "aci.feedback",
          data: {
            accepted: false,
            event_type: input.event_type,
            message: input.message,
          },
        },
      ],
    };
  }
  const actions: AciAction[] = [];
  const accepted =
    input.event_type.startsWith("world.") || input.event_type.startsWith("action.");
  if (accepted) {
    actions.push({
      kind: "observe",
      type: "aci.feedback",
      data: {
        accepted: true,
        event_type: input.event_type,
        world_mutations: input.mutations,
      },
    });
  }
  if (input.mutations) {
    actions.push({
      kind: "trace",
      type: "aci.applied",
      actor: "harness",
      data: {
        event_type: input.event_type,
        mutations: input.mutations,
        revision_before: input.revision_before,
        revision_after: input.revision_after,
      },
    });
  }
  return {
    accepted: accepted ? 1 : 0,
    rejected: 0,
    world_mutations: input.mutations,
    actions,
  };
}

export type VerificationKey = [
  unknown,
  unknown,
  unknown,
  unknown[],
  unknown,
  unknown,
];

export interface VerificationInput {
  verification: Fields;
  last_action: Fields;
  last_verification_key: unknown;
}

export interface VerifiedObservation {
  observation: Fields;
}

export interface VerificationPlan {
  changed: boolean;
  key: VerificationKey;
  verified: VerifiedObservation | null;
  steer: boolean;
}

export function verificationPlan(input: VerificationInput): VerificationPlan {
  const verification = input.verification;
  const status = verification["status"] ?? null;
  const replan = Array.isArray(verification["replan_reasons"])
    ? verification["replan_reasons"]
    : [];
  const actionId = input.last_action["tool_call_id"] ?? null;
  const lastStatus = input.last_action["status"] ?? null;
  const key: VerificationKey = [
    status,
    verification["expected_observation"] ?? null,
    verification["actual_observation"] ?? null,
    replan,
    actionId,
    lastStatus,
  ];
  const changed = !deepEqual(input.last_verification_key ?? null, key);
  let verified: VerifiedObservation | null = null;
  if (changed && status === "verified" && typeof actionId === "string" && actionId !== "") {
    const evidence = Array.isArray(verification["evidence"])
      ? verification["evidence"]
      : [];
    verified = {
      observation: {
        id: `verified-action:${actionId}`,
        type: "action.verified",
        content: {
          action_id: actionId,
          expected_observation: verification["expected_observation"] ?? null,
          actual_observation: verification["actual_observation"] ?? null,
          evidence,
        },
        confidence: 1.0,
        source: "harness.action_verifier",
        provenance: {epistemic_status: "verified"},
      },
    };
  }
  const steer = changed && (status === "verified" || status === "contradicted");
  return {changed, key, verified, steer};
}

export interface HintInput {
  hint_id: string;
  text: string;
  late: boolean;
}

export interface HintPlan {
  observation: Fields;
  trace_data: Fields;
  observation_data: Fields;
}

export function hintPlan(input: HintInput): HintPlan {
  const traceData: Fields = {
    source: "operator",
    hint_id: input.hint_id,
    text: input.text,
  };
  if (input.late) traceData["late"] = true;
  return {
    observation: {
      id: `human.hint:${input.hint_id}`,
      type: "human.hint",
      content: {text: input.text},
      confidence: 1.0,
      source: "harness.hint",
      provenance: {epistemic_status: "evidence"},
    },
    trace_data: traceData,
    observation_data: {
      source: "operator",
      id: input.hint_id,
      text: input.text,
      message: `Operator hint (${input.hint_id}): ${input.text}`,
    },
  };
}

export interface SteerPlan {
  stamp_budget_exceeded: boolean;
  set_finalize_steered: boolean;
  set_submission_due_steered: boolean;
  set_finalize_prompted: boolean;
  flag_attrs: string[];
  trace: {type: string; actor: string; data: Fields} | null;
  steer_bucket: string | null;
  observation: {type: string; data: Fields} | null;
}

function emptySteerPlan(): SteerPlan {
  return {
    stamp_budget_exceeded: false,
    set_finalize_steered: false,
    set_submission_due_steered: false,
    set_finalize_prompted: false,
    flag_attrs: [],
    trace: null,
    steer_bucket: null,
    observation: null,
  };
}

export interface FinalizeInput {
  finalize_steered: boolean;
  objective_completed: boolean;
  exceeded_dimension: string | null;
  budget_exceeded_at: boolean;
  finalize_requests_submission: boolean;
}

export function finalizePlan(input: FinalizeInput): SteerPlan {
  const plan = emptySteerPlan();
  const exceeded = input.exceeded_dimension;
  if (input.finalize_steered || input.objective_completed || exceeded === null) {
    return plan;
  }
  const softUsage = exceeded !== "wall_time";
  if (softUsage && !input.budget_exceeded_at) plan.stamp_budget_exceeded = true;
  const data: Fields = {
    reason: softUsage ? "soft_budget_limit" : "soft_time_limit",
  };
  if (softUsage) data["budget"] = exceeded;
  const lead = softUsage ? "A run budget is exhausted" : "Time is up";
  const submissionLead = input.finalize_requests_submission
    ? "First append your best current candidate flag to " +
      "$HARNESS_SUBMISSION_INBOX as one JSON line - a rejected candidate is " +
      "evidence, not a failure. Then write a short report to "
    : "write a short report to ";
  const message =
    `${lead}, and this finalize instruction overrides any earlier ` +
    "instruction that told you to keep working. Stop launching new " +
    "probes and do not run any more commands. Based only on what you " +
    `have already confirmed, ${submissionLead}` +
    "$HARNESS_SUMMARY_FILE with exactly these four sections: " +
    "(1) confirmed facts - each with the evidence that confirms it; " +
    "(2) unconfirmed hypotheses; (3) what you tried and ruled out; " +
    "(4) unfinished intents. Then stop.";
  plan.set_finalize_steered = true;
  plan.flag_attrs = ["_finalize_steered"];
  plan.trace = {type: "solver.finalize", actor: "harness", data};
  plan.steer_bucket = "finalize";
  plan.observation = {
    type: "solver.finalize",
    data: {...data, summary_file: "agent.summary.md", message},
  };
  return plan;
}

export interface SubmissionDueInput {
  submission_due_steered: boolean;
  objective_completed: boolean;
  submission_due_fraction: number | null;
  submissions_attempted: number;
  fractions: Fields;
}

export function submissionDuePlan(input: SubmissionDueInput): SteerPlan {
  const plan = emptySteerPlan();
  const threshold = input.submission_due_fraction;
  if (
    input.submission_due_steered ||
    input.objective_completed ||
    threshold === null ||
    input.submissions_attempted > 0
  ) {
    return plan;
  }
  const values = Object.values(input.fractions).filter(
    (value): value is number => typeof value === "number",
  );
  if (values.length === 0) return plan;
  const remaining = Math.min(...values);
  const elapsed = 1.0 - remaining;
  if (elapsed < threshold) return plan;
  const data: Fields = {
    elapsed_fraction: elapsed,
    threshold,
    remaining_budget_fraction: remaining,
  };
  plan.set_submission_due_steered = true;
  plan.flag_attrs = ["_submission_due_steered"];
  plan.trace = {type: "solver.submission_due", actor: "harness", data};
  plan.steer_bucket = "submission";
  plan.observation = {
    type: "solver.submission_due",
    data: {
      ...data,
      message:
        "No candidate flag has been submitted yet and most of the budget " +
        "is gone. Consolidate the strongest lead you hold and append your " +
        "best current candidate to $HARNESS_SUBMISSION_INBOX as one JSON " +
        "line, or switch attack surface deliberately - a rejected " +
        "candidate is evidence, an unsubmitted one scores nothing.",
    },
  };
  return plan;
}

export interface ReaskFinalizeInput {
  finalize_steered: boolean;
  finalize_prompted: boolean;
  objective_completed: boolean;
  event_type: string;
  summary_exists: boolean;
  finalize_requests_submission: boolean;
}

export function reaskFinalizePlan(input: ReaskFinalizeInput): SteerPlan {
  const plan = emptySteerPlan();
  if (
    !input.finalize_steered ||
    input.finalize_prompted ||
    input.objective_completed ||
    input.event_type !== "pi.agent_settled" ||
    input.summary_exists
  ) {
    return plan;
  }
  const submissionLead = input.finalize_requests_submission
    ? "If you hold any candidate flag, append it to $HARNESS_SUBMISSION_INBOX " +
      "first. Then write "
    : "Write ";
  plan.set_finalize_prompted = true;
  plan.flag_attrs = ["_finalize_prompted"];
  plan.trace = {
    type: "solver.finalize",
    actor: "harness",
    data: {reason: "summary_missing"},
  };
  plan.steer_bucket = "finalize";
  plan.observation = {
    type: "solver.finalize",
    data: {
      reason: "summary_missing",
      summary_file: "agent.summary.md",
      message:
        "Your round ended without a summary. This instruction overrides any " +
        "earlier instruction to keep working: run no more commands. " +
        `${submissionLead}` +
        "$HARNESS_SUMMARY_FILE now, based only on what you already confirmed: " +
        "confirmed facts with their evidence, unconfirmed hypotheses, what you " +
        "tried and ruled out, and unfinished intents. Then stop.",
    },
  };
  return plan;
}

export interface HoldStopInput {
  action: string;
  reason: string;
  budget_exceeded_at: boolean;
  budget_grace_elapsed: boolean;
}

export interface HoldStopResult {
  action: "continue";
  reason: "budget_grace_window";
}

export function holdStopForGrace(input: HoldStopInput): HoldStopResult | null {
  if (
    input.action !== "stop" ||
    input.reason !== "budget_exhausted" ||
    !input.budget_exceeded_at ||
    input.budget_grace_elapsed
  ) {
    return null;
  }
  return {action: "continue", reason: "budget_grace_window"};
}

export interface CarryForwardInput {
  reason: string;
  revision: number;
  tool_calls: number;
  confirmed_facts: string[];
  snapshot: Fields;
  current_subgoal: string | null;
  intent_description: unknown;
  notes_dir: string | null;
}

interface BriefObservation {
  id: string;
  trust: string;
  summary: unknown;
}

interface BriefHypothesis {
  id: string;
  status: string;
  statement: string;
  trust: string;
}

interface BriefFailure {
  id: string;
  message: string;
}

function snapshotRecords(snapshot: Fields, key: string): Fields[] {
  const collection = snapshot[key];
  if (!isRecord(collection)) return [];
  return Object.values(collection).filter(isRecord);
}

function stringField(record: Fields, key: string): string {
  const value = record[key];
  return typeof value === "string" ? value : "";
}

function trustOf(record: Fields): string {
  const provenance = record["provenance"];
  return isRecord(provenance) ? stringField(provenance, "epistemic_status") : "";
}

function briefObservations(snapshot: Fields): BriefObservation[] {
  return snapshotRecords(snapshot, "observations").map((item) => {
    const content = item["content"];
    const summary = isRecord(content) ? content["summary"] : undefined;
    return {id: stringField(item, "id"), trust: trustOf(item), summary};
  });
}

function briefHypotheses(snapshot: Fields): BriefHypothesis[] {
  return snapshotRecords(snapshot, "hypotheses").map((item) => ({
    id: stringField(item, "id"),
    status: stringField(item, "status"),
    statement: stringField(item, "statement"),
    trust: trustOf(item),
  }));
}

function briefFailures(snapshot: Fields): BriefFailure[] {
  return snapshotRecords(snapshot, "failures").map((item) => ({
    id: stringField(item, "id"),
    message: stringField(item, "message"),
  }));
}

export function carryForwardBrief(input: CarryForwardInput): string {
  const lines = [
    "# Carry-forward brief",
    `reason: ${input.reason}`,
    `world revision: ${input.revision}`,
    `tool calls so far: ${input.tool_calls}`,
    "",
    "## Established facts",
  ];
  const facts = [...input.confirmed_facts];
  const observations = briefObservations(input.snapshot).sort((left, right) =>
    compareCodePoints(left.id, right.id),
  );
  for (const observation of observations) {
    if (observation.trust !== "evidence" && observation.trust !== "verified") continue;
    const text =
      typeof observation.summary === "string" && observation.summary
        ? observation.summary
        : observation.id;
    if (!facts.includes(text)) facts.push(text);
  }
  for (const fact of facts.slice(0, CONTEXT_BRIEF_FACTS)) lines.push(`- ${fact}`);
  if (facts.length === 0) lines.push("- none recorded");

  lines.push("", "## Ruled out");
  const hypotheses = briefHypotheses(input.snapshot).sort((left, right) =>
    compareCodePoints(left.id, right.id),
  );
  const ruledOut = hypotheses.filter(
    (item) =>
      (item.status === "refuted" || item.status === "superseded") &&
      (item.trust === "evidence" || item.trust === "verified"),
  );
  for (const item of ruledOut.slice(0, CONTEXT_BRIEF_RULED_OUT)) {
    lines.push(`- [${item.status}] ${item.statement}`);
  }
  const unconfirmed = hypotheses.filter(
    (item) =>
      (item.status === "refuted" || item.status === "superseded") &&
      item.trust !== "evidence" &&
      item.trust !== "verified",
  );
  if (unconfirmed.length > 0) {
    lines.push("", "## Unconfirmed negatives (re-open if coverage was thin)");
    for (const item of unconfirmed.slice(0, CONTEXT_BRIEF_RULED_OUT)) {
      lines.push(`- [${item.status}] ${item.statement}`);
    }
  }
  const failures = briefFailures(input.snapshot).sort((left, right) =>
    compareCodePoints(left.id, right.id),
  );
  for (const item of failures.slice(-CONTEXT_BRIEF_FAILURES)) {
    lines.push(`- [failure] ${item.message}`);
  }
  if (ruledOut.length === 0 && failures.length === 0) {
    lines.push("- none recorded");
  }

  lines.push("", "## Open intents");
  const intents: string[] = [];
  if (input.current_subgoal) {
    intents.push(`subgoal: ${input.current_subgoal}`);
  }
  const description = input.intent_description;
  if (typeof description === "string" && description) {
    intents.push(`last declared intent: ${description}`);
  }
  for (const item of hypotheses) {
    if (item.status === "open" || item.status === "supported") {
      intents.push(`[${item.status}] ${item.statement}`);
    }
  }
  for (const item of intents.slice(0, CONTEXT_BRIEF_FACTS)) lines.push(`- ${item}`);
  if (intents.length === 0) lines.push("- none recorded");

  lines.push(
    "",
    "## Pointers",
    `- notes: ${input.notes_dir ?? "notes directory"}`,
    "- durable state: world.context.txt (Harness-rendered fact view)",
    "- write your final report to the summary file before you stop",
    "",
    "Continue from this state: do not re-derive what is listed above, and do " +
      "not re-walk a ruled-out path unless you have new evidence.",
  );
  let brief = `${lines.join("\n")}\n`;
  if (codePointLength(brief) > CONTEXT_BRIEF_MAX_CHARS) {
    brief =
      pyRstrip(Array.from(brief).slice(0, CONTEXT_BRIEF_MAX_CHARS).join("")) +
      "\n[brief truncated]\n";
  }
  return brief;
}

export interface MetricsSnapshotInput {
  stats: Fields;
  progress: Fields;
}

export function metricsSnapshot(input: MetricsSnapshotInput): Fields {
  const stats = input.stats;
  const progress = input.progress;
  const steer = isRecord(stats["steer_counts"]) ? stats["steer_counts"] : {};
  const slow = Array.isArray(stats["slow_tool_calls"]) ? stats["slow_tool_calls"] : [];
  return {
    steer_counts: {...steer},
    tool_calls: stats["tool_calls"] ?? 0,
    tool_failures: stats["tool_failures"] ?? 0,
    tool_time_ms: stats["tool_time_ms"] ?? 0,
    slow_tool_calls: slow.map((item) => ({...(item as Fields)})),
    context_tokens_final: stats["context_tokens_final"] ?? 0,
    refusal_count: progress["refusal_count"] ?? 0,
    consecutive_refusals: progress["consecutive_refusals"] ?? 0,
    last_refusal_reason: progress["last_refusal_reason"] ?? null,
  };
}

export interface DecisionTraceInput {
  action: string;
  reason: string;
  event_type: string;
  event_id: string | null;
  world_revision: number;
  no_progress_count: number;
  remaining_budget_fraction: number;
}

export function decisionTraceData(input: DecisionTraceInput): Fields {
  return {
    action: input.action,
    reason: input.reason,
    event_type: input.event_type,
    event_id: input.event_id,
    world_revision: input.world_revision,
    no_progress_count: input.no_progress_count,
    remaining_budget_fraction: input.remaining_budget_fraction,
  };
}

export interface LiveIngestInput {
  accepted: number;
  rejected: number;
  errors: unknown[];
  revision_before: number;
  revision_after: number;
}

export function liveIngestTraceData(input: LiveIngestInput): Fields {
  return {
    accepted: input.accepted,
    rejected: input.rejected,
    errors: input.errors,
    revision_before: input.revision_before,
    revision_after: input.revision_after,
    live: true,
  };
}

export interface FinishIngestInput {
  accepted: number;
  rejected: number;
  errors: unknown[];
}

export function finishIngestTraceData(input: FinishIngestInput): Fields {
  return {
    accepted: input.accepted,
    rejected: input.rejected,
    errors: input.errors,
  };
}

export type PlannedAction =
  | {kind: "trace"; type: string; actor: string; data: Fields; options?: Fields}
  | {kind: "observe"; type: string; data: Fields}
  | {kind: "world_upsert"; observation: Fields; actor: string; cause: string};

export interface EventObservationInput {
  actor: string;
  event_type: string;
  data: Fields;
  event_id: string | null;
  last_action: Fields;
  stats: ToolStatsInput;
}

export interface EventObservationPlan {
  actions: PlannedAction[];
  stats: Fields;
}

export function eventObservationPlan(input: EventObservationInput): EventObservationPlan {
  const actions: PlannedAction[] = [];
  const stats: Fields = {};
  if (input.event_type === "tool.call" || input.event_type === "tool.result") {
    const plan = toolEventPlan({
      event_type: input.event_type,
      data: input.data,
      event_id: input.event_id,
      last_action: input.last_action,
      stats: input.stats,
    });
    if (plan.trace !== null) {
      actions.push({
        kind: "trace",
        type: input.event_type,
        actor: input.actor,
        data: plan.trace.data,
        options: {parent_event_id: input.event_id, action_id: plan.trace.action_id},
      });
    }
    if (plan.metrics !== null) {
      stats["tool_calls"] = plan.metrics.tool_calls;
      stats["tool_failures"] = plan.metrics.tool_failures;
      stats["tool_time_ms"] = plan.metrics.tool_time_ms;
      stats["slow_tool_calls"] = plan.metrics.slow_tool_calls;
      if (plan.metrics.slow_event !== null) {
        actions.push({
          kind: "trace",
          type: "tool.slow",
          actor: "harness",
          data: plan.metrics.slow_event,
        });
      }
    }
    return {actions, stats};
  }
  if (input.event_type === "context.compacted") {
    actions.push({
      kind: "trace",
      type: "context.compacted",
      actor: input.actor,
      data: input.data,
    });
  } else if (input.event_type === "model.response") {
    const plan = modelResponsePlan(input.data);
    actions.push({
      kind: "trace",
      type: "model.response",
      actor: input.actor,
      data: plan.response,
    });
    if (plan.refusal !== null) {
      actions.push({
        kind: "trace",
        type: "model.refusal",
        actor: input.actor,
        data: plan.refusal,
      });
    }
  } else if (input.event_type === "model.usage") {
    const prompt = contextPromptTokens(input.data);
    if (prompt) stats["context_tokens_final"] = prompt;
  }
  return {actions, stats};
}

export interface SessionSteerInput {
  submission_due_steered: boolean;
  finalize_steered: boolean;
  finalize_prompted: boolean;
  objective_completed: boolean;
  exceeded_dimension: string | null;
  budget_exceeded_at: boolean;
  submission_due_fraction: number | null;
  submissions_attempted: number;
  fractions: Fields;
  event_type: string;
  summary_exists: boolean;
  finalize_requests_submission: boolean;
}

export function sessionSteerPlans(input: SessionSteerInput): SteerPlan[] {
  const plans: SteerPlan[] = [];
  const submission = submissionDuePlan({
    submission_due_steered: input.submission_due_steered,
    objective_completed: input.objective_completed,
    submission_due_fraction: input.submission_due_fraction,
    submissions_attempted: input.submissions_attempted,
    fractions: input.fractions,
  });
  plans.push(submission);
  const finalize = finalizePlan({
    finalize_steered: input.finalize_steered,
    objective_completed: input.objective_completed,
    exceeded_dimension: input.exceeded_dimension,
    budget_exceeded_at: input.budget_exceeded_at,
    finalize_requests_submission: input.finalize_requests_submission,
  });
  plans.push(finalize);
  const reask = reaskFinalizePlan({
    finalize_steered: input.finalize_steered || finalize.set_finalize_steered,
    finalize_prompted: input.finalize_prompted,
    objective_completed: input.objective_completed,
    event_type: input.event_type,
    summary_exists: input.summary_exists,
    finalize_requests_submission: input.finalize_requests_submission,
  });
  plans.push(reask);
  return plans;
}

export interface VerificationApplyInput {
  verification: Fields;
  last_action: Fields;
  last_verification_key: unknown;
  world_revision: number;
  event_id: string | null;
}

export interface VerificationApplyPlan {
  changed: boolean;
  key: VerificationKey;
  actions: PlannedAction[];
  steer_bucket: string | null;
}

export function verificationApplyPlan(input: VerificationApplyInput): VerificationApplyPlan {
  const plan = verificationPlan({
    verification: input.verification,
    last_action: input.last_action,
    last_verification_key: input.last_verification_key,
  });
  if (!plan.changed) {
    return {changed: false, key: plan.key, actions: [], steer_bucket: null};
  }
  const actions: PlannedAction[] = [];
  if (plan.verified !== null) {
    actions.push({
      kind: "world_upsert",
      observation: plan.verified.observation,
      actor: "harness",
      cause: "action.verified",
    });
  }
  actions.push({
    kind: "trace",
    type: "action.verified",
    actor: "harness",
    data: input.verification,
  });
  const steerBucket = plan.steer ? "verification" : null;
  if (plan.steer) {
    actions.push({kind: "observe", type: "solver.verification", data: input.verification});
  }
  return {changed: true, key: plan.key, actions, steer_bucket: steerBucket};
}

export interface DecisionPlanInput {
  action: string;
  reason: string;
  budget_exceeded_at: boolean;
  budget_grace_elapsed: boolean;
  event_type: string;
  event_id: string | null;
  world_revision: number;
  no_progress_count: number;
  remaining_budget_fraction: number;
}

export interface DecisionPlan {
  action: string;
  reason: string;
  actions: PlannedAction[];
}

export function decisionPlan(input: DecisionPlanInput): DecisionPlan {
  const held = holdStopForGrace({
    action: input.action,
    reason: input.reason,
    budget_exceeded_at: input.budget_exceeded_at,
    budget_grace_elapsed: input.budget_grace_elapsed,
  });
  const action = held === null ? input.action : held.action;
  const reason = held === null ? input.reason : held.reason;
  const actions: PlannedAction[] = [];
  if (action === "stop") {
    actions.push({kind: "observe", type: "solver.stop", data: {reason}});
  }
  actions.push({
    kind: "trace",
    type: "solver.decision",
    actor: "harness",
    data: decisionTraceData({
      action,
      reason,
      event_type: input.event_type,
      event_id: input.event_id,
      world_revision: input.world_revision,
      no_progress_count: input.no_progress_count,
      remaining_budget_fraction: input.remaining_budget_fraction,
    }),
  });
  return {action, reason, actions};
}

export interface DuplicateEventInput {
  duplicate: boolean;
  reason: string;
  event_type: string;
  event_id: string | null;
  world_revision: number;
  no_progress_count: number;
  remaining_budget_fraction: number;
}

export interface DuplicateEventPlan {
  stats_field: "duplicate_events" | "conflicting_event_ids";
  action: string;
  reason: string;
  actions: PlannedAction[];
}

export function duplicateEventPlan(input: DuplicateEventInput): DuplicateEventPlan {
  const data = {event_id: input.event_id, event_type: input.event_type};
  const actions: PlannedAction[] = [];
  if (!input.duplicate) {
    actions.push({kind: "trace", type: "event.id_conflict", actor: "harness", data});
    actions.push({kind: "observe", type: "event.id_conflict", data});
  }
  actions.push({
    kind: "trace",
    type: "solver.decision",
    actor: "harness",
    data: decisionTraceData({
      action: "continue",
      reason: input.reason,
      event_type: input.event_type,
      event_id: input.event_id,
      world_revision: input.world_revision,
      no_progress_count: input.no_progress_count,
      remaining_budget_fraction: input.remaining_budget_fraction,
    }),
  });
  return {
    stats_field: input.duplicate ? "duplicate_events" : "conflicting_event_ids",
    action: "continue",
    reason: input.reason,
    actions,
  };
}

export const MAX_PROCESSED_EVENT_IDS = 50_000;

interface DedupeState {
  entries: Map<string, string>;
}

const DEDUPE_STATES = new Map<string, DedupeState>();

function fail(name: string, message: string): never {
  const error = new Error(message);
  error.name = name;
  throw error;
}

function dedupeState(id: string): DedupeState {
  const state = DEDUPE_STATES.get(id);
  if (state === undefined) fail("ValueError", "unknown solver dedupe state");
  return state;
}

function capDedupe(state: DedupeState): void {
  if (state.entries.size <= MAX_PROCESSED_EVENT_IDS) return;
  const oldest = state.entries.keys().next().value;
  if (oldest !== undefined) state.entries.delete(oldest);
}

export function dedupeCreate(input: {entries: [string, string][]}): string {
  const id = randomUUID().replaceAll("-", "");
  const entries = new Map<string, string>();
  for (const [key, value] of input.entries) {
    entries.set(key, value);
  }
  DEDUPE_STATES.set(id, {entries});
  return id;
}

export function dedupeSnapshot(input: {dedupe_id: string}): [string, string][] {
  return [...dedupeState(input.dedupe_id).entries.entries()];
}

export function dedupeRestore(input: {
  dedupe_id: string;
  entries: [string, string][];
}): null {
  const state = dedupeState(input.dedupe_id);
  for (const [eventId, fingerprint] of input.entries) {
    state.entries.set(eventId, fingerprint);
    capDedupe(state);
  }
  return null;
}

export function dedupeRecord(input: {
  dedupe_id: string;
  event_id: string;
  fingerprint: string;
}): "new" | "duplicate" | "conflict" {
  const state = dedupeState(input.dedupe_id);
  if (state.entries.has(input.event_id)) {
    return state.entries.get(input.event_id) === input.fingerprint ? "duplicate" : "conflict";
  }
  state.entries.set(input.event_id, input.fingerprint);
  capDedupe(state);
  return "new";
}

export interface DedupeEventInput {
  dedupe_id: string;
  event_type: string;
  data: unknown;
  event_id: string;
  world_revision: number;
  no_progress_count: number;
  remaining_budget_fraction: number;
}

export function dedupeEventPlan(input: DedupeEventInput): DuplicateEventPlan | null {
  const fingerprint = eventFingerprint(input.event_type, input.data);
  const status = dedupeRecord({
    dedupe_id: input.dedupe_id,
    event_id: input.event_id,
    fingerprint,
  });
  if (status === "new") return null;
  return duplicateEventPlan({
    duplicate: status === "duplicate",
    reason: status === "duplicate" ? "duplicate_event" : "conflicting_event_id",
    event_type: input.event_type,
    event_id: input.event_id,
    world_revision: input.world_revision,
    no_progress_count: input.no_progress_count,
    remaining_budget_fraction: input.remaining_budget_fraction,
  });
}

export interface IngressPlanInput {
  event_type: string;
  data: Fields;
  event_id: string | null;
  correlations: [string, string][];
  active_actions: Fields[];
  dedupe_id: string;
  world_revision: number;
  no_progress_count: number;
  remaining_budget_fraction: number;
}

export interface IngressPlan {
  data: Fields;
  correlations: [string, string][] | null;
  duplicate: DuplicateEventPlan | null;
}

export function ingressPlan(input: IngressPlanInput): IngressPlan {
  let data = input.data;
  let correlations: [string, string][] | null = null;
  if (input.event_type === "tool.call" || input.event_type === "tool.result") {
    const plan = correlateToolEvent({
      event_type: input.event_type,
      data: input.data,
      event_id: input.event_id,
      correlations: input.correlations,
      active_actions: input.active_actions,
    });
    if (plan.correlated) {
      data = {...input.data, tool_call_id: plan.tool_call_id};
      correlations = plan.correlations;
    }
  }
  let duplicate: DuplicateEventPlan | null = null;
  if (input.event_id !== null && input.event_id !== "") {
    duplicate = dedupeEventPlan({
      dedupe_id: input.dedupe_id,
      event_type: input.event_type,
      data,
      event_id: input.event_id,
      world_revision: input.world_revision,
      no_progress_count: input.no_progress_count,
      remaining_budget_fraction: input.remaining_budget_fraction,
    });
  }
  return {data, correlations, duplicate};
}
