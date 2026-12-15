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
      case "run.new_id":
        return logic.formatRunId(data);
      case "run.setup":
        return logic.setupGuard(data);
      case "resume.identity":
        return logic.resumeIdentity(data);
      case "resume.plan":
        return logic.resumePlan(data);
      case "resume.agents":
        return logic.resumeAgents(data);
      case "resume.directory":
        return logic.resumeDirectory(data);
      case "failure.setup":
        return logic.failureSetup(data);
      case "failure.record":
        return logic.failureRecord(data);
      case "failure.derive":
        return logic.failureDerive(data);
      case "verification.initial":
        return logic.initialVerification();
      case "verification.outcome":
        return logic.verificationOutcome(data);
      case "run.trace_setup":
        return logic.startTraceEvents(data);
      case "gateway.start":
        return logic.gatewayStart(data);
      case "run.context_plan":
        return logic.contextPlan(data);
      case "session.stop_plan":
        return logic.sessionStopPlan(data);
      case "session.context_restart_plan":
        return logic.sessionContextRestartPlan(data);
      case "session.close_error":
        return logic.sessionCloseErrorPlan(data);
      case "trace.error_data":
        return logic.traceErrorData(data);
      case "run.agent_outcome":
        return logic.agentOutcome(data);
      case "metrics.duration":
        return logic.durationMs(data);
      case "run.metrics":
        return logic.finalMetrics(data);
      case "run.interrupted":
        return logic.runInterruptedData(data);
      case "run.finalization":
        return logic.finalizationPlan(data);
      case "world_resume.plan":
        return logic.worldResumePlan(data);
      case "usage.sum":
        return logic.sumUsage(data);
      case "run.final_summary":
        return logic.finalSummary(data);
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
