import {
  aciOutcome,
  carryForwardBrief,
  contextPromptTokens,
  decisionPlan,
  dedupeCreate,
  dedupeEventPlan,
  dedupeRecord,
  dedupeRestore,
  dedupeSnapshot,
  duplicateEventPlan,
  eventObservationPlan,
  correlateToolEvent,
  decisionTraceData,
  eventFingerprint,
  ingressPlan,
  finalizePlan,
  finishIngestTraceData,
  hintPlan,
  holdStopForGrace,
  liveIngestTraceData,
  metricsSnapshot,
  missingSections,
  modelResponsePlan,
  reaskFinalizePlan,
  submissionDuePlan,
  sessionSteerPlans,
  toolEventPlan,
  verificationApplyPlan,
  verificationPlan,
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

function record(value: unknown): Fields {
  return isRecord(value) ? value : {};
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function optionalText(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function boolean(value: unknown): boolean {
  return value === true;
}

function number(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function optionalNumber(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function records(value: unknown): Fields[] {
  return list(value).filter(isRecord);
}

function pairs(value: unknown): [string, string][] {
  const output: [string, string][] = [];
  for (const item of list(value)) {
    if (!Array.isArray(item)) continue;
    const key = item[0];
    const itemValue = item[1];
    if (typeof key === "string" && typeof itemValue === "string") {
      output.push([key, itemValue]);
    }
  }
  return output;
}

export class RpcEngine {
  handle(op: string, args: unknown): unknown {
    const data = record(args);
    switch (op) {
      case "ping":
        return {ok: true};
      case "missing_sections":
        return missingSections(data["text"]);
      case "event_fingerprint":
        return eventFingerprint(text(data["event_type"]), data["data"]);
      case "correlate_tool_event":
        return correlateToolEvent({
          event_type: text(data["event_type"]),
          data: record(data["data"]),
          event_id: optionalText(data["event_id"]),
          correlations: pairs(data["correlations"]),
          active_actions: records(data["active_actions"]),
        });
      case "tool_event_plan": {
        const stats = record(data["stats"]);
        return toolEventPlan({
          event_type: text(data["event_type"]),
          data: record(data["data"]),
          event_id: optionalText(data["event_id"]),
          last_action: record(data["last_action"]),
          stats: {
            tool_calls: number(stats["tool_calls"]),
            tool_failures: number(stats["tool_failures"]),
            tool_time_ms: number(stats["tool_time_ms"]),
            slow_tool_calls: records(stats["slow_tool_calls"]),
          },
        });
      }
      case "model_response_plan":
        return modelResponsePlan(record(data["data"]));
      case "context_prompt_tokens":
        return contextPromptTokens(record(data["data"]));
      case "aci_outcome":
        return aciOutcome({
          event_type: text(data["event_type"]),
          ok: boolean(data["ok"]),
          error_type: optionalText(data["error_type"]),
          message: optionalText(data["message"]),
          mutations: number(data["mutations"]),
          revision_before: number(data["revision_before"]),
          revision_after: number(data["revision_after"]),
        });
      case "verification_plan":
        return verificationPlan({
          verification: record(data["verification"]),
          last_action: record(data["last_action"]),
          last_verification_key: data["last_verification_key"],
        });
      case "hint_plan":
        return hintPlan({
          hint_id: text(data["hint_id"]),
          text: text(data["text"]),
          late: boolean(data["late"]),
        });
      case "finalize_plan":
        return finalizePlan({
          finalize_steered: boolean(data["finalize_steered"]),
          objective_completed: boolean(data["objective_completed"]),
          exceeded_dimension: optionalText(data["exceeded_dimension"]),
          budget_exceeded_at: boolean(data["budget_exceeded_at"]),
          finalize_requests_submission: boolean(data["finalize_requests_submission"]),
        });
      case "submission_due_plan":
        return submissionDuePlan({
          submission_due_steered: boolean(data["submission_due_steered"]),
          objective_completed: boolean(data["objective_completed"]),
          submission_due_fraction: optionalNumber(data["submission_due_fraction"]),
          submissions_attempted: number(data["submissions_attempted"]),
          fractions: record(data["fractions"]),
        });
      case "reask_finalize_plan":
        return reaskFinalizePlan({
          finalize_steered: boolean(data["finalize_steered"]),
          finalize_prompted: boolean(data["finalize_prompted"]),
          objective_completed: boolean(data["objective_completed"]),
          event_type: text(data["event_type"]),
          summary_exists: boolean(data["summary_exists"]),
          finalize_requests_submission: boolean(data["finalize_requests_submission"]),
        });
      case "hold_stop_plan":
        return holdStopForGrace({
          action: text(data["action"]),
          reason: text(data["reason"]),
          budget_exceeded_at: boolean(data["budget_exceeded_at"]),
          budget_grace_elapsed: boolean(data["budget_grace_elapsed"]),
        });
      case "carry_forward_brief":
        return carryForwardBrief({
          reason: text(data["reason"]),
          revision: number(data["revision"]),
          tool_calls: number(data["tool_calls"]),
          confirmed_facts: list(data["confirmed_facts"]).map((item) => String(item)),
          snapshot: record(data["snapshot"]),
          current_subgoal: optionalText(data["current_subgoal"]),
          intent_description: data["intent_description"],
          notes_dir: optionalText(data["notes_dir"]),
        });
      case "decision_trace_data":
        return decisionTraceData({
          action: text(data["action"]),
          reason: text(data["reason"]),
          event_type: text(data["event_type"]),
          event_id: optionalText(data["event_id"]),
          world_revision: number(data["world_revision"]),
          no_progress_count: number(data["no_progress_count"]),
          remaining_budget_fraction: number(data["remaining_budget_fraction"]),
        });
      case "live_ingest_trace_data":
        return liveIngestTraceData({
          accepted: number(data["accepted"]),
          rejected: number(data["rejected"]),
          errors: list(data["errors"]),
          revision_before: number(data["revision_before"]),
          revision_after: number(data["revision_after"]),
        });
      case "finish_ingest_trace_data":
        return finishIngestTraceData({
          accepted: number(data["accepted"]),
          rejected: number(data["rejected"]),
          errors: list(data["errors"]),
        });
      case "metrics_snapshot":
        return metricsSnapshot({
          stats: record(data["stats"]),
          progress: record(data["progress"]),
        });
      case "event_observation_plan": {
        const stats = record(data["stats"]);
        return eventObservationPlan({
          actor: text(data["actor"]),
          event_type: text(data["event_type"]),
          data: record(data["data"]),
          event_id: optionalText(data["event_id"]),
          last_action: record(data["last_action"]),
          stats: {
            tool_calls: number(stats["tool_calls"]),
            tool_failures: number(stats["tool_failures"]),
            tool_time_ms: number(stats["tool_time_ms"]),
            slow_tool_calls: records(stats["slow_tool_calls"]),
          },
        });
      }
      case "session_steer_plans":
        return sessionSteerPlans({
          submission_due_steered: boolean(data["submission_due_steered"]),
          finalize_steered: boolean(data["finalize_steered"]),
          finalize_prompted: boolean(data["finalize_prompted"]),
          objective_completed: boolean(data["objective_completed"]),
          exceeded_dimension: optionalText(data["exceeded_dimension"]),
          budget_exceeded_at: boolean(data["budget_exceeded_at"]),
          submission_due_fraction: optionalNumber(data["submission_due_fraction"]),
          submissions_attempted: number(data["submissions_attempted"]),
          fractions: record(data["fractions"]),
          event_type: text(data["event_type"]),
          summary_exists: boolean(data["summary_exists"]),
          finalize_requests_submission: boolean(data["finalize_requests_submission"]),
        });
      case "verification_apply_plan":
        return verificationApplyPlan({
          verification: record(data["verification"]),
          last_action: record(data["last_action"]),
          last_verification_key: data["last_verification_key"],
          world_revision: number(data["world_revision"]),
          event_id: optionalText(data["event_id"]),
        });
      case "decision_plan":
        return decisionPlan({
          action: text(data["action"]),
          reason: text(data["reason"]),
          budget_exceeded_at: boolean(data["budget_exceeded_at"]),
          budget_grace_elapsed: boolean(data["budget_grace_elapsed"]),
          event_type: text(data["event_type"]),
          event_id: optionalText(data["event_id"]),
          world_revision: number(data["world_revision"]),
          no_progress_count: number(data["no_progress_count"]),
          remaining_budget_fraction: number(data["remaining_budget_fraction"]),
        });
      case "duplicate_event_plan":
        return duplicateEventPlan({
          duplicate: boolean(data["duplicate"]),
          reason: text(data["reason"]),
          event_type: text(data["event_type"]),
          event_id: optionalText(data["event_id"]),
          world_revision: number(data["world_revision"]),
          no_progress_count: number(data["no_progress_count"]),
          remaining_budget_fraction: number(data["remaining_budget_fraction"]),
        });
      case "dedupe.create":
        return dedupeCreate({entries: pairs(data["entries"])});
      case "dedupe.snapshot":
        return dedupeSnapshot({dedupe_id: text(data["dedupe_id"])});
      case "dedupe.restore":
        return dedupeRestore({
          dedupe_id: text(data["dedupe_id"]),
          entries: pairs(data["entries"]),
        });
      case "dedupe.record":
        return dedupeRecord({
          dedupe_id: text(data["dedupe_id"]),
          event_id: text(data["event_id"]),
          fingerprint: text(data["fingerprint"]),
        });
      case "dedupe.event_plan":
        return dedupeEventPlan({
          dedupe_id: text(data["dedupe_id"]),
          event_type: text(data["event_type"]),
          data: data["data"],
          event_id: text(data["event_id"]),
          world_revision: number(data["world_revision"]),
          no_progress_count: number(data["no_progress_count"]),
          remaining_budget_fraction: number(data["remaining_budget_fraction"]),
        });
      case "event_ingress_plan":
        return ingressPlan({
          event_type: text(data["event_type"]),
          data: record(data["data"]),
          event_id: optionalText(data["event_id"]),
          correlations: pairs(data["correlations"]),
          active_actions: records(data["active_actions"]),
          dedupe_id: text(data["dedupe_id"]),
          world_revision: number(data["world_revision"]),
          no_progress_count: number(data["no_progress_count"]),
          remaining_budget_fraction: number(data["remaining_budget_fraction"]),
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
