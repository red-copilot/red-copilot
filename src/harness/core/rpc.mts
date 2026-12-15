import {EventLog} from "./log.mts";
import type {Event, NewEvent} from "./events.mts";
import {canonicalJson, contentHashForPayload, normalizeNewEvent, trustTier} from "./events.mts";
import {
  Amounts,
  Effects,
  intentDigest,
  leasePermits,
} from "./effect.mts";
import type {ActionState} from "./effect.mts";
import {
  VerdictAuthority,
  validateAuthority,
} from "./evidence.mts";
import type {Evidence, Observation, Verdict} from "./evidence.mts";
import {stopDecision} from "./law.mts";
import type {Bounds} from "./law.mts";
import {CoreLoop} from "./loop.mts";
import type {RawEvent} from "./loop.mts";
import {
  buildView,
  context as viewContext,
  objectiveClosed,
  openUnknown,
  remainingFraction,
} from "./view.mts";
import type {RunView} from "./view.mts";
import {WIRE_SCHEMA, isRecord} from "./util.mts";

export class RpcError extends Error {
  readonly errorName: string;

  constructor(name: string, message: string) {
    super(message);
    this.name = name;
    this.errorName = name;
  }
}

function decodeSpecial(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(decodeSpecial);
  if (isRecord(value)) {
    const keys = Object.keys(value);
    if (keys.length === 1 && keys[0] === "$float") {
      const tag = value["$float"];
      if (tag === "nan") return Number.NaN;
      if (tag === "inf") return Number.POSITIVE_INFINITY;
      if (tag === "-inf") return Number.NEGATIVE_INFINITY;
    }
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) result[key] = decodeSpecial(item);
    return result;
  }
  return value;
}

function decodeAmounts(value: unknown): Amounts {
  if (value instanceof Amounts) return value;
  if (isRecord(value)) {
    return new Amounts({
      tokens: typeof value["tokens"] === "number" ? value["tokens"] : 0,
      model_calls: typeof value["model_calls"] === "number" ? value["model_calls"] : 0,
      tool_calls: typeof value["tool_calls"] === "number" ? value["tool_calls"] : 0,
      cost_usd: typeof value["cost_usd"] === "number" ? value["cost_usd"] : 0,
    });
  }
  return new Amounts();
}

function wireToView(value: unknown): RunView {
  const data = isRecord(value) ? value : {};
  const actions = Array.isArray(data["actions"]) ? data["actions"] as Record<string, unknown>[] : [];
  return {
    run_id: String(data["run_id"] ?? ""),
    claims: Array.isArray(data["claims"])
      ? data["claims"] as RunView["claims"]
      : [],
    observations: Array.isArray(data["observations"])
      ? data["observations"] as RunView["observations"]
      : [],
    evidence: Array.isArray(data["evidence"])
      ? data["evidence"] as RunView["evidence"]
      : [],
    verdict: (data["verdict"] ?? null) as RunView["verdict"],
    actions: actions.map((item) => ({
      ...item,
      reserved: decodeAmounts(item["reserved"]),
      charged: decodeAmounts(item["charged"]),
    })) as unknown as ActionState[],
    limits: decodeAmounts(data["limits"]),
    reserved: decodeAmounts(data["reserved"]),
    charged: decodeAmounts(data["charged"]),
    terminal_reason: (data["terminal_reason"] ?? null) as string | null,
    event_count: Number(data["event_count"] ?? 0),
  };
}

function wireToVerdict(value: unknown): Verdict {
  const data = isRecord(value) ? value : {};
  return {
    verdict_id: String(data["verdict_id"] ?? ""),
    proposition: String(data["proposition"] ?? ""),
    status: String(data["status"] ?? "inconclusive") as Verdict["status"],
    evidence: Array.isArray(data["evidence"]) ? (data["evidence"] as unknown[]).map(String) : [],
    authority: String(data["authority"] ?? ""),
    reason: String(data["reason"] ?? ""),
  };
}

function wireToEvidence(value: unknown): Evidence {
  const data = isRecord(value) ? value : {};
  return {
    evidence_id: String(data["evidence_id"] ?? ""),
    proposition: String(data["proposition"] ?? ""),
    observations: Array.isArray(data["observations"])
      ? (data["observations"] as unknown[]).map(String)
      : [],
    producer: String(data["producer"] ?? ""),
    supports: Boolean(data["supports"] ?? false),
  };
}

function wireToObservation(value: unknown): Observation {
  const data = isRecord(value) ? value : {};
  return {
    observation_id: String(data["observation_id"] ?? ""),
    producer: String(data["producer"] ?? ""),
    kind: String(data["kind"] ?? ""),
    payload: isRecord(data["payload"]) ? data["payload"] : {},
  };
}

