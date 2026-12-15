import {
  ceilingObserve,
  chargeUsageEvent,
  enforcedBudgetLimits,
  exceededUsageDimension,
  usageBudgetExceeded,
  usageValue,
} from "./logic.mts";
import type {Fields} from "./logic.mts";

export class RpcError extends Error {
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
    const data = isRecord(args) ? args : {};
    switch (op) {
      case "ping":
        return {ok: true};
      case "enforced_budget_limits":
        return enforcedBudgetLimits(isRecord(data["spec"]) ? data["spec"] : {});
      case "usage_value":
        return usageValue(
          isRecord(data["metrics"]) ? data["metrics"] : {},
          String(data["dimension"] ?? ""),
        );
      case "usage_budget_exceeded":
        return usageBudgetExceeded(
          isRecord(data["metrics"]) ? data["metrics"] : {},
          isRecord(data["spec"]) ? data["spec"] : {},
        );
      case "exceeded_usage_dimension":
        return exceededUsageDimension(
          isRecord(data["usage"]) ? data["usage"] : {},
          isRecord(data["limits"]) ? data["limits"] : {},
        );
      case "charge_usage_event":
        return chargeUsageEvent(
          data["metrics"],
          String(data["event_type"] ?? ""),
          data["data"],
        );
      case "ceiling_observe":
        return ceilingObserve(
          isRecord(data["metrics"]) ? data["metrics"] : {},
          isRecord(data["spec"]) ? data["spec"] : {},
          Number(data["grace_seconds"] ?? 0),
        );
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
