import {appendHintPlan, parseHintLines} from "./logic.mts";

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
    switch (op) {
      case "ping":
        return {ok: true};
      case "append_plan":
        return appendHintPlan({
          line_count: Number(data["line_count"] ?? 0),
          missing_trailing_newline: Boolean(data["missing_trailing_newline"] ?? false),
          text: String(data["text"] ?? ""),
          created_at: String(data["created_at"] ?? ""),
        });
      case "parse_lines":
        return parseHintLines({
          lines: Array.isArray(data["lines"])
            ? (data["lines"] as unknown[]).map(String)
            : [],
          start_line: Number(data["start_line"] ?? 0),
        });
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
