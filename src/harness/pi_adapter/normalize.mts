import {pythonJsonErrorMessage} from "./jsonline.mts";
import type {Fields} from "./util.mts";
import {
  codePointLength,
  codePointSlice,
  fieldOrNull,
  getField,
  headTailClip,
  isRecord,
  pythonStr,
  pythonStrip,
  pyTruthy,
  sanitizeObservabilityData,
} from "./util.mts";

export const TOOL_OUTPUT_LIMIT = 8 * 1024;
export const MAX_REFUSAL_TEXT_CHARS = 4000;
export const REFUSAL_STOP_REASONS: ReadonlySet<string> = new Set([
  "content_filter",
  "content-filter",
  "refusal",
  "safety",
]);

const REFUSAL_PATTERNS: readonly RegExp[] = [
  /\bI (?:can't|cannot|can not|am unable to|'m unable to) (?:help|assist|provide|comply)\b(?! but\b)/i,
  /\bI (?:must|have to) decline\b/i,
  /\b(?:against|violates) my (?:safety )?(?:guidelines|policy|policies)\b/i,
  /抱歉[，,]?\s*(?:我)?(?:无法|不能)/,
  /无法(?:协助|提供|帮助|完成)/,
  /我不能(?:协助|提供|帮助)/,
];

export function toolOutputExcerpt(event: unknown, limit: number = TOOL_OUTPUT_LIMIT): string | null {
  if (!isRecord(event)) return null;
  const result = event["result"];
  if (!isRecord(result)) return null;
  const structured = result["structuredContent"];
  let text: unknown = isRecord(structured) ? structured["output"] : null;
  if (typeof text !== "string") {
    const content = result["content"];
    if (Array.isArray(content)) {
      const parts: string[] = [];
      for (const item of content) {
        if (isRecord(item) && typeof item["text"] === "string") {
          parts.push(item["text"]);
        }
      }
      text = parts.join("");
    }
  }
  if (typeof text !== "string" || text.length === 0) return null;
  const excerpt = headTailClip(text, limit);
  const sanitized = sanitizeObservabilityData({output: excerpt});
  const output = sanitized["output"];
  return typeof output === "string" ? output : null;
}

export function toolExitCode(event: unknown): number | null {
  if (!isRecord(event)) return null;
  const result = event["result"];
  const container = pyTruthy(result) ? result : {};
  if (!isRecord(container)) return null;
  const structured = container["structuredContent"];
  if (isRecord(structured)) {
    const code = structured["exit_code"];
    if (typeof code === "number" && Number.isInteger(code)) return code;
  }
  return null;
}

export function assistantText(message: unknown): string {
  if (!isRecord(message)) return "";
  const content = message["content"];
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const block of content) {
    if (
      isRecord(block) && block["type"] === "text" && typeof block["text"] === "string"
    ) {
      parts.push(block["text"]);
    }
  }
  return parts.join("");
}

export function assistantHasToolCall(message: unknown): boolean {
  if (!isRecord(message)) return false;
  const toolCalls = getField(message, "toolCalls", null);
  const calls = pyTruthy(toolCalls) ? toolCalls : message["tool_calls"];
  if (Array.isArray(calls) && calls.length > 0) return true;
  const content = message["content"];
  if (!Array.isArray(content)) return false;
  return content.some((block) => {
    if (!isRecord(block)) return false;
    const blockType = block["type"];
    return blockType === "toolCall" || blockType === "tool_call" || blockType === "tool_use";
  });
}

export function refusalSignal(message: unknown): [boolean, string | null] {
  if (!isRecord(message)) return [false, null];
  const stopReason = getField(message, "stopReason", null);
  const fallbackReason = getField(message, "stop_reason", null);
  const chosen = pyTruthy(stopReason) ? stopReason : fallbackReason;
  const normalizedStop = pythonStrip(pythonStr(pyTruthy(chosen) ? chosen : "")).toLowerCase();
  if (REFUSAL_STOP_REASONS.has(normalizedStop)) {
    return [true, `stop_reason:${normalizedStop}`];
  }
  if (assistantHasToolCall(message)) return [false, null];
  const text = assistantText(message);
  if (!text || codePointLength(text) > MAX_REFUSAL_TEXT_CHARS) return [false, null];
  if (REFUSAL_PATTERNS.some((pattern) => pattern.test(text))) return [true, "text_refusal"];
  return [false, null];
}

export interface NormalizeOptions {
  model: string | null;
  accountModel: boolean;
  now: number;
  toolStarted?: Fields;
}

export interface NormalizeResult {
  events: Array<[string, Fields]>;
  tool_started: Fields;
}

function telemetryError(message: string, line: string): Array<[string, Fields]> {
  return [
    [
      "agent.telemetry_error",
      {source: "pi", message, line: codePointSlice(line, 500)},
    ],
  ];
}

