import {createHash} from "node:crypto";
import {TrustViolation, ValueError, canonicalJson} from "./events.mts";
import type {NewEvent} from "./events.mts";
import {Amounts, Effects, InvalidTransition} from "./effect.mts";
import {
  VerdictAuthority,
  verdictAsPayload,
  verdictFromPayload,
} from "./evidence.mts";
import type {Observation, Verdict} from "./evidence.mts";
import type {EventLog} from "./log.mts";
import {stopDecision} from "./law.mts";
import type {Bounds, Decision} from "./law.mts";
import {buildView, context} from "./view.mts";
import type {RunView} from "./view.mts";
import {isRecord} from "./util.mts";

export const TURN_BOUNDARY_EVENTS: ReadonlySet<string> = new Set([
  "agent.settled",
  "pi.agent_settled",
]);
export const USAGE_EVENTS: ReadonlySet<string> = new Set(["model.usage"]);
export const REFUSAL_EVENTS: ReadonlySet<string> = new Set(["provider.refusal"]);
export const INTENT_EVENTS: ReadonlySet<string> = new Set([
  "action.intent",
  "agent.action.intent",
]);
export const RESULT_EVENTS: ReadonlySet<string> = new Set(["tool.result"]);

export interface RawEvent {
  type?: unknown;
  data?: unknown;
  event_id?: unknown;
}

export interface ObservationMessage {
  type: string;
  data: Record<string, unknown>;
}

export interface RunResult {
  run_id: string;
  reason: string;
  view: RunView;
  processed_events: number;
  recovered_unknown: string[];
}

function claimDigest(data: Record<string, unknown>): string {
  let text: string;
  try {
    text = canonicalJson(data);
  } catch {
    text = String(data);
  }
  return "sha256:" + createHash("sha256").update(text).digest("hex");
}

export interface LoopOptions {
  log: EventLog;
  effects: Effects;
  run_id?: string | null;
  authority?: VerdictAuthority | null;
  objective?: string | null;
  lease_id?: string | null;
  wall_time?: number | null;
  context_chars?: number;
  max_consecutive_refusals?: number;
  started?: number;
}

export class CoreLoop {
  readonly log: EventLog;
  readonly effects: Effects;
  readonly run_id: string;
  readonly authority: VerdictAuthority | null;
  readonly objective: string | null;
  lease_id: string | null;
  readonly wall_time: number | null;
  readonly context_chars: number;
  readonly max_consecutive_refusals: number;
  private started: number;
  private refusals = 0;
  private delivered = 0;

  constructor(options: LoopOptions) {
    this.log = options.log;
    this.effects = options.effects;
    this.run_id = options.run_id || options.log.run_id;
    this.authority = options.authority ?? null;
    this.objective = options.objective ?? null;
    this.lease_id = options.lease_id ?? null;
    this.wall_time = options.wall_time ?? null;
    this.context_chars = options.context_chars ?? 8000;
    this.max_consecutive_refusals = options.max_consecutive_refusals ?? 0;
    this.started = options.started ?? Date.now() / 1000;
  }

  open(now: number, effectsNow?: number): {recovered: string[]; lease_id: string} {
    if (this.log.records().length === 0) {
      this.log.append({
        kind: "run.opened",
        producer: "harness",
        run_id: this.run_id,
        payload: {run_id: this.run_id},
      });
    }
    const recovered = this.effects.recoverPending();
    if (this.lease_id === null) {
      this.lease_id = this.effects.issueLease("attempt_1", {
        now: effectsNow ?? now,
      }).lease_id;
    }
    this.started = now;
    return {recovered, lease_id: this.lease_id};
  }

  ingest(
    raw: RawEvent,
    now = Date.now() / 1000,
  ): {denial: string | null; turn_boundary: boolean} {
    const result = this.ingestInternal(raw, now);
    return result;
  }

  private ingestInternal(
    raw: RawEvent,
    now: number,
  ): {denial: string | null; turn_boundary: boolean} {
    const eventType = raw.type === undefined || raw.type === null ? "" : String(raw.type);
    const data = raw.data;
    if (!eventType || !isRecord(data)) {
      return {denial: null, turn_boundary: false};
    }
    const rawId = raw.event_id;
    const agentEventId = rawId ? `agent:${String(rawId)}` : null;
    const claim: NewEvent = {
      kind: "claim.recorded",
      producer: "agent",
      run_id: this.run_id,
      event_id: agentEventId,
      payload: {
        claim_id: agentEventId ?? eventType,
        producer: "agent",
        text: claimDigest(data),
        agent_type: eventType,
      },
    };
    if (USAGE_EVENTS.has(eventType)) {
      let amount: Amounts;
      try {
        amount = Amounts.parse(data, "usage");
      } catch (error) {
        if (!(error instanceof ValueError)) throw error;
        this.log.append({
          ...claim,
          payload: {
            ...claim.payload,
            invalid_usage: true,
            invalid_usage_reason: error.message,
          },
        });
        // Conservative rule: malformed usage still consumes one model call.
        this.effects.charge({model_calls: 1});
        return {denial: null, turn_boundary: false};
      }
      this.effects.charge(amount, claim);
      return {denial: null, turn_boundary: false};
    }
    this.log.append(claim);
    let denial: string | null = null;
    if (INTENT_EVENTS.has(eventType)) {
      denial = this.admitIntent(data, now);
    } else if (RESULT_EVENTS.has(eventType)) {
      this.settleResult(data);
      this.refusals = 0;
    } else if (REFUSAL_EVENTS.has(eventType)) {
      this.refusals += 1;
    }
    return {denial, turn_boundary: TURN_BOUNDARY_EVENTS.has(eventType)};
  }

