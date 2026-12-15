import {createHash} from "node:crypto";
import {CoreError, ValueError, canonicalJson} from "./events.mts";
import type {Event, NewEvent, NormalizedEvent} from "./events.mts";
import type {EventLog} from "./log.mts";
import {isRecord} from "./util.mts";

export const KNOWN_DIMENSIONS = ["tokens", "model_calls", "tool_calls", "cost_usd"] as const;
export type Dimension = typeof KNOWN_DIMENSIONS[number];
export const UNKNOWN_SEVERITIES: ReadonlySet<string> = new Set(["benign", "unsafe"]);
export const RECONCILE_OUTCOMES: ReadonlySet<string> = new Set(["applied", "not_applied"]);

export const STATE_ADMITTED = "admitted";
export const STATE_DISPATCHED = "dispatched";
export const STATE_SETTLED = "settled";
export const STATE_UNKNOWN = "unknown";
export const STATE_RECONCILED = "reconciled";
const IN_FLIGHT: ReadonlySet<string> = new Set([STATE_ADMITTED, STATE_DISPATCHED]);

export class InvalidTransition extends CoreError {}

function finiteNonNegative(value: unknown, field: string): number {
  if (typeof value === "boolean" || typeof value !== "number") {
    throw new ValueError(`${field} must be a number`);
  }
  if (!Number.isFinite(value) || value < 0) {
    throw new ValueError(`${field} must be finite and non-negative`);
  }
  return value;
}

export class Amounts {
  readonly tokens: number;
  readonly model_calls: number;
  readonly tool_calls: number;
  readonly cost_usd: number;

  constructor(values: Partial<Record<Dimension, number>> = {}) {
    this.tokens = values.tokens ?? 0.0;
    this.model_calls = values.model_calls ?? 0.0;
    this.tool_calls = values.tool_calls ?? 0.0;
    this.cost_usd = values.cost_usd ?? 0.0;
  }

  static parse(value: unknown, field: string): Amounts {
    if (value === null || value === undefined) return new Amounts();
    if (!isRecord(value)) throw new ValueError(`${field} must be a mapping`);
    const unknown = Object.keys(value).filter(
      (key) => !(KNOWN_DIMENSIONS as readonly string[]).includes(key),
    );
    if (unknown.length > 0) {
      unknown.sort();
      throw new ValueError(`${field} has unknown dimensions: [${unknown.map((k) => `'${k}'`).join(", ")}]`);
    }
    const parsed: Partial<Record<Dimension, number>> = {};
    for (const name of KNOWN_DIMENSIONS) {
      const raw = Object.hasOwn(value, name) ? value[name] : 0.0;
      parsed[name] = finiteNonNegative(raw, name);
    }
    return new Amounts(parsed);
  }

  static parseLimits(value: unknown): Amounts {
    if (value === null || value === undefined) return new Amounts();
    if (!isRecord(value)) return Amounts.parse(value, "limits");
    const filtered: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) {
      if (item !== null && item !== undefined) filtered[key] = item;
    }
    return Amounts.parse(filtered, "limits");
  }

  static fromAmountsLike(value: unknown, field: string): Amounts {
    if (value instanceof Amounts) return value;
    return Amounts.parse(value, field);
  }

  asDict(): Record<Dimension, number> {
    return {
      tokens: this.tokens,
      model_calls: this.model_calls,
      tool_calls: this.tool_calls,
      cost_usd: this.cost_usd,
    };
  }

  plus(other: Amounts): Amounts {
    return new Amounts({
      tokens: this.tokens + other.tokens,
      model_calls: this.model_calls + other.model_calls,
      tool_calls: this.tool_calls + other.tool_calls,
      cost_usd: this.cost_usd + other.cost_usd,
    });
  }

  minus(other: Amounts): Amounts {
    return new Amounts({
      tokens: this.tokens - other.tokens,
      model_calls: this.model_calls - other.model_calls,
      tool_calls: this.tool_calls - other.tool_calls,
      cost_usd: this.cost_usd - other.cost_usd,
    });
  }

  exceeds(limit: Amounts): Dimension | null {
    for (const name of KNOWN_DIMENSIONS) {
      const ceiling = limit[name];
      if (ceiling > 0 && this[name] > ceiling) return name;
    }
    return null;
  }

  equals(other: Amounts): boolean {
    return KNOWN_DIMENSIONS.every((name) => this[name] === other[name]);
  }

  isZero(): boolean {
    return KNOWN_DIMENSIONS.every((name) => this[name] === 0);
  }

  toJSON(): Record<Dimension, number> {
    return this.asDict();
  }
}

