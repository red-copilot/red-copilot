export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function codePointLength(text: string): number {
  return Array.from(text).length;
}

export function sliceCodePoints(text: string, limit: number): string {
  if (limit <= 0) return "";
  const chars = Array.from(text);
  return chars.length <= limit ? text : chars.slice(0, limit).join("");
}

export function formatFixedZero(value: number): string {
  if (!Number.isFinite(value)) return String(value);
  if (Number.isInteger(value)) return String(value);
  const sign = value < 0 ? "-" : "";
  const absolute = Math.abs(value);
  const floor = Math.floor(absolute);
  const fraction = absolute - floor;
  if (fraction > 0.5) return sign + String(floor + 1);
  if (fraction < 0.5) return sign + String(floor);
  return sign + String(floor % 2 === 0 ? floor : floor + 1);
}

// Wire-model metadata for the Python compatibility adapter. Each field is
// [name, type_tag, constructor_default, wire_default]; "!" means required.
export const WIRE_SCHEMA: Record<string, unknown> = {
  Amounts: [["tokens", "float", 0.0, 0.0], ["model_calls", "float", 0.0, 0.0], ["tool_calls", "float", 0.0, 0.0], ["cost_usd", "float", 0.0, 0.0]],
  Lease: [["lease_id", "str", "!", "!"], ["attempt_id", "str", "!", "!"], ["effects", "str_set", "!", []], ["network", "str", "!", "none"], ["expires_at", "float", "!", 0.0]],
  Admission: [["allowed", "bool", "!", "!"], ["action_id", "optstr", "!", null], ["reason", "str", "!", ""], ["reserved", "amounts", "!", null]],
  ActionState: [["action_id", "str", "!", "!"], ["effect", "str", "!", "!"], ["digest", "str", "!", "!"], ["lease_id", "str", "!", "!"], ["attempt_id", "str", "!", ""], ["state", "str", "!", "!"], ["reserved", "amounts", "!", null], ["charged", "amounts", "!", null], ["severity", "optstr", "!", null], ["reason", "optstr", "!", null]],
  Bounds: [["remaining_budget_fraction", "float", 1.0, 1.0], ["deadline_exceeded", "bool", false, false], ["cancelled", "bool", false, false], ["objective_closed", "bool", false, false], ["unsafe_unknown", "bool", false, false], ["consecutive_refusals", "int", 0, 0], ["max_consecutive_refusals", "int", 0, 0]],
  Decision: [["action", "solver_action", "!", "!"], ["reason", "str", "!", "!"]],
  Claim: [["claim_id", "str", "!", ""], ["producer", "str", "!", ""], ["text", "str", "!", ""]],
  Observation: [["observation_id", "str", "!", ""], ["producer", "str", "!", ""], ["kind", "str", "!", ""], ["payload", "obs_payload", "!", {}]],
  Evidence: [["evidence_id", "str", "!", ""], ["proposition", "str", "!", ""], ["observations", "str_tuple", "!", []], ["producer", "str", "!", ""], ["supports", "bool", "!", false]],
  Verdict: [["verdict_id", "str", "!", ""], ["proposition", "str", "!", ""], ["status", "verdict_status", "!", "inconclusive"], ["evidence", "str_tuple", "!", []], ["authority", "str", "!", ""], ["reason", "str", "!", ""]],
  NewEvent: [["kind", "str", "!", "!"], ["producer", "str", "!", "!"], ["run_id", "str", "!", "!"], ["payload", "mapping", "!", "!"], ["attempt_id", "optstr", null, null], ["causation_id", "optstr", null, null], ["correlation_id", "optstr", null, null], ["event_id", "optstr", null, null], ["occurred_at", "optstr", null, null]],
  Event: [["seq", "int", "!", "!"], ["event_id", "str", "!", "!"], ["run_id", "str", "!", "!"], ["attempt_id", "optstr", "!", null], ["producer", "str", "!", "!"], ["trust_tier", "str", "!", "!"], ["kind", "str", "!", "!"], ["schema_version", "str", "!", "!"], ["occurred_at", "str", "!", "!"], ["causation_id", "optstr", "!", null], ["correlation_id", "optstr", "!", null], ["payload", "dict_any", "!", {}], ["content_hash", "str", "!", "!"], ["prev_hash", "str", "!", "!"], ["record_hash", "str", "!", "!"]],
  ObservationMessage: [["type", "str", "!", "!"], ["data", "dict_any", "!", "!"]],
  RunResult: [["run_id", "str", "!", "!"], ["reason", "str", "!", "!"], ["view", "raw", "!", "!"], ["processed_events", "int", "!", "!"], ["recovered_unknown", "str_tuple", "!", "!"]],
  RunView: [["run_id", "str", "!", "!"], ["claims", "claims", "!", []], ["observations", "observations", "!", []], ["evidence", "evidence", "!", []], ["verdict", "verdict_opt", "!", null], ["actions", "actions", "!", []], ["limits", "amounts", "!", null], ["reserved", "amounts", "!", null], ["charged", "amounts", "!", null], ["terminal_reason", "optstr", "!", null], ["event_count", "int", "!", 0]],
};
