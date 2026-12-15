import {
  claimFromPayload,
  evidenceFromPayload,
  observationFromPayload,
  verdictFromPayload,
} from "./evidence.mts";
import type {Claim, Evidence, Observation, Verdict} from "./evidence.mts";
import type {ActionState, Amounts, Effects} from "./effect.mts";
import type {Event} from "./events.mts";
import {canonicalJson} from "./events.mts";
import {
  codePointLength,
  formatFixedZero,
  sliceCodePoints,
} from "./util.mts";

export const MAX_CLAIMS = 24;
export const MAX_OBSERVATIONS = 24;
export const MAX_RECORD_CHARS = 240;
export const DEFAULT_CONTEXT_CHARS = 8000;
export const TRUNCATION_MARKER = "\n[context truncated]";

export interface RunView {
  run_id: string;
  claims: Claim[];
  observations: Observation[];
  evidence: Evidence[];
  verdict: Verdict | null;
  actions: ActionState[];
  limits: Amounts;
  reserved: Amounts;
  charged: Amounts;
  terminal_reason: string | null;
  event_count: number;
}

export function objectiveClosed(view: RunView): boolean {
  return view.verdict !== null && view.verdict.status === "verified";
}

export function openUnknown(view: RunView): ActionState[] {
  return view.actions.filter((action) => action.state === "unknown");
}

export function remainingFraction(view: RunView): number {
  const fractions: number[] = [];
  for (const name of ["tokens", "model_calls", "tool_calls", "cost_usd"] as const) {
    const limit = view.limits[name];
    if (limit > 0) {
      fractions.push(
        Math.max(limit - view.charged[name] - view.reserved[name], 0.0) / limit,
      );
    }
  }
  return fractions.length > 0 ? Math.min(...fractions) : 1.0;
}

function render(value: unknown): string {
  let text: string;
  if (typeof value === "string") {
    text = value;
  } else {
    try {
      text = canonicalJson(value);
    } catch {
      text = String(value);
    }
  }
  if (codePointLength(text) <= MAX_RECORD_CHARS) return text;
  return sliceCodePoints(text, MAX_RECORD_CHARS) + "...";
}

export function context(view: RunView, maxChars = DEFAULT_CONTEXT_CHARS): string {
  const lines = [`# run ${view.run_id}`, "## budget"];
  for (const name of ["tokens", "model_calls", "tool_calls", "cost_usd"] as const) {
    const limit = view.limits[name];
    if (limit > 0) {
      lines.push(
        `- ${name}: ${formatFixedZero(view.charged[name])}/${formatFixedZero(limit)} charged, ` +
          `${formatFixedZero(view.reserved[name])} reserved`,
      );
    }
  }
  lines.push("## observations");
  for (const observation of view.observations.slice(-MAX_OBSERVATIONS)) {
    lines.push(
      `- [${observation.observation_id}] ${observation.kind} ` +
        `(${observation.producer}): ${render(observation.payload)}`,
    );
  }
  if (view.observations.length === 0) lines.push("- none recorded");
  lines.push("## claims (unverified)");
  for (const claim of view.claims.slice(-MAX_CLAIMS)) {
    lines.push(`- (${claim.producer}): ${render(claim.text)}`);
  }
  if (view.claims.length === 0) lines.push("- none recorded");
  lines.push("## actions");
  for (const action of view.actions) {
    const suffix = action.severity ? ` severity=${action.severity}` : "";
    lines.push(`- [${action.action_id}] ${action.effect}: ${action.state}${suffix}`);
  }
  if (view.actions.length === 0) lines.push("- none recorded");
  if (view.verdict !== null) {
    lines.push("## verdict");
    lines.push(
      `- ${view.verdict.proposition}: ${view.verdict.status} ` +
        `(${view.verdict.reason}, ${view.verdict.authority})`,
    );
  }
  let text = lines.join("\n");
  if (codePointLength(text) > maxChars) {
    const keep = Math.max(maxChars - codePointLength(TRUNCATION_MARKER), 0);
    text = sliceCodePoints(text, keep) + TRUNCATION_MARKER;
  }
  return text;
}

export function buildView(
  records: readonly Event[],
  effects: Effects,
  runId?: string,
): RunView {
  const claims: Claim[] = [];
  const observations: Observation[] = [];
  const evidence: Evidence[] = [];
  let verdict: Verdict | null = null;
  let terminalReason: string | null = null;
  let count = 0;
  let resolvedRun = runId ?? effects.run_id;
  for (const event of records) {
    count += 1;
    resolvedRun = event.run_id;
    if (event.kind === "claim.recorded") {
      claims.push(claimFromPayload(event.payload));
    } else if (event.kind === "observation.recorded") {
      observations.push(observationFromPayload(event.payload));
    } else if (event.kind === "evidence.recorded") {
      evidence.push(evidenceFromPayload(event.payload));
    } else if (event.kind === "verdict.recorded") {
      verdict = verdictFromPayload(event.payload);
    } else if (event.kind === "run.terminal") {
      const reason = event.payload["reason"] ?? "unknown";
      terminalReason = reason === null ? "None" : String(reason);
    }
  }
  return {
    run_id: resolvedRun,
    claims,
    observations,
    evidence,
    verdict,
    actions: effects.actions(),
    limits: effects.limits,
    reserved: effects.reserved,
    charged: effects.charged,
    terminal_reason: terminalReason,
    event_count: count,
  };
}
