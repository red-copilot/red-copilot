import {
  MAX_TRACE_STRING_CHARS,
  buildEvent,
  headTailClip,
  redactString,
  sanitizeObservabilityData,
  serializeEvent,
} from "./logic.mts";
import type {BuildEventInput} from "./logic.mts";

export class RpcError extends Error {
  readonly errorName: string;

  constructor(name: string, message: string) {
    super(message);
    this.name = name;
    this.errorName = name;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export class RpcEngine {
  handle(op: string, args: unknown): unknown {
    const data = isRecord(args) ? args : {};
    const maxChars =
      typeof data["max_string_chars"] === "number"
        ? data["max_string_chars"]
        : MAX_TRACE_STRING_CHARS;
    switch (op) {
      case "ping":
        return {ok: true};
      case "head_tail_clip":
        return headTailClip(String(data["value"] ?? ""), Number(data["limit"] ?? 0));
      case "redact":
        return redactString(String(data["value"] ?? ""), maxChars);
      case "sanitize":
        return sanitizeObservabilityData(data["data"], maxChars);
      case "build_event":
        return buildEvent(data as BuildEventInput);
      case "serialize_event":
        return serializeEvent(data as BuildEventInput);
      default:
        throw new RpcError("ValueError", `unknown operation: ${op}`);
    }
  }
}

export function encodeError(error: unknown): {name: string; message: string} {
  if (error instanceof RpcError) return {name: error.errorName, message: error.message};
  if (error instanceof Error) return {name: error.name || "Error", message: error.message};
  return {name: "Error", message: String(error)};
}
