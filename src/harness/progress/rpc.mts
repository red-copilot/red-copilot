import {
  agentBudgetLines,
  agentTelemetryLines,
  budgetExceededDimension,
  budgetFractions,
  budgetGraceElapsed,
  budgetUsed,
  contextCompactionDue,
  contextLoadFraction,
  contextRestartDue,
  formatSecondsValue,
  recordContextRestart,
  recordEvent,
  recordIntent,
  recordObjectiveVerdict,
  recordSubmission,
  recordTrustedProgress,
  recordVerification,
  remainingBudgetFraction,
  usageSnapshot,
  wallTimeExpired,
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
    const state = isRecord(data["state"]) ? data["state"] : {};
    const now = Number(data["now"] ?? 0);
    const startedAt = Number(data["started_at"] ?? 0);
    const exceededRaw = data["budget_exceeded_at"];
    const exceededAt = exceededRaw === null || exceededRaw === undefined ? null : Number(exceededRaw);
    switch (op) {
      case "ping":
        return {ok: true};
      case "record_event":
        return recordEvent(state, isRecord(data["event"]) ? data["event"] : {});
      case "record_intent":
        return recordIntent(state, isRecord(data["intent"]) ? data["intent"] : {});
      case "record_verification":
        return recordVerification(state, isRecord(data["verification"]) ? data["verification"] : {});
      case "record_submission":
        return recordSubmission(state, data["accepted"]);
      case "record_trusted_progress":
        return recordTrustedProgress(state, data["kind"] as string);
      case "record_objective_verdict":
        return recordObjectiveVerdict(state, isRecord(data["verdict"]) ? data["verdict"] : {});
      case "record_context_restart":
        return recordContextRestart(state);
      case "context_load_fraction":
        return contextLoadFraction(state);
      case "context_restart_due":
        return contextRestartDue(state, data["constants"]);
      case "context_compaction_due":
        return contextCompactionDue(state, data["constants"]);
      case "agent_telemetry_lines":
        return agentTelemetryLines(state, data["constants"]);
      case "agent_budget_lines":
        return agentBudgetLines(state, now, startedAt);
      case "usage_snapshot":
        return usageSnapshot(state);
      case "budget_used":
        return budgetUsed(state, String(data["dimension"] ?? ""));
      case "wall_time_expired":
        return wallTimeExpired(state, now, startedAt);
      case "budget_exceeded_dimension":
        return budgetExceededDimension(state, now, startedAt);
      case "budget_grace_elapsed":
        return budgetGraceElapsed(state, now, exceededAt);
      case "budget_fractions":
        return budgetFractions(state, now, startedAt);
      case "remaining_budget_fraction":
        return remainingBudgetFraction(state, now, startedAt);
      case "format_seconds":
        return formatSecondsValue(Number(data["seconds"] ?? 0));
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
