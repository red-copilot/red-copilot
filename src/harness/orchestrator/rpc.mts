import * as logic from "./logic.mts";
import type {Fields} from "./logic.mts";

class RpcError extends Error {
  readonly errorName: string;
  constructor(name: string, message: string) {
    super(message);
    this.name = name;
    this.errorName = name;
  }
}

function isRecord(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export class RpcEngine {
  handle(op: string, args: unknown): unknown {
    const data: Fields = isRecord(args) ? args : {};
    switch (op) {
      case "ping":
        return {ok: true};
      case "budgets.remaining":
        return logic.remainingBudget(data);
      case "result.base":
        return logic.baseResult(data);
      case "trace.events":
        return logic.traceEvents(data);
      case "trace.start_event":
        return logic.startEvent(data);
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
