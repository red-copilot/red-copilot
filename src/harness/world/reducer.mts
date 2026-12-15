import {isAgentActor, isRecord} from "./util.mts";
import type {Fields} from "./util.mts";

function fail(message: string): never {
  const error = new Error(message);
  error.name = "ValueError";
  throw error;
}

function epistemicStatus(actor: string, declared: unknown): string {
  if (isAgentActor(actor)) return "claim";
  if (actor.startsWith("benchmark:") || actor === "grader" || actor === "verifier") return "evidence";
  if (actor === "harness" && (declared === "evidence" || declared === "verified")) {
    return String(declared);
  }
  return "unclassified";
}


const RECORD_FIELDS: Record<string, Array<[string, unknown]>> = {
  entity: [["id", undefined], ["type", undefined], ["attributes", {}]],
  relation: [["id", undefined], ["source", undefined], ["target", undefined], ["type", undefined], ["attributes", {}]],
  observation: [["id", undefined], ["type", undefined], ["content", {}], ["confidence", null], ["source", null]],
  artifact: [["id", undefined], ["type", undefined], ["uri", null], ["attributes", {}]],
  capability: [["id", undefined], ["type", undefined], ["subject", null], ["scope", null], ["attributes", {}]],
  hypothesis: [["id", undefined], ["statement", undefined], ["confidence", undefined], ["status", "open"], ["blocked_by", []], ["attributes", {}]],
  goal: [["id", undefined], ["description", undefined], ["status", "pending"], ["priority", 0.5], ["parent_id", null], ["attributes", {}]],
  action: [["id", undefined], ["type", undefined], ["status", "unknown"], ["target", null], ["attributes", {}]],
  constraint: [["id", undefined], ["type", undefined], ["description", undefined], ["status", "active"], ["scope", null], ["attributes", {}]],
  failure: [["id", undefined], ["type", undefined], ["message", undefined], ["action_id", null], ["recoverable", null], ["attributes", {}]],
};

function cloneDefault(value: unknown): unknown {
  if (Array.isArray(value)) return [...value];
  if (isRecord(value)) return {...value};
  return value;
}

/** Apply the Pydantic model defaults/field set used by the Python schema. */
export function normalizeRecord(kind: string, object: Fields): Fields {
  const sourceProvenance = isRecord(object["provenance"]) ? object["provenance"] : {};
  const provenance: Fields = {
    actor: sourceProvenance["actor"] ?? null,
    source: sourceProvenance["source"] ?? null,
    event_id: sourceProvenance["event_id"] ?? null,
    source_event_id: sourceProvenance["source_event_id"] ?? null,
    epistemic_status: sourceProvenance["epistemic_status"] ?? "unclassified",
  };
  const result: Fields = {
    provenance,
    observed_at: object["observed_at"] ?? null,
    valid_from: object["valid_from"] ?? null,
    expires_at: object["expires_at"] ?? null,
    supersedes: Array.isArray(object["supersedes"]) ? [...object["supersedes"]] : [],
    contradicts: Array.isArray(object["contradicts"]) ? [...object["contradicts"]] : [],
  };
  for (const [field, fallback] of RECORD_FIELDS[kind] ?? []) {
    if (Object.prototype.hasOwnProperty.call(object, field) && object[field] !== undefined) {
      result[field] = object[field];
    } else if (fallback !== undefined) {
      result[field] = cloneDefault(fallback);
    } else {
      result[field] = null;
    }
  }
  return result;
}

/** Pure World reducer: one event reduces to the object change it publishes. */
export function reduceEvent(event: Fields): {kind: string; op: string; object: Fields} {
  const kind = String(event["kind"] ?? "");
  if (!(kind in COLLECTION_KINDS)) fail("unknown world object kind");
  const raw = event["object"];
  if (!isRecord(raw)) fail("world events require object.id");
  const objectId = raw["id"];
  if (typeof objectId !== "string" || !objectId || (objectId as string).length === 0) {
    fail("world events require object.id");
  }
  const op = String(event["op"] ?? "upsert");
  if (op === "remove") return {kind, op, object: {id: objectId}};
  const payload: Fields = {...raw};
  const provenance: Fields = isRecord(payload["provenance"]) ? {...payload["provenance"]} : {};
  const actor = typeof event["actor"] === "string" ? event["actor"] : "harness";
  provenance["actor"] = actor;
  provenance["event_id"] = event["id"] ?? null;
  if (typeof event["source_event_id"] === "string") {
    provenance["source_event_id"] = event["source_event_id"];
  }
  provenance["epistemic_status"] = epistemicStatus(actor, provenance["epistemic_status"]);
  payload["provenance"] = provenance;
  return {kind, op, object: normalizeRecord(kind, payload)};
}

const COLLECTION_KINDS: Record<string, string> = {
  entity: "entities",
  relation: "relations",
  observation: "observations",
  artifact: "artifacts",
  capability: "capabilities",
  hypothesis: "hypotheses",
  goal: "goals",
  action: "actions",
  constraint: "constraints",
  failure: "failures",
};