export const ZERO = new Amounts();

export interface Lease {
  lease_id: string;
  attempt_id: string;
  effects: string[];
  network: string;
  expires_at: number;
}

export function leasePermits(lease: Lease, effect: string, now: number): string | null {
  if (now >= lease.expires_at) return "lease_expired";
  if (!lease.effects.includes("*") && !lease.effects.includes(effect)) {
    return "effect_not_allowed";
  }
  return null;
}

export interface Admission {
  allowed: boolean;
  action_id: string | null;
  reason: string;
  reserved: Amounts;
}

export interface ActionState {
  action_id: string;
  effect: string;
  digest: string;
  lease_id: string;
  attempt_id: string;
  state: string;
  reserved: Amounts;
  charged: Amounts;
  severity: string | null;
  reason: string | null;
}

export class AdmissionDenied extends CoreError {
  readonly reason: string;

  constructor(reason: string) {
    super(reason);
    this.reason = reason;
  }
}

export function intentDigest(effect: string, payload: unknown): string {
  const body = isRecord(payload) ? payload : {};
  return createHash("sha256").update(canonicalJson({effect, payload: body})).digest("hex");
}

function pyRepr(value: string): string {
  return `'${value.replaceAll("\\", "\\\\").replaceAll("'", "\\'")}'`;
}

function toNewEvent(raw: NewEvent | NormalizedEvent): NewEvent {
  return raw as NewEvent;
}

export class Effects {
  readonly log: EventLog;
  readonly run_id: string;
  readonly limits: Amounts;
  private readonly leases = new Map<string, Lease>();
  private readonly actionStates = new Map<string, ActionState>();
  private readonly seenIntents = new Map<string, string>();
  private reservedState: Amounts = ZERO;
  private chargedState: Amounts = ZERO;
  private lastDebit = 0;

  constructor(log: EventLog, limits: unknown = null) {
    this.log = log;
    this.run_id = log.run_id;
    this.limits = Amounts.parseLimits(limits);
    this.rebuild();
  }

  private rebuild(): void {
    this.applyAll(this.log.records());
  }

  get reserved(): Amounts {
    return this.reservedState;
  }

  get charged(): Amounts {
    return this.chargedState;
  }

  action(actionId: string): ActionState {
    const found = this.actionStates.get(actionId);
    if (found === undefined) {
      throw new InvalidTransition(`unknown action ${pyRepr(actionId)}`);
    }
    return found;
  }

  actions(): ActionState[] {
    return Array.from(this.actionStates.values());
  }

  inFlight(): ActionState[] {
    return this.actions().filter((action) => IN_FLIGHT.has(action.state));
  }

  unsafeUnknown(): ActionState[] {
    return this.actions().filter(
      (action) => action.state === STATE_UNKNOWN && action.severity === "unsafe",
    );
  }

  remaining(): Amounts {
    return new Amounts({
      tokens: Math.max(this.limits.tokens - this.chargedState.tokens - this.reservedState.tokens, 0.0),
      model_calls: Math.max(
        this.limits.model_calls - this.chargedState.model_calls - this.reservedState.model_calls,
        0.0,
      ),
      tool_calls: Math.max(
        this.limits.tool_calls - this.chargedState.tool_calls - this.reservedState.tool_calls,
        0.0,
      ),
      cost_usd: Math.max(
        this.limits.cost_usd - this.chargedState.cost_usd - this.reservedState.cost_usd,
        0.0,
      ),
    });
  }

