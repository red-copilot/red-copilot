import {randomUUID} from "node:crypto";
import {extractFacts} from "../extract/logic.mts";

export type Fields = Record<string, unknown>;

export interface Mutation {
  kind: string;
  object: Fields;
  actor: string;
}

export interface AciPlan {
  ok: boolean;
  mutations: Mutation[];
  progress: Fields | null;
  message?: string;
}

export interface AciPlanInput {
  event?: unknown;
  payload?: unknown;
  actor?: unknown;
  action_intent?: unknown;
}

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

function truthy(value: unknown): boolean {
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

function newId(prefix: string): string {
  return `${prefix}_${randomUUID().replaceAll("-", "")}`;
}

function textOr(data: Fields, key: string, fallback: string): string {
  const value = fieldOrNull(data, key);
  return truthy(value) ? pyStr(value) : fallback;
}

function fail(message: string): AciPlan {
  return {ok: false, mutations: [], progress: null, message};
}

function planWorldEvent(
  eventType: string,
  payload: Fields,
  actor: string,
): AciPlan {
  if (eventType === "world.observe") {
    const id = truthy(payload["id"]) ? pyStr(payload["id"]) : newId("obs");
    const mutation: Mutation = {
      kind: "observation",
      actor,
      object: {
        id,
        type: payload["type"],
        content: payload["content"],
        confidence: payload["confidence"],
        source: payload["source"],
      },
    };
    const summary = payload["summary"];
    return {
      ok: true,
      mutations: [mutation],
      progress:
        typeof summary === "string" && summary
          ? {actual_observation: summary}
          : null,
    };
  }
  if (eventType === "world.hypothesis") {
    const id = truthy(payload["id"]) ? pyStr(payload["id"]) : newId("hyp");
    return {
      ok: true,
      mutations: [
        {
          kind: "hypothesis",
          actor,
          object: {
            id,
            statement: payload["statement"],
            confidence: payload["confidence"],
            status: payload["status"],
            blocked_by: payload["blocked_by"],
            attributes: payload["attributes"],
          },
        },
      ],
      progress: null,
    };
  }
  if (eventType === "world.capability") {
    const id = truthy(payload["id"]) ? pyStr(payload["id"]) : newId("cap");
    return {
      ok: true,
      mutations: [
        {
          kind: "capability",
          actor,
          object: {
            id,
            type: payload["type"],
            subject: payload["subject"],
            scope: payload["scope"],
            attributes: payload["attributes"],
          },
        },
      ],
      progress: null,
    };
  }
  if (eventType === "world.artifact") {
    const id = truthy(payload["id"]) ? pyStr(payload["id"]) : newId("artifact");
    return {
      ok: true,
      mutations: [
        {
          kind: "artifact",
          actor,
          object: {
            id,
            type: payload["type"],
            uri: payload["uri"],
            attributes: payload["attributes"],
          },
        },
      ],
      progress: null,
    };
  }
  const id = truthy(payload["id"]) ? pyStr(payload["id"]) : newId("failure");
  return {
    ok: true,
    mutations: [
      {
        kind: "failure",
        actor,
        object: {
          id,
          type: payload["type"],
          message: payload["message"],
          action_id: payload["action_id"],
          recoverable: payload["recoverable"],
          attributes: payload["attributes"],
        },
      },
    ],
    progress: null,
  };
}

function planToolCall(data: Fields, actor: string, actionIntent: unknown): AciPlan {
  const callId = textOr(data, "tool_call_id", newId("tool"));
  const tool = textOr(data, "tool", "tool");
  const intent = isRecord(actionIntent) ? actionIntent : null;
  return {
    ok: true,
    mutations: [
      {
        kind: "action",
        actor,
        object: {
          id: `action:${callId}`,
          type: tool,
          status: "running",
          attributes: {
            tool_call_id: callId,
            intent_action_id: intent === null ? null : fieldOrNull(intent, "action_id"),
            skill_id: intent === null ? null : fieldOrNull(intent, "skill_id"),
          },
        },
      },
    ],
    progress: null,
  };
}

function planToolResult(data: Fields, actor: string, actionIntent: unknown): AciPlan {
  const callId = textOr(data, "tool_call_id", newId("tool"));
  const tool = textOr(data, "tool", "tool");
  const failed = truthy(fieldOrNull(data, "is_error") ?? false);
  const status = failed ? "failed" : "succeeded";
  const skillId = isRecord(actionIntent) ? fieldOrNull(actionIntent, "skill_id") : null;
  const durationMs = fieldOrNull(data, "duration_ms");
  const failureClass = fieldOrNull(data, "failure_class");
  const mutations: Mutation[] = [
    {
      kind: "action",
      actor,
      object: {
        id: `action:${callId}`,
        type: tool,
        status,
        attributes: {
          tool_call_id: callId,
          duration_ms: durationMs,
          failure_class: failureClass,
          skill_id: skillId,
        },
      },
    },
    {
      kind: "observation",
      actor: "harness",
      object: {
        id: `obs:tool:${callId}`,
        type: "tool.execution",
        content: {
          tool: fieldOrNull(data, "tool"),
          tool_call_id: callId,
          status,
          duration_ms: durationMs,
          failure_class: failureClass,
        },
        confidence: 1.0,
        source: "harness.tool",
        provenance: {
          source: "harness.tool",
          epistemic_status: "evidence",
        },
      },
    },
  ];
  const facts = extractFacts({output_excerpt: fieldOrNull(data, "output_excerpt")});
  for (const fact of facts) {
    mutations.push({
      kind: "observation",
      actor: "harness",
      object: {
        id: fact.id,
        type: fact.type,
        content: fact.content,
        confidence: 1.0,
        source: "harness.extract",
        provenance: {
          source: "harness.extract",
          epistemic_status: "evidence",
        },
      },
    });
  }
  return {ok: true, mutations, progress: null};
}

export function planAciEvent(input: AciPlanInput): AciPlan {
  const event: Fields = isRecord(input.event) ? input.event : {};
  const eventType = typeof event["type"] === "string" ? event["type"] : "";
  const data: Fields = isRecord(event["data"]) ? event["data"] : {};
  const actor = typeof input.actor === "string" ? input.actor : "harness";
  const actionIntent = input.action_intent ?? null;
  if (
    eventType === "world.observe" ||
    eventType === "world.hypothesis" ||
    eventType === "world.capability" ||
    eventType === "world.artifact" ||
    eventType === "world.failure"
  ) {
    if (!isRecord(input.payload)) return fail("typed payload is missing");
    return planWorldEvent(eventType, input.payload, actor);
  }
  if (eventType === "tool.call") return planToolCall(data, actor, actionIntent);
  if (eventType === "tool.result") return planToolResult(data, actor, actionIntent);
  return {ok: true, mutations: [], progress: null};
}
