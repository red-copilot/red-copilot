import {randomUUID} from "node:crypto";

export class PyValueError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ValueError";
  }
}

export interface EventPayload {
  type: string;
  data: Record<string, unknown>;
}

export interface FailurePlan {
  ok: false;
  event: EventPayload;
  status_code: number;
  detail: string;
}

export interface Pricing {
  input: number;
  output: number;
}

export interface PathPlan {
  ok: true;
  root: string;
  relative: string[];
}

export interface PathErrorPlan {
  ok: false;
  status_code: number;
  detail: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const PY_SPACE = "\\t\\n\\x0b\\x0c\\r\\x1c-\\x20\\x85\\xa0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
const PY_STRIP = new RegExp(`^[${PY_SPACE}]+|[${PY_SPACE}]+$`, "g");

function pyStrip(value: string): string {
  return value.replace(PY_STRIP, "");
}

export function pricingCost(inputTokens: number, outputTokens: number, pricing: Pricing): number {
  return (inputTokens * pricing.input + outputTokens * pricing.output) / 1_000_000;
}

export function usageValues(usage: Record<string, unknown>): [number, number, number] {
  const rawInput = Object.hasOwn(usage, "prompt_tokens")
    ? usage["prompt_tokens"]
    : Object.hasOwn(usage, "input_tokens")
      ? usage["input_tokens"]
      : 0;
  const rawOutput = Object.hasOwn(usage, "completion_tokens")
    ? usage["completion_tokens"]
    : Object.hasOwn(usage, "output_tokens")
      ? usage["output_tokens"]
      : 0;
  const inputTokens = rawInput === null || rawInput === undefined ? 0 : rawInput;
  const outputTokens = rawOutput === null || rawOutput === undefined ? 0 : rawOutput;
  if (
    typeof inputTokens !== "number" || !Number.isInteger(inputTokens) || inputTokens < 0 ||
    typeof outputTokens !== "number" || !Number.isInteger(outputTokens) || outputTokens < 0
  ) {
    throw new PyValueError("upstream token counters are invalid");
  }
  const rawTotal = usage["total_tokens"];
  if (
    rawTotal !== null && rawTotal !== undefined &&
    (typeof rawTotal !== "number" || !Number.isInteger(rawTotal) || rawTotal < 0)
  ) {
    throw new PyValueError("upstream total token counter is invalid");
  }
  const totalTokens = Math.max(
    inputTokens + outputTokens,
    rawTotal === null || rawTotal === undefined ? inputTokens + outputTokens : rawTotal,
  );
  return [inputTokens, outputTokens, Math.max(totalTokens, inputTokens + outputTokens)];
}

export function usageEvent(input: {
  model: string;
  usage: Record<string, unknown>;
  pricing: Pricing;
}): EventPayload {
  try {
    const values = usageValues(input.usage);
    return {
      type: "model.usage",
      data: {
        model: input.model,
        input_tokens: values[0],
        output_tokens: values[1],
        total_tokens: values[2],
        cost_usd: pricingCost(values[0], values[1], input.pricing),
      },
    };
  } catch (error) {
    if (error instanceof PyValueError) {
      return {
        type: "model.usage_missing",
        data: {model: input.model, reason: "invalid_usage"},
      };
    }
    throw error;
  }
}

export function usageMissing(model: string, stream: boolean): EventPayload {
  return {type: "model.usage_missing", data: {model, stream}};
}

export function streamUsage(line: string): Record<string, unknown> | null {
  if (!line.startsWith("data:")) return null;
  const data = pyStrip(line.slice(5));
  if (!data || data === "[DONE]") return null;
  let payload: unknown;
  try {
    payload = JSON.parse(data);
  } catch {
    return null;
  }
  if (!isRecord(payload)) return null;
  const usage = payload["usage"];
  return isRecord(usage) ? usage : null;
}

function appendUsageEvents(
  line: string,
  model: string,
  pricing: Pricing,
  events: EventPayload[],
): boolean {
  const usage = streamUsage(line);
  if (usage === null) return false;
  events.push(usageEvent({model, usage, pricing}));
  return true;
}

export function streamChunk(input: {
  buffered: string;
  chunk: string;
  model: string;
  pricing: Pricing;
}): {buffered: string; events: EventPayload[]; saw_usage: boolean} {
  let buffered = input.buffered + input.chunk;
  const events: EventPayload[] = [];
  let sawUsage = false;
  let index = buffered.indexOf("\n");
  while (index !== -1) {
    const line = buffered.slice(0, index).replace(/\r+$/, "");
    buffered = buffered.slice(index + 1);
    sawUsage = appendUsageEvents(line, input.model, input.pricing, events) || sawUsage;
    index = buffered.indexOf("\n");
  }
  return {buffered, events, saw_usage: sawUsage};
}

export function streamFlush(input: {
  buffered: string;
  model: string;
  pricing: Pricing;
}): {events: EventPayload[]; saw_usage: boolean} {
  const events: EventPayload[] = [];
  const sawUsage = input.buffered.length > 0 &&
    appendUsageEvents(input.buffered.replace(/\r+$/, ""), input.model, input.pricing, events);
  return {events, saw_usage: sawUsage};
}

export function streamFinalize(input: {
  model: string;
  status_code: number;
  complete: boolean;
  usage_seen: boolean;
}): EventPayload[] {
  const events: EventPayload[] = [
    {
      type: "model.response",
      data: {model: input.model, status_code: input.status_code, complete: input.complete},
    },
  ];
  if (!input.usage_seen) {
    events.push({type: "model.usage_missing", data: {model: input.model, stream: true}});
  }
  return events;
}

export function upstreamUrl(base: string, path: string): string {
  const normalized = base.replace(/\/+$/, "");
  if (normalized.endsWith("/v1")) {
    return normalized + path.replace(/^\/v1/, "");
  }
  return normalized + path;
}

export function streamOptions(options: unknown): Record<string, unknown> {
  const base = isRecord(options) ? options : {};
  return {...base, include_usage: true};
}

export function modelRequestEvent(model: string, stream: boolean): EventPayload {
  return {
    type: "model.request",
    data: {model, endpoint: "/v1/chat/completions", stream},
  };
}

export function upstreamHeaders(apiKey: string | null): Record<string, string> {
  const headers: Record<string, string> = {"content-type": "application/json"};
  if (apiKey) headers["authorization"] = `Bearer ${apiKey}`;
  return headers;
}

export function connectRetryPlan(model: string): {event: EventPayload; delay: number} {
  return {
    event: {
      type: "model.upstream_retry",
      data: {model, stage: "connect", attempt: 2},
    },
    delay: 0.25,
  };
}

export function upstreamErrorPlan(input: {
  model: string;
  stage: string;
  error_type: string;
  status_code: number;
}): {
  log: string;
  event: EventPayload;
  response: {status_code: number; content: Record<string, unknown>};
  disconnect_line: string;
} {
  return {
    log: `gateway upstream error stage=${input.stage} model=${input.model} error_type=${input.error_type}`,
    event: {
      type: "model.upstream_error",
      data: {
        model: input.model,
        stage: input.stage,
        status_code: input.status_code,
        error_type: input.error_type,
      },
    },
    response: {
      status_code: 502,
      content: {error: {message: "model upstream unavailable"}},
    },
    disconnect_line: 'data: {"error":{"message":"model upstream disconnected"}}\n\n',
  };
}

export function modelResponseEvent(model: string, statusCode: number): EventPayload {
  return {type: "model.response", data: {model, status_code: statusCode}};
}

export function nonJsonError(): Record<string, unknown> {
  return {error: {message: "upstream returned non-JSON response"}};
}

function purePosix(raw: string): {root: string; parts: string[]} {
  let value = raw;
  let root = "";
  if (value.startsWith("/")) {
    let index = 0;
    while (index < value.length && value[index] === "/") index += 1;
    root = index === 2 ? "//" : "/";
    value = value.slice(index);
  }
  const parts: string[] = [];
  for (const part of value.split("/")) {
    if (part === "" || part === ".") continue;
    parts.push(part);
  }
  return {root, parts};
}

function hasPrefix(parts: readonly string[], prefix: readonly string[]): boolean {
  if (prefix.length > parts.length) return false;
  for (let index = 0; index < prefix.length; index += 1) {
    if (parts[index] !== prefix[index]) return false;
  }
  return true;
}

export function resolveReadPath(
  raw: string,
  roots: readonly string[],
): PathPlan | PathErrorPlan {
  const path = purePosix(raw);
  if (path.root !== "") {
    for (let index = 0; index < roots.length; index += 1) {
      const rootString = roots[index] ?? "";
      const root = purePosix(rootString);
      if (root.root !== path.root) continue;
      if (!hasPrefix(path.parts, root.parts)) continue;
      const relative = path.parts.slice(root.parts.length);
      if (relative.length > 0 && !relative.includes("..")) {
        return {ok: true, root: rootString, relative};
      }
    }
    return {ok: false, status_code: 403, detail: "path is outside allowed read roots"};
  }
  if (path.parts.length === 0 || path.parts.includes("..")) {
    return {ok: false, status_code: 403, detail: "path traversal is not allowed"};
  }
  return {ok: true, root: roots[0] ?? "", relative: path.parts};
}

export function resolveWritePath(raw: string, workspace: string): PathPlan | PathErrorPlan {
  const path = purePosix(raw);
  const root = purePosix(workspace);
  let relative: string[];
  if (path.root !== "") {
    if (path.root !== root.root || !hasPrefix(path.parts, root.parts)) {
      return {ok: false, status_code: 403, detail: "path is outside writable workspace"};
    }
    relative = path.parts.slice(root.parts.length);
  } else {
    relative = path.parts;
  }
  if (relative.length === 0 || relative.includes("..")) {
    return {ok: false, status_code: 403, detail: "path traversal is not allowed"};
  }
  return {ok: true, root: workspace, relative};
}

export function fileReadPrepare(input: {
  path: string;
  roots: readonly string[];
}): PathPlan | PathErrorPlan {
  if (input.path === "") {
    return {ok: false, status_code: 400, detail: "file.read requires path"};
  }
  return resolveReadPath(input.path, input.roots);
}

export function fileWritePrepare(input: {
  path: string;
  content_bytes: number;
  max_bytes: number;
  workspace: string;
}):
  | {ok: true; root: string; relative: string[]; bytes_written: number}
  | PathErrorPlan {
  if (input.path === "") {
    return {ok: false, status_code: 400, detail: "file.write requires path"};
  }
  if (input.content_bytes > input.max_bytes) {
    return {ok: false, status_code: 413, detail: "file.write payload too large"};
  }
  const resolved = resolveWritePath(input.path, input.workspace);
  if (!resolved.ok) return resolved;
  return {
    ok: true,
    root: resolved.root,
    relative: resolved.relative,
    bytes_written: input.content_bytes,
  };
}

export function validateAdapterNames(names: readonly (string | null)[]): void {
  const seen = new Set<string>();
  for (const name of names) {
    if (typeof name !== "string" || name.length === 0) {
      throw new PyValueError("tool adapter must declare a non-empty tool_name");
    }
    if (name === "file.read" || name === "file.write" || seen.has(name)) {
      throw new PyValueError(`duplicate or reserved tool adapter name: ${name}`);
    }
    seen.add(name);
  }
}

export function toolPrecheck(input: {
  tool: string;
  tool_call_id: string | null;
  policy_allowed: boolean;
  is_adapter: boolean;
}):
  | FailurePlan
  | {ok: true; call_id: string; start_event: EventPayload} {
  if (!input.policy_allowed) {
    return {
      ok: false,
      event: {
        type: "tool.denied",
        data: {tool: input.tool, tool_call_id: input.tool_call_id},
      },
      status_code: 403,
      detail: `tool denied: ${input.tool}`,
    };
  }
  if (input.is_adapter && input.tool_call_id === null) {
    return {
      ok: false,
      event: {
        type: "tool.denied",
        data: {tool: input.tool, failure_class: "tool_call_id_required"},
      },
      status_code: 400,
      detail: "registered tools require tool_call_id",
    };
  }
  const callId = input.tool_call_id ?? `tool_${randomUUID().replace(/-/g, "")}`;
  return {
    ok: true,
    call_id: callId,
    start_event: {type: "tool.call", data: {tool: input.tool, tool_call_id: callId}},
  };
}

export function toolDenial(input: {
  reason: string;
  tool: string;
  call_id: string;
}): FailurePlan {
  if (input.reason === "duplicate_tool_call_id") {
    return {
      ok: false,
      event: {
        type: "tool.denied",
        data: {
          tool: input.tool,
          tool_call_id: input.call_id,
          failure_class: "duplicate_tool_call_id",
        },
      },
      status_code: 409,
      detail: "tool call ID was already used",
    };
  }
  throw new PyValueError(`unknown tool denial reason: ${input.reason}`);
}

export function toolFailure(kind: string, input: {
  tool: string;
  call_id: string;
  elapsed_ms: number;
  error_type?: string | null;
  status_code?: number | null;
}): FailurePlan | {ok: false; event: EventPayload; status_code: null; detail: null} {
  const base = {tool: input.tool, tool_call_id: input.call_id, ok: false, is_error: true};
  const failureEvent = (
    executionStatus: string,
    failureClass: string,
    extra: Record<string, unknown> = {},
  ): EventPayload => ({
    type: "tool.result",
    data: {
      ...base,
      execution_status: executionStatus,
      failure_class: failureClass,
      duration_ms: input.elapsed_ms,
      ...extra,
    },
  });
  switch (kind) {
    case "cancelled":
      return {
        ok: false,
        event: failureEvent("unknown", "cancelled"),
        status_code: null,
        detail: null,
      };
    case "http_error":
      return {
        ok: false,
        event: failureEvent("failed", "tool_http_error", {status_code: input.status_code}),
        status_code: null,
        detail: null,
      };
    case "adapter_denied":
      return {
        ok: false,
        event: failureEvent("failed", "adapter_denied"),
        status_code: 403,
        detail: "tool adapter denied the request",
      };
    case "invalid_tool_arguments":
      return {
        ok: false,
        event: failureEvent("failed", "invalid_tool_arguments"),
        status_code: 400,
        detail: "tool arguments are invalid",
      };
    case "filesystem_error":
      return {
        ok: false,
        event: failureEvent("failed", String(input.error_type ?? "")),
        status_code: 400,
        detail: "filesystem tool failed",
      };
    case "adapter_failure":
      return {
        ok: false,
        event: failureEvent("unknown", String(input.error_type ?? "")),
        status_code: 502,
        detail: "tool adapter failed",
      };
    case "output_not_serializable":
      return {
        ok: false,
        event: failureEvent("unknown", "output_not_serializable"),
        status_code: 500,
        detail: "tool returned non-JSON output",
      };
    case "output_limit":
      return {
        ok: false,
        event: failureEvent("unknown", "output_limit"),
        status_code: 413,
        detail: "tool output exceeds configured limit",
      };
    case "evidence_ref_limit":
      return {
        ok: false,
        event: failureEvent("unknown", "evidence_ref_limit"),
        status_code: 413,
        detail: "too many tool evidence references",
      };
    default:
      throw new PyValueError(`unknown tool failure kind: ${kind}`);
  }
}

export function toolSuccess(input: {
  tool: string;
  call_id: string;
  elapsed_ms: number;
  result_bytes: number;
  max_output_bytes: number;
  evidence_refs: unknown[];
  metadata: Record<string, unknown>;
}):
  | {
    ok: true;
    event: EventPayload;
    execution: {
      status: string;
      duration_ms: number;
      metadata: Record<string, unknown>;
    };
  }
  | FailurePlan {
  if (input.result_bytes > input.max_output_bytes) {
    const plan = toolFailure("output_limit", {
      tool: input.tool,
      call_id: input.call_id,
      elapsed_ms: input.elapsed_ms,
    }) as FailurePlan;
    return {ok: false, event: plan.event, status_code: plan.status_code, detail: plan.detail};
  }
  if (input.evidence_refs.length > 100) {
    const plan = toolFailure("evidence_ref_limit", {
      tool: input.tool,
      call_id: input.call_id,
      elapsed_ms: input.elapsed_ms,
    }) as FailurePlan;
    return {ok: false, event: plan.event, status_code: plan.status_code, detail: plan.detail};
  }
  return {
    ok: true,
    event: {
      type: "tool.result",
      data: {
        tool: input.tool,
        tool_call_id: input.call_id,
        ok: true,
        is_error: false,
        execution_status: "succeeded",
        duration_ms: input.elapsed_ms,
        evidence_refs: input.evidence_refs,
        execution_metadata: input.metadata,
      },
    },
    execution: {
      status: "succeeded",
      duration_ms: input.elapsed_ms,
      metadata: input.metadata,
    },
  };
}
