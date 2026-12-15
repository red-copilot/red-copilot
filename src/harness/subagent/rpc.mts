import {assistantText, finalizeText, stubTask, validateSpec} from "./logic.mts";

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

function nullableString(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

export class RpcEngine {
  handle(op: string, args: unknown): unknown {
    const data = isRecord(args) ? args : {};
    switch (op) {
      case "ping":
        return {ok: true};
      case "assistant_text":
        return assistantText(String(data["stdout"] ?? ""));
      case "validate_spec":
        return validateSpec({
          has_pi: Boolean(data["has_pi"] ?? false),
          image: nullableString(data["image"]),
        });
      case "stub_task":
        return stubTask({
          prompt: String(data["prompt"] ?? ""),
          objective: String(data["objective"] ?? ""),
          timeout: Number(data["timeout"] ?? 0),
        });
      case "finalize_text":
        return finalizeText({
          text: String(data["text"] ?? ""),
          timed_out: Boolean(data["timed_out"] ?? false),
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