  private admitIntent(data: Record<string, unknown>, now: number): string | null {
    const effect = data["effect"];
    if (typeof effect !== "string" || !effect || this.lease_id === null) {
      return "invalid_intent";
    }
    const payloadRaw = data["payload"] ?? {};
    if (!isRecord(payloadRaw)) return "invalid_intent";
    const requested = data["requested"];
    if (requested !== undefined && requested !== null && !isRecord(requested)) {
      return "invalid_intent";
    }
    try {
      const admission = this.effects.admit(this.lease_id, effect, {
        payload: payloadRaw,
        requested: isRecord(requested) ? requested : null,
        now,
      });
      return admission.allowed ? null : admission.reason;
    } catch (error) {
      if (error instanceof ValueError || error instanceof InvalidTransition) {
        return "invalid_intent";
      }
      throw error;
    }
  }

  private settleResult(data: Record<string, unknown>): void {
    const actionId = data["action_id"];
    if (typeof actionId !== "string" || !actionId) return;
    try {
      const error = data["error"];
      const timedOut = data["timed_out"];
      if (error || timedOut) {
        const severityRaw = data["severity"] === undefined ? "benign" : data["severity"];
        const severity = severityRaw === "benign" || severityRaw === "unsafe"
          ? severityRaw
          : "benign";
        const reason = data["error"] === undefined ? "no_result" : String(data["error"]);
        this.effects.markUnknown(actionId, reason, severity);
      } else {
        const actual = data["actual"];
        this.effects.settle(actionId, isRecord(actual) ? actual : null);
      }
    } catch (error) {
      if (error instanceof InvalidTransition) return;
      throw error;
    }
  }

  private bounds(now: number, cancelled: boolean): Bounds {
    const latest = this.log.latestVerdict();
    const verdict = latest === null ? null : verdictFromPayload(latest.payload);
    const reached = this.wall_time !== null && now - this.started >= this.wall_time;
    return {
      remaining_budget_fraction: this.effects.remainingFraction(),
      deadline_exceeded: reached,
      cancelled,
      objective_closed: verdict !== null && verdict.status === "verified",
      unsafe_unknown: this.effects.unsafeUnknown().length > 0,
      consecutive_refusals: this.refusals,
      max_consecutive_refusals: this.max_consecutive_refusals,
    };
  }

  decision(now = Date.now() / 1000, cancelled = false): Decision {
    return stopDecision(this.bounds(now, cancelled));
  }

  view(): RunView {
    return buildView(this.log.records(), this.effects, this.run_id);
  }

  terminate(reason: string): RunView {
    if (this.view().terminal_reason === null) {
      this.log.append({
        kind: "run.terminal",
        producer: "harness",
        run_id: this.run_id,
        payload: {reason},
      });
    }
    return this.view();
  }

  operatorHint(text: string, hintId: string): void {
    if (!text) throw new ValueError("hint text is required");
    this.log.append({
      kind: "hint.recorded",
      producer: "operator",
      run_id: this.run_id,
      event_id: `hint:${hintId}`,
      payload: {hint_id: hintId, text},
    });
  }

  recordObservation(
    observationId: string,
    producer: string,
    kind: string,
    payload: Record<string, unknown>,
  ): void {
    this.log.append({
      kind: "observation.recorded",
      producer,
      run_id: this.run_id,
      event_id: `obs:${observationId}`,
      payload: {
        observation_id: observationId,
        producer,
        kind,
        payload: {...payload},
      },
    });
  }

  recordEvidence(
    evidenceId: string,
    proposition: string,
    observations: readonly string[],
    producer: string,
    supports: boolean,
  ): void {
    this.log.append({
      kind: "evidence.recorded",
      producer,
      run_id: this.run_id,
      event_id: `evidence:${evidenceId}`,
      payload: {
        evidence_id: evidenceId,
        proposition,
        observations: [...observations],
        producer,
        supports,
      },
    });
  }

  recordVerdict(verdict: Verdict): void {
    if (this.authority === null) {
      throw new TrustViolation("no verdict authority is configured for this run");
    }
    const view = this.view();
    const observationMap = new Map<string, Observation>();
    for (const observation of view.observations) {
      observationMap.set(observation.observation_id, observation);
    }
    const expected = this.authority.decide(
      this.objective ?? verdict.proposition,
      view.evidence,
      observationMap,
    );
    const same =
      verdict.verdict_id === expected.verdict_id &&
      verdict.proposition === expected.proposition &&
      verdict.status === expected.status &&
      verdict.authority === expected.authority &&
      verdict.reason === expected.reason &&
      verdict.evidence.length === expected.evidence.length &&
      verdict.evidence.every((item, index) => item === expected.evidence[index]);
    if (!same) {
      throw new TrustViolation("verdict does not match this run's objective and evidence");
    }
    this.log.append({
      kind: "verdict.recorded",
      producer: verdict.authority,
      run_id: this.run_id,
      event_id: `verdict:${verdict.verdict_id}`,
      payload: verdictAsPayload(verdict),
    });
  }

  deliverPrepare(): {message: ObservationMessage; revision: number} {
    const view = this.view();
    const text = context(view, this.context_chars);
    return {
      message: {type: "core.context", data: {text, revision: view.event_count}},
      revision: view.event_count,
    };
  }

  deliverCommit(revision: number): void {
    this.delivered += 1;
    this.log.append({
      kind: "session.context_delivered",
      producer: "harness",
      run_id: this.run_id,
      payload: {revision},
    });
  }

  stats(): {delivered: number} {
    return {delivered: this.delivered};
  }
}