function asError(error: unknown): {name: string; message: string} {
  if (error instanceof Error) {
    return {name: error.name || "Error", message: error.message};
  }
  return {name: "Error", message: String(error)};
}

export class RpcEngine {
  private readonly logs = new Map<number, EventLog>();
  private readonly effects = new Map<number, Effects>();
  private readonly loops = new Map<number, CoreLoop>();
  private nextId = 1;

  handle(op: string, args: unknown): unknown {
    const data = isRecord(args) ? args : {};
    switch (op) {
      case "ping":
        return {ok: true};
      case "wire.schema":
        return WIRE_SCHEMA;
      case "log.open": {
        const log = new EventLog(
          String(data["path"]),
          String(data["run_id"]),
          Boolean(data["read_only"] ?? false),
        );
        const id = this.nextId++;
        this.logs.set(id, log);
        return {log_id: id};
      }
      case "log.close": {
        const id = Number(data["log_id"]);
        const log = this.logs.get(id);
        if (!log) throw new RpcError("CoreError", "unknown log handle");
        this.logs.delete(id);
        log.close();
        return null;
      }
      case "log.append": {
        const log = this.requireLog(data);
        return log.append(data["event"] as NewEvent);
      }
      case "log.append_batch": {
        const log = this.requireLog(data);
        const events = Array.isArray(data["events"]) ? data["events"] as NewEvent[] : [];
        return log.appendBatch(events);
      }
      case "log.records": {
        const log = this.requireLog(data);
        return log.records({
          sinceSeq: Number(data["since_seq"] ?? 0),
          limit: Number(data["limit"] ?? -1),
        });
      }
      case "log.latest_verdict": {
        return this.requireLog(data).latestVerdict();
      }
      case "log.head": {
        return this.requireLog(data).head();
      }
      case "log.verify": {
        const log = this.requireLog(data);
        const records = Array.isArray(data["records"])
          ? data["records"] as Event[]
          : undefined;
        log.verify(records);
        return null;
      }
      case "effects.create": {
        const log = this.requireLog(data);
        const effects = new Effects(log, data["limits"] ?? null);
        const id = this.nextId++;
        this.effects.set(id, effects);
        return {effects_id: id, limits: effects.limits};
      }
      case "effects.reserved":
        return this.requireEffects(data).reserved;
      case "effects.charged":
        return this.requireEffects(data).charged;
      case "effects.remaining":
        return this.requireEffects(data).remaining();
      case "effects.remaining_fraction":
        return this.requireEffects(data).remainingFraction();
      case "effects.action":
        return this.requireEffects(data).action(String(data["action_id"]));
      case "effects.actions":
        return this.requireEffects(data).actions();
      case "effects.in_flight":
        return this.requireEffects(data).inFlight();
      case "effects.unsafe_unknown":
        return this.requireEffects(data).unsafeUnknown();
      case "effects.issue_lease": {
        const effects = this.requireEffects(data);
        const leaseOptions: {
          effects?: readonly string[];
          network?: string;
          ttl_seconds?: number;
          lease_id?: string | null;
          now?: number;
        } = {};
        if (Array.isArray(data["effects"])) leaseOptions.effects = (data["effects"] as unknown[]).map(String);
        if (typeof data["network"] === "string") leaseOptions.network = data["network"];
        if (data["ttl_seconds"] !== undefined) leaseOptions.ttl_seconds = Number(data["ttl_seconds"]);
        if (typeof data["lease_id"] === "string") leaseOptions.lease_id = data["lease_id"];
        if (data["now"] !== undefined) leaseOptions.now = Number(data["now"]);
        return effects.issueLease(String(data["attempt_id"]), leaseOptions);
      }
      case "effects.admit": {
        const effects = this.requireEffects(data);
        const admitOptions: {
          payload?: Record<string, unknown> | null;
          requested?: unknown;
          event_id?: string | null;
          now?: number;
        } = {requested: data["requested"] ?? null};
        if (isRecord(data["payload"])) admitOptions.payload = data["payload"];
        if (typeof data["event_id"] === "string") admitOptions.event_id = data["event_id"];
        if (data["now"] !== undefined) admitOptions.now = Number(data["now"]);
        return effects.admit(String(data["lease_id"]), String(data["effect"]), admitOptions);
      }
      case "effects.mark_dispatched":
        this.requireEffects(data).markDispatched(String(data["action_id"]));
        return null;
      case "effects.settle":
        this.requireEffects(data).settle(String(data["action_id"]), data["actual"] ?? null);
        return null;
      case "effects.mark_unknown":
        return this.requireEffects(data).markUnknown(
          String(data["action_id"]),
          String(data["reason"]),
          data["severity"] === undefined ? "benign" : String(data["severity"]),
        );
      case "effects.reconcile":
        this.requireEffects(data).reconcile(
          String(data["action_id"]),
          String(data["outcome"]),
          data["actual"] ?? null,
        );
        return null;
      case "effects.charge": {
        const effects = this.requireEffects(data);
        const claim = isRecord(data["claim"]) ? data["claim"] as unknown as NewEvent : null;
        effects.charge(data["usage"], claim);
        return null;
      }
      case "effects.recover_pending":
        return this.requireEffects(data).recoverPending(
          data["reason"] === undefined ? "crash_recovery" : String(data["reason"]),
        );
      case "effects.method": {
        const effects = this.requireEffects(data);
        const name = String(data["method"]);
        if (name === "plus") {
          return effects.reserved.plus(decodeAmounts(data["right"]));
        }
        if (name === "minus") {
          return effects.reserved.minus(decodeAmounts(data["right"]));
        }
        if (name === "exceeds") {
          return effects.reserved.exceeds(decodeAmounts(data["right"]));
        }
        throw new RpcError("ValueError", "unknown amounts method");
      }
      case "amounts.parse":
        return Amounts.parse(data["value"] ?? null, String(data["field"]));
      case "amounts.parse_limits":
        return Amounts.parseLimits(data["value"] ?? null);
      case "lease.permits": {
        const leaseValue = isRecord(data["lease"]) ? data["lease"] : {};
        const lease = {
          lease_id: String(leaseValue["lease_id"] ?? ""),
          attempt_id: String(leaseValue["attempt_id"] ?? ""),
          effects: Array.isArray(leaseValue["effects"])
            ? (leaseValue["effects"] as unknown[]).map(String)
            : [],
          network: String(leaseValue["network"] ?? "none"),
          expires_at: Number(leaseValue["expires_at"] ?? 0.0),
        };
        return leasePermits(lease, String(data["effect"]), Number(data["now"]));
      }
      case "amounts.op": {
        const method = String(data["method"]);
        const left = decodeAmounts(data["left"]);
        const right = decodeAmounts(data["right"]);
        if (method === "plus") return left.plus(right);
        if (method === "minus") return left.minus(right);
        if (method === "exceeds") return left.exceeds(right);
        throw new RpcError("ValueError", "unknown amounts method");
      }
      case "law.stop":
        return stopDecision((isRecord(data["bounds"]) ? data["bounds"] : {}) as Bounds);
      case "intent_digest":
        return intentDigest(String(data["effect"]), data["payload"]);
      case "newevent.normalize":
        return normalizeNewEvent(data["event"] as NewEvent);
      case "authority.check": {
        const checked = validateAuthority(data["authority_id"], data["producers"]);
        return checked;
      }
      case "authority.decide": {
        const authority = new VerdictAuthority(
          String(data["authority_id"]),
          Array.isArray(data["producers"])
            ? (data["producers"] as unknown[]).map(String)
            : undefined,
        );
        const evidence = Array.isArray(data["evidence"])
          ? (data["evidence"] as unknown[]).map(wireToEvidence)
          : [];
        const observations = new Map<string, Observation>();
        if (isRecord(data["observations"])) {
          for (const [key, value] of Object.entries(data["observations"])) {
            observations.set(key, wireToObservation(value));
          }
        }
        return authority.decide(String(data["proposition"]), evidence, observations);
      }
      case "loop.create": {
        const log = this.requireLog(data);
        const effects = this.requireEffects(data);
        let authority: VerdictAuthority | null = null;
        if (isRecord(data["authority"])) {
          authority = new VerdictAuthority(
            String(data["authority"]["authority_id"]),
            Array.isArray(data["authority"]["producers"])
              ? (data["authority"]["producers"] as unknown[]).map(String)
              : undefined,
          );
        }
        const loop = new CoreLoop({
          log,
          effects,
          run_id: data["run_id"] === null || data["run_id"] === undefined
            ? null
            : String(data["run_id"]),
          authority,
          objective: data["objective"] === null || data["objective"] === undefined
            ? null
            : String(data["objective"]),
          lease_id: data["lease_id"] === null || data["lease_id"] === undefined
            ? null
            : String(data["lease_id"]),
          wall_time: data["wall_time"] === null || data["wall_time"] === undefined
            ? null
            : Number(data["wall_time"]),
          context_chars: data["context_chars"] === undefined
            ? 8000
            : Number(data["context_chars"]),
          max_consecutive_refusals: data["max_consecutive_refusals"] === undefined
            ? 0
            : Number(data["max_consecutive_refusals"]),
          started: Number(data["started"] ?? Date.now() / 1000),
        });
        const id = this.nextId++;
        this.loops.set(id, loop);
        return {loop_id: id};
      }
      case "loop.open": {
        const loop = this.requireLoop(data);
        const opened = loop.open(
          Number(data["now"]),
          data["effects_now"] === undefined ? undefined : Number(data["effects_now"]),
        );
        return opened;
      }
      case "loop.ingest": {
        const loop = this.requireLoop(data);
        const event = isRecord(data["event"]) ? data["event"] as RawEvent : {};
        const now = data["now"] === undefined ? Date.now() / 1000 : Number(data["now"]);
        return loop.ingest(event, now);
      }
      case "loop.decision": {
        const loop = this.requireLoop(data);
        const now = data["now"] === undefined ? Date.now() / 1000 : Number(data["now"]);
        return loop.decision(now, Boolean(data["cancelled"] ?? false));
      }
      case "loop.view":
        return this.requireLoop(data).view();
      case "loop.terminate":
        return this.requireLoop(data).terminate(String(data["reason"]));
      case "loop.operator_hint":
        this.requireLoop(data).operatorHint(String(data["text"]), String(data["hint_id"]));
        return null;
      case "loop.record_observation":
        this.requireLoop(data).recordObservation(
          String(data["observation_id"]),
          String(data["producer"]),
          String(data["kind"]),
          isRecord(data["payload"]) ? data["payload"] : {},
        );
        return null;
      case "loop.record_evidence":
        this.requireLoop(data).recordEvidence(
          String(data["evidence_id"]),
          String(data["proposition"]),
          Array.isArray(data["observations"])
            ? (data["observations"] as unknown[]).map(String)
            : [],
          String(data["producer"]),
          Boolean(data["supports"] ?? false),
        );
        return null;
      case "loop.record_verdict":
        this.requireLoop(data).recordVerdict(wireToVerdict(data["verdict"]));
        return null;
      case "loop.deliver_prepare":
        return this.requireLoop(data).deliverPrepare();
      case "loop.deliver_commit":
        this.requireLoop(data).deliverCommit(Number(data["revision"]));
        return null;
      case "view.method": {
        const view = wireToView(data["view"]);
        const method = String(data["method"]);
        if (method === "context") {
          const maxChars = data["max_chars"] === undefined
            ? 8000
            : Number(data["max_chars"]);
          return viewContext(view, maxChars);
        }
        if (method === "objective_closed") return objectiveClosed(view);
        if (method === "open_unknown") return openUnknown(view);
        if (method === "remaining_fraction") return remainingFraction(view);
        throw new RpcError("ValueError", "unknown view method");
      }
      case "trust_tier":
        return trustTier(String(data["kind"]));
      case "view.build": {
        const effects = this.requireEffects(data);
        const records = Array.isArray(data["records"])
          ? data["records"] as Event[]
          : [];
        const runId = typeof data["run_id"] === "string" ? data["run_id"] : undefined;
        return buildView(records, effects, runId);
      }
      case "content_hash": {
        const event = normalizeNewEvent(data["event"] as NewEvent);
        const payloadJson = canonicalJson(event.payload);
        return contentHashForPayload(event, String(data["event_id"]), payloadJson);
      }
      default:
        throw new RpcError("ValueError", `unknown operation: ${op}`);
    }
  }

  closeAll(): void {
    for (const log of this.logs.values()) {
      try { log.close(); } catch { /* already closed */ }
    }
    this.logs.clear();
  }

  private requireLog(data: Record<string, unknown>): EventLog {
    const log = this.logs.get(Number(data["log_id"]));
    if (!log) throw new RpcError("CoreError", "unknown log handle");
    return log;
  }

  private requireEffects(data: Record<string, unknown>): Effects {
    const effects = this.effects.get(Number(data["effects_id"]));
    if (!effects) throw new RpcError("CoreError", "unknown effects handle");
    return effects;
  }

  private requireLoop(data: Record<string, unknown>): CoreLoop {
    const loop = this.loops.get(Number(data["loop_id"]));
    if (!loop) throw new RpcError("CoreError", "unknown loop handle");
    return loop;
  }
}

export function encodeError(error: unknown): {name: string; message: string} {
  if (error instanceof RpcError) return {name: error.errorName, message: error.message};
  return asError(error);
}

export {decodeSpecial};