  remainingFraction(): number {
    const remaining = this.remaining();
    const fractions: number[] = [];
    for (const name of KNOWN_DIMENSIONS) {
      if (this.limits[name] > 0) fractions.push(remaining[name] / this.limits[name]);
    }
    return fractions.length > 0 ? Math.min(...fractions) : 1.0;
  }

  issueLease(
    attemptId: string,
    options: {
      effects?: readonly string[];
      network?: string;
      ttl_seconds?: number;
      lease_id?: string | null;
      now?: number;
    } = {},
  ): Lease {
    const effects = options.effects ?? ["*"];
    if (effects.length === 0) throw new ValueError("a lease must permit at least one effect");
    const now = options.now ?? Date.now() / 1000;
    const leaseId = options.lease_id ||
      `lease_${attemptId}_${Math.trunc(now * 1000)}`;
    const lease: Lease = {
      lease_id: leaseId,
      attempt_id: attemptId,
      effects: Array.from(new Set(effects)),
      network: options.network ?? "none",
      expires_at: now + Number(options.ttl_seconds ?? 3600.0),
    };
    if (this.leases.has(lease.lease_id)) {
      throw new InvalidTransition(`lease ${pyRepr(lease.lease_id)} already issued`);
    }
    this.apply(
      this.log.append({
        kind: "lease.issued",
        producer: "harness",
        run_id: this.run_id,
        attempt_id: attemptId,
        payload: {
          lease_id: lease.lease_id,
          effects: [...lease.effects].sort(),
          network: lease.network,
          expires_at: lease.expires_at,
        },
      }),
    );
    return lease;
  }

  admit(
    leaseId: string,
    effect: string,
    options: {
      payload?: Record<string, unknown> | null;
      requested?: unknown;
      event_id?: string | null;
      now?: number;
    } = {},
  ): Admission {
    if (typeof effect !== "string" || !effect) {
      throw new ValueError("effect must be a non-empty string");
    }
    const body = options.payload ? {...options.payload} : {};
    const amount = options.requested instanceof Amounts
      ? options.requested
      : Amounts.parse(options.requested, "requested");
    const lease = this.leases.get(leaseId);
    const digest = intentDigest(effect, body);
    let denial: string | null = null;
    if (lease === undefined) denial = "unknown_lease";
    else denial = leasePermits(lease, effect, options.now ?? Date.now() / 1000);
    if (denial === null && this.seenIntents.has(digest)) denial = "duplicate_intent";
    if (denial === null) {
      const projected = this.chargedState.plus(this.reservedState).plus(amount);
      denial = projected.exceeds(this.limits);
    }
    if (denial !== null) {
      this.log.append({
        kind: "action.denied",
        producer: "harness",
        run_id: this.run_id,
        attempt_id: lease ? lease.attempt_id : null,
        event_id: options.event_id ?? null,
        payload: {
          effect,
          lease_id: leaseId,
          digest,
          reason: denial,
          requested: amount.asDict(),
        },
      });
      return {allowed: false, action_id: null, reason: denial, reserved: amount};
    }
    const chosen = lease as Lease;
    const actionId = `act_${digest.slice(0, 20)}`;
    this.applyAll(this.log.appendBatch([
      {
        kind: "action.admitted",
        producer: "harness",
        run_id: this.run_id,
        attempt_id: chosen.attempt_id,
        event_id: options.event_id ?? null,
        payload: {
          action_id: actionId,
          effect,
          lease_id: chosen.lease_id,
          digest,
          reserved: amount.asDict(),
        },
      },
      {
        kind: "budget.reserved",
        producer: "harness",
        run_id: this.run_id,
        attempt_id: chosen.attempt_id,
        payload: {action_id: actionId, amounts: amount.asDict()},
      },
    ]));
    return {allowed: true, action_id: actionId, reason: "admitted", reserved: amount};
  }

