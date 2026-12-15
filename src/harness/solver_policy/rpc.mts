import {decideSolverAction} from "./logic.mts";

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

function decodeSpecial(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(decodeSpecial);
  if (isRecord(value)) {
    const keys = Object.keys(value);
    if (keys.length === 1 && keys[0] === "$float") {
      const tag = value["$float"];
      if (tag === "nan") return Number.NaN;
      if (tag === "inf") return Number.POSITIVE_INFINITY;
      if (tag === "-inf") return Number.NEGATIVE_INFINITY;
    }
    const result: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) result[key] = decodeSpecial(item);
    return result;
  }
  return value;
}

export class RpcEngine {
  handle(op: string, args: unknown): unknown {
    const data = isRecord(args) ? args : {};
    switch (op) {
      case "ping":
        return {ok: true};
      case "decide":
        return decideSolverAction({
          remaining_budget_fraction: decodeSpecial(data["remaining_budget_fraction"]),
          consecutive_refusals: decodeSpecial(data["consecutive_refusals"]),
          max_consecutive_refusals: decodeSpecial(data["max_consecutive_refusals"]),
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

export {decodeSpecial};
