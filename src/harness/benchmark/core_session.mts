import {intentDigest} from "../core/effect.mts";

export const TOOL_EFFECT = "tool";
export const TURN_BOUNDARY = "agent.settled";

export interface CoreEvent {
  type: string;
  data: Record<string, unknown>;
  event_id: string | null;
}

type Fields = Record<string, unknown>;

function isRecord(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isUsableNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

export function toolPayload(toolCallId: string, tool: unknown): Fields {
  return {tool: tool || "unknown", tool_call_id: toolCallId};
}

export function toolActionId(toolCallId: string, tool: unknown): string {
  return `act_${intentDigest(TOOL_EFFECT, toolPayload(toolCallId, tool)).slice(0, 20)}`;
}

function usage(data: Fields): Fields {
  const tokens = isUsableNumber(data["total_tokens"]) ? data["total_tokens"] : 0;
  const cost = isUsableNumber(data["cost_usd"]) ? data["cost_usd"] : 0.0;
  return {tokens: Number(tokens), model_calls: 1.0, cost_usd: Number(cost)};
}

export interface RawAgentEvent {
  type: unknown;
  data: unknown;
  event_id?: unknown;
}

export function translate(event: RawAgentEvent): CoreEvent | null {
  const eventType = String(event.type ?? "");
  const data = event.data;
  if (!eventType || !isRecord(data)) return null;
  const eventId = typeof event.event_id === "string" ? event.event_id : null;
  const payload: Fields = {...data};

  if (eventType === "tool.call") {
    const toolCallId = payload["tool_call_id"];
    if (typeof toolCallId !== "string" || !toolCallId) return null;
    return {
      type: "action.intent",
      data: {
        effect: TOOL_EFFECT,
        payload: toolPayload(toolCallId, payload["tool"]),
        requested: {tool_calls: 1},
      },
      event_id: eventId,
    };
  }

  if (eventType === "tool.result") {
    const toolCallId = payload["tool_call_id"];
    if (typeof toolCallId !== "string" || !toolCallId) return null;
    const result: Fields = {
      action_id: toolActionId(toolCallId, payload["tool"]),
      actual: {tool_calls: 1},
    };
    if (payload["timed_out"] || payload["unknown"]) {
      result["error"] = String(payload["failure_class"] || "no_result");
      if (payload["severity"] === "benign" || payload["severity"] === "unsafe") {
        result["severity"] = payload["severity"];
      }
    }
    return {type: "tool.result", data: result, event_id: eventId};
  }

  if (eventType === "model.usage") {
    return {type: "model.usage", data: usage(payload), event_id: eventId};
  }

  if (eventType === "model.response" && payload["refusal"] === true) {
    return {
      type: "provider.refusal",
      data: {reason: payload["refusal_reason"] ?? null},
      event_id: eventId,
    };
  }

  if (eventType === "pi.agent_settled" || eventType === "agent.settled") {
    return {type: TURN_BOUNDARY, data: {}, event_id: eventId};
  }

  return {type: eventType, data: payload, event_id: eventId};
}

export function coreLimits(budgets: Fields | null): Record<string, number> {
  const limits: Record<string, number> = {};
  const mapping: Array<[string, string]> = [
    ["max_tokens", "tokens"],
    ["max_model_calls", "model_calls"],
    ["max_tool_calls", "tool_calls"],
    ["max_cost_usd", "cost_usd"],
  ];
  for (const [field, dimension] of mapping) {
    const value = budgets?.[field];
    if (value !== null && value !== undefined) limits[dimension] = Number(value);
  }
  return limits;
}