  markDispatched(actionId: string): void {
    const action = this.action(actionId);
    if (action.state === STATE_DISPATCHED) return;
    if (action.state !== STATE_ADMITTED) {
      throw new InvalidTransition(`cannot dispatch action in state ${pyRepr(action.state)}`);
    }
    this.apply(this.log.append({
      kind: "action.dispatched",
      producer: "harness",
      run_id: this.run_id,
      attempt_id: action.attempt_id,
      payload: {action_id: actionId},
    }));
  }

  settle(actionId: string, actual: unknown = null): void {
    const action = this.action(actionId);
    const charged = actual instanceof Amounts ? actual : Amounts.parse(actual, "actual");
    if (action.state === STATE_SETTLED) {
      if (!action.charged.equals(charged)) {
        throw new InvalidTransition("action already settled with different amounts");
      }
      return;
    }
    if (!IN_FLIGHT.has(action.state)) {
      throw new InvalidTransition(`cannot settle action in state ${pyRepr(action.state)}`);
    }
    this.applyAll(this.log.appendBatch([
      {
        kind: "action.settled",
        producer: "harness",
        run_id: this.run_id,
        attempt_id: action.attempt_id,
        payload: {action_id: actionId, actual: charged.asDict()},
      },
      {
        kind: "budget.released",
        producer: "harness",
        run_id: this.run_id,
        attempt_id: action.attempt_id,
        payload: {action_id: actionId, amounts: action.reserved.asDict()},
      },
      {
        kind: "budget.charged",
        producer: "harness",
        run_id: this.run_id,
        attempt_id: action.attempt_id,
        payload: {action_id: actionId, amounts: charged.asDict()},
      },
    ]));
  }

  markUnknown(actionId: string, reason: string, severity = "benign"): ActionState {
    if (!UNKNOWN_SEVERITIES.has(severity)) {
      throw new ValueError(`unknown severity ${pyRepr(severity)}`);
    }
    const action = this.action(actionId);
    if (action.state === STATE_UNKNOWN) return action;
    if (!IN_FLIGHT.has(action.state)) {
      throw new InvalidTransition(`cannot mark action in state ${pyRepr(action.state)} unknown`);
    }
    this.apply(this.log.append({
      kind: "action.unknown",
      producer: "harness",
      run_id: this.run_id,
      attempt_id: action.attempt_id,
      payload: {action_id: actionId, reason, severity},
    }));
    return this.action(actionId);
  }

  reconcile(
    actionId: string,
    outcome: string,
    actual: unknown = null,
  ): void {
    if (!RECONCILE_OUTCOMES.has(outcome)) {
      throw new ValueError(`reconcile outcome ${pyRepr(outcome)}`);
    }
    const action = this.action(actionId);
    if (action.state === STATE_RECONCILED) return;
    if (action.state !== STATE_UNKNOWN) {
      throw new InvalidTransition(`cannot reconcile action in state ${pyRepr(action.state)}`);
    }
    const charged = outcome === "applied"
      ? (actual instanceof Amounts ? actual : Amounts.parse(actual, "actual"))
      : ZERO;
    const events: NewEvent[] = [
      {
        kind: "action.reconciled",
        producer: "harness",
        run_id: this.run_id,
        attempt_id: action.attempt_id,
        payload: {
          action_id: actionId,
          outcome,
          actual: charged.asDict(),
        },
      },
      {
        kind: "budget.released",
        producer: "harness",
        run_id: this.run_id,
        attempt_id: action.attempt_id,
        payload: {action_id: actionId, amounts: action.reserved.asDict()},
      },
    ];
    if (outcome === "applied") {
      events.push({
        kind: "budget.charged",
        producer: "harness",
        run_id: this.run_id,
        attempt_id: action.attempt_id,
        payload: {action_id: actionId, amounts: charged.asDict()},
      });
    }
    this.applyAll(this.log.appendBatch(events));
  }