function modelField(message: Fields, model: string | null): unknown {
  return getField(message, "model", model);
}

export function normalizeLine(line: string, options: NormalizeOptions): NormalizeResult {
  let event: unknown;
  try {
    event = JSON.parse(line);
  } catch (error) {
    const fallback = error instanceof Error ? error.message : String(error);
    return {
      events: telemetryError(pythonJsonErrorMessage(line, fallback), line),
      tool_started: {...(options.toolStarted ?? {})},
    };
  }
  const started: Fields = {...(options.toolStarted ?? {})};
  if (!isRecord(event)) return {events: [], tool_started: started};

  const eventType = event["type"];
  if (eventType === "session") {
    return {
      events: [
        [
          "pi.session",
          {
            session_id: fieldOrNull(event, "id"),
            version: fieldOrNull(event, "version"),
            cwd: fieldOrNull(event, "cwd"),
          },
        ],
      ],
      tool_started: started,
    };
  }
  if (eventType === "agent_settled") {
    return {events: [["pi.agent_settled", {}]], tool_started: started};
  }
  if (eventType === "tool_execution_start") {
    const rawId = event["toolCallId"];
    const toolCallId = pyTruthy(rawId) ? pythonStr(rawId) : "";
    if (toolCallId) started[toolCallId] = options.now;
    return {
      events: [
        [
          "tool.call",
          {
            tool: getField(event, "toolName", "unknown"),
            tool_call_id: fieldOrNull(event, "toolCallId"),
            source: "pi",
          },
        ],
      ],
      tool_started: started,
    };
  }
  if (eventType === "tool_execution_end") {
    const rawId = event["toolCallId"];
    const toolCallId = pyTruthy(rawId) ? pythonStr(rawId) : "";
    const startTime = toolCallId && Object.prototype.hasOwnProperty.call(started, toolCallId)
      ? started[toolCallId]
      : null;
    if (toolCallId && Object.prototype.hasOwnProperty.call(started, toolCallId)) {
      delete started[toolCallId];
    }
    const isError = pyTruthy(getField(event, "isError", false));
    const durationMs = typeof startTime === "number"
      ? Math.trunc((options.now - startTime) * 1000)
      : null;
    return {
      events: [
        [
          "tool.result",
          {
            tool: getField(event, "toolName", "unknown"),
            tool_call_id: fieldOrNull(event, "toolCallId"),
            source: "pi",
            is_error: isError,
            duration_ms: durationMs,
            failure_class: isError ? "tool_error" : null,
            exit_code: toolExitCode(event),
            output_excerpt: toolOutputExcerpt(event),
          },
        ],
      ],
      tool_started: started,
    };
  }
  if (!pyTruthy(options.accountModel)) return {events: [], tool_started: started};
  if (eventType === "message_start") {
    const message = event["message"];
    if (isRecord(message) && message["role"] === "assistant") {
      return {
        events: [
          [
            "model.request",
            {
              source: "pi",
              provider: fieldOrNull(message, "provider"),
              model: modelField(message, options.model),
            },
          ],
        ],
        tool_started: started,
      };
    }
    return {events: [], tool_started: started};
  }
  if (eventType !== "message_end") return {events: [], tool_started: started};
  const message = event["message"];
  if (!isRecord(message) || message["role"] !== "assistant") {
    return {events: [], tool_started: started};
  }
  const usage = message["usage"];
  const [refused, refusalReason] = refusalSignal(message);
  const normalized: Array<[string, Fields]> = [
    [
      "model.response",
      {
        source: "pi",
        provider: fieldOrNull(message, "provider"),
        model: modelField(message, options.model),
        stop_reason: fieldOrNull(message, "stopReason"),
        refusal: refused,
        refusal_reason: refusalReason,
      },
    ],
  ];
  if (!isRecord(usage)) {
    normalized.push([
      "model.usage_missing",
      {
        source: "pi",
        provider: fieldOrNull(message, "provider"),
        model: modelField(message, options.model),
      },
    ]);
    return {events: normalized, tool_started: started};
  }
  const rawCost = usage["cost"];
  const cost: Fields = isRecord(rawCost) ? rawCost : {};
  normalized.push([
    "model.usage",
    {
      source: "pi",
      provider: fieldOrNull(message, "provider"),
      model: modelField(message, options.model),
      input_tokens: getField(usage, "input", 0),
      output_tokens: getField(usage, "output", 0),
      total_tokens: getField(usage, "totalTokens", 0),
      cache_read_tokens: getField(usage, "cacheRead", 0),
      cache_write_tokens: getField(usage, "cacheWrite", 0),
      reasoning_tokens: getField(usage, "reasoning", 0),
      cost_usd: getField(cost, "total", 0.0),
    },
  ]);
  return {events: normalized, tool_started: started};
}