  charge(usage: unknown, claim: NewEvent | null = null): void {
    const amount = usage instanceof Amounts ? usage : Amounts.parse(usage, "usage");
    if (amount.isZero()) {
      if (claim !== null) this.log.append(toNewEvent(claim));
      return;
    }
    const source = claim?.event_id ?? null;
    const debit: NewEvent = {
      kind: "budget.charged",
      producer: "harness",
      run_id: this.run_id,
      event_id: source ? `usage:${source}` : null,
      causation_id: source,
      payload: {action_id: null, amounts: amount.asDict()},
    };
    const batch = claim !== null ? [toNewEvent(claim), debit] : [debit];
    const appended = this.log.appendBatch(batch);
    this.apply(appended[appended.length - 1] as Event);
  }

  recoverPending(reason = "crash_recovery"): string[] {
    const recovered: string[] = [];
    for (const action of this.inFlight()) {
      this.markUnknown(action.action_id, reason);
      recovered.push(action.action_id);
    }
    return recovered;
  }

  private applyAll(events: readonly Event[]): void {
    for (const event of events) this.apply(event);
  }

  private apply(event: Event): void {
    if (event.kind === "lease.issued") {
      const data = event.payload;
      const leaseId = String(data["lease_id"]);
      const effectsRaw = data["effects"];
      const effects = Array.isArray(effectsRaw) ? effectsRaw.map(String) : [];
      this.leases.set(leaseId, {
        lease_id: leaseId,
        attempt_id: event.attempt_id ?? String(data["attempt_id"] ?? ""),
        effects,
        network: String(data["network"] ?? "none"),
        expires_at: Number(data["expires_at"] ?? 0.0),
      });
    } else if (event.kind === "action.admitted") {
      const data = event.payload;
      const reserved = Amounts.parse(data["reserved"] ?? null, "reserved");
      const actionId = String(data["action_id"]);
      this.actionStates.set(actionId, {
        action_id: actionId,
        effect: String(data["effect"]),
        digest: String(data["digest"]),
        lease_id: String(data["lease_id"]),
        attempt_id: event.attempt_id ?? "",
        state: STATE_ADMITTED,
        reserved,
        charged: ZERO,
        severity: null,
        reason: null,
      });
      this.seenIntents.set(String(data["digest"]), actionId);
    } else if (event.kind === "action.dispatched") {
      this.transition(String(event.payload["action_id"]), STATE_DISPATCHED);
    } else if (event.kind === "action.settled") {
      const action = this.action(String(event.payload["action_id"]));
      this.actionStates.set(action.action_id, {
        ...action,
        state: STATE_SETTLED,
        charged: Amounts.parse(event.payload["actual"] ?? null, "actual"),
      });
    } else if (event.kind === "action.unknown") {
      const action = this.action(String(event.payload["action_id"]));
      this.actionStates.set(action.action_id, {
        ...action,
        state: STATE_UNKNOWN,
        severity: String(event.payload["severity"] ?? "benign"),
        reason: String(event.payload["reason"] ?? ""),
      });
    } else if (event.kind === "action.reconciled") {
      const action = this.action(String(event.payload["action_id"]));
      const applied = event.payload["outcome"] === "applied";
      this.actionStates.set(action.action_id, {
        ...action,
        state: STATE_RECONCILED,
        charged: applied ? Amounts.parse(event.payload["actual"] ?? null, "actual") : ZERO,
      });
    } else if (event.kind === "budget.reserved") {
      this.reservedState = this.reservedState.plus(
        Amounts.parse(event.payload["amounts"] ?? null, "reserved"),
      );
    } else if (event.kind === "budget.released") {
      this.reservedState = this.reservedState.minus(
        Amounts.parse(event.payload["amounts"] ?? null, "released"),
      );
    } else if (event.kind === "budget.charged") {
      if (event.seq <= this.lastDebit) return;
      this.lastDebit = event.seq;
      this.chargedState = this.chargedState.plus(
        Amounts.parse(event.payload["amounts"] ?? null, "charged"),
      );
    }
  }

  private transition(actionId: string, state: string): void {
    const action = this.action(actionId);
    this.actionStates.set(action.action_id, {...action, state});
  }
}
