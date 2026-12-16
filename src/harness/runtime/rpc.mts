import {
  isTerminalPhase,
  resolveRunPhase,
  resolveRunStatus,
  settle,
  settleForStatus,
  transition,
} from "./lifecycle.mts";
import type {RunStatus} from "./lifecycle.mts";
import * as results from "./results.mts";
import * as executors from "./executors.mts";
import * as checkpoint from "./checkpoint.mts";
import * as evidence from "./evidence.mts";
import * as projections from "./projections.mts";
import {planTargetSeeding} from "./bootstrap.mts";
import {isRecord} from "./util.mts";
import type {Fields} from "./util.mts";

class RpcError extends Error {
  readonly errorName: string;
  constructor(name: string, message: string) {
    super(message);
    this.name = name;
    this.errorName = name;
  }
}

export class RpcEngine {
  handle(op: string, args: unknown): unknown {
    const data: Fields = isRecord(args) ? args : {};
    switch (op) {
      case "ping":
        return {ok: true};
      case "lifecycle.transition":
        return transition(String(data["phase"]), String(data["target"]));
      case "lifecycle.settle":
        return settle(
          String(data["phase"]),
          Boolean(data["succeeded"]),
          Boolean(data["exhausted"]),
          Boolean(data["cancelled"]),
        );
      case "lifecycle.settle_for_status":
        return settleForStatus(
          String(data["phase"]),
          String(data["status"]) as RunStatus,
          Boolean(data["success"]),
        );
      case "lifecycle.terminal":
        return isTerminalPhase(String(data["phase"]));
      case "lifecycle.resolve_status":
        return resolveRunStatus(
          Boolean(data["timed_out"]),
          Boolean(data["budget_exceeded"]),
          Boolean(data["objective_completed"]),
        );
      case "lifecycle.resolve_phase":
        return resolveRunPhase(
          String(data["status"]) as RunStatus,
          Boolean(data["success"]),
        );
      case "results.find_empty_run_dirs":
        return results.findEmptyRunDirs(String(data["runs_root"]));
      case "results.steer_counts":
        return results.steerCounts(data["records"]);
      case "results.derive_metrics":
        return results.deriveRunMetrics(data["trace"], data["feedback"]);
      case "results.submission_fraction": {
        const first = data["first_submission_ms"];
        const duration = data["duration_ms"];
        return results.submissionFraction(
          typeof first === "number" ? first : null,
          typeof duration === "number" ? duration : null,
        );
      }
      case "results.write_result":
        return results.writeResultFile(String(data["run_dir"]), String(data["payload"]));
      case "executors.split_budgets":
        return executors.splitBudgets(
          isRecord(data["budgets"]) ? data["budgets"] : {},
          Number(data["sessions"]),
        );
      case "executors.plan":
        return executors.planExecutorSessions({
          session_ids: Array.isArray(data["session_ids"])
            ? data["session_ids"].map(String)
            : [],
          executor_ids: Array.isArray(data["executor_ids"])
            ? data["executor_ids"].map(String)
            : [],
          budgets: isRecord(data["budgets"]) ? data["budgets"] : {},
          run_dir: String(data["run_dir"]),
          max_sessions: Number(data["max_sessions"]),
        });
      case "executors.prepare_shared":
        return executors.prepareSharedFindings(
          data["shared_dir"] === null || data["shared_dir"] === undefined
            ? null
            : String(data["shared_dir"]),
          data["findings_path"] === null || data["findings_path"] === undefined
            ? null
            : String(data["findings_path"]),
        );
      case "executors.prepare_directories":
        executors.prepareExecutorDirectories(
          Array.isArray(data["roots"]) ? data["roots"].map(String) : [],
        );
        return null;
      case "executors.findings_snapshot":
        return executors.findingsSnapshot({
          run_dir: String(data["run_dir"]),
          limit: Number(data["limit"]),
          sequence: Number(data["sequence"]),
          digest: typeof data["digest"] === "string" ? data["digest"] : null,
        });
      case "executors.fold_progress":
        return executors.foldSessionProgress(
          isRecord(data["run"]) ? data["run"] : {},
          Array.isArray(data["sessions"])
            ? data["sessions"].filter((item): item is Fields => isRecord(item))
            : [],
        );
      case "checkpoint.encode":
        return checkpoint.encodeCheckpoint(
          isRecord(data["record"]) ? data["record"] : {},
        );
      case "checkpoint.migrate":
        return checkpoint.migrateCheckpoint(data["data"]);
      case "checkpoint.validate_budget_usage": {
        const raw = data["entries"];
        let entries: checkpoint.BudgetUsageEntry[] | null = null;
        if (Array.isArray(raw)) {
          entries = raw.map((item) => {
            const record = Array.isArray(item) ? item : [];
            return [
              String(record[0] ?? ""),
              Boolean(record[1] ?? false),
              Boolean(record[2] ?? false),
            ] as const;
          });
        }
        const counters = Array.isArray(data["counters"])
          ? data["counters"].map(String)
          : [];
        checkpoint.validateBudgetUsageTypes(entries, counters);
        return null;
      }
      case "checkpoint.validate_recovery_data": {
        const rawFinite = data["finite"];
        const finite: Array<readonly [boolean, boolean]> = Array.isArray(rawFinite)
          ? rawFinite.map((item) => {
              const record = Array.isArray(item) ? item : [];
              return [Boolean(record[0] ?? false), Boolean(record[1] ?? false)] as const;
            })
          : [];
        const rawIds = data["action_ids"];
        const actionIds: Array<string | false | null> = Array.isArray(rawIds)
          ? rawIds.map((item) =>
              typeof item === "string" ? item : item === null ? null : false,
            )
          : [];
        checkpoint.validateRecoveryData(finite, actionIds);
        return null;
      }
      case "checkpoint.session_record":
        return checkpoint.buildSessionRecord({
          run_id: String(data["run_id"]),
          world_revision: Number(data["world_revision"]),
          cursor: isRecord(data["cursor"]) ? data["cursor"] : {},
          active_actions: isRecord(data["active_actions"]) ? data["active_actions"] : null,
          last_action: isRecord(data["last_action"]) ? data["last_action"] : null,
          budget_used: isRecord(data["budget_used"]) ? data["budget_used"] : null,
          usage_metrics: isRecord(data["usage_metrics"]) ? data["usage_metrics"] : null,
          processed_event_ids: isRecord(data["processed_event_ids"])
            ? data["processed_event_ids"]
            : null,
          progress_event_count: typeof data["progress_event_count"] === "number"
            ? data["progress_event_count"]
            : null,
        });
      case "checkpoint.recovery_checkpoint":
        checkpoint.checkRecoveryCheckpoint(
          isRecord(data["checkpoint"]) ? data["checkpoint"] : {},
          String(data["run_id_expected"]),
          typeof data["current_world_revision"] === "number"
            ? data["current_world_revision"]
            : null,
        );
        return null;
      case "checkpoint.recovery_progress":
        return checkpoint.checkRecoveryProgress(
          isRecord(data["checkpoint"]) ? data["checkpoint"] : {},
          isRecord(data["progress"]) ? data["progress"] : {},
        );
      case "checkpoint.reconcile":
        return checkpoint.reconcilePendingActions({
          checkpoint: isRecord(data["checkpoint"]) ? data["checkpoint"] : {},
          progress: isRecord(data["progress"]) ? data["progress"] : {},
          outcomes: isRecord(data["outcomes"]) ? data["outcomes"] : {},
          run_id_expected: String(data["run_id_expected"]),
          terminal: Boolean(data["terminal"]),
          report_exists: Boolean(data["report_exists"]),
          prior_report: isRecord(data["prior_report"]) ? data["prior_report"] : null,
          reconciled_at: String(data["reconciled_at"]),
        });
      case "evidence.persist":
        return evidence.persistObjectiveEvidence({
          run_dir: String(data["run_dir"]),
          run_id: String(data["run_id"]),
          world_revision: Number(data["world_revision"]),
          producer: String(data["producer"]),
          captured_at: String(data["captured_at"]),
          success: typeof data["success"] === "boolean" ? data["success"] : null,
          score: Number(data["score"] ?? 0),
          milestones: isRecord(data["milestones"]) ? data["milestones"] : null,
          status: typeof data["status"] === "string" ? data["status"] : null,
          failure_type: typeof data["failure_type"] === "string"
            ? data["failure_type"]
            : null,
        });
      case "projections.network_result":
        return projections.networkResult(String(data["profile"]));
      case "projections.world_result":
        return projections.worldResult({
          revision: Number(data["revision"] ?? 0),
          events: Array.isArray(data["events"])
            ? data["events"].filter((item): item is Fields => isRecord(item))
            : [],
          agent_ids: Array.isArray(data["agent_ids"])
            ? data["agent_ids"].map(String)
            : [],
          loops: Array.isArray(data["loops"])
            ? data["loops"].filter((item): item is Fields => isRecord(item))
            : [],
        });
      case "projections.run_summary": {
        const world = isRecord(data["world"]) ? data["world"] : {};
        const progress = isRecord(data["progress"]) ? data["progress"] : {};
        return projections.runSummary({
          world: {
            observations: isRecord(world["observations"]) ? world["observations"] : {},
            capabilities: isRecord(world["capabilities"]) ? world["capabilities"] : {},
            artifacts: isRecord(world["artifacts"]) ? world["artifacts"] : {},
            actions: isRecord(world["actions"]) ? world["actions"] : {},
          },
          progress: {
            model_calls: Number(progress["model_calls"] ?? 0),
            tool_calls: Number(progress["tool_calls"] ?? 0),
            failed_skill_counts: isRecord(progress["failed_skill_counts"])
              ? progress["failed_skill_counts"]
              : {},
            accepted_submissions: Number(progress["accepted_submissions"] ?? 0),
            rejected_submissions: Number(progress["rejected_submissions"] ?? 0),
            blocked_subgoals: Array.isArray(progress["blocked_subgoals"])
              ? progress["blocked_subgoals"]
              : [],
            no_progress_count: Number(progress["no_progress_count"] ?? 0),
            wall_time_expired: Boolean(progress["wall_time_expired"]),
          },
          run_dir: String(data["run_dir"]),
          outcome: isRecord(data["outcome"]) ? data["outcome"] : {},
          agent_report_path: typeof data["agent_report_path"] === "string"
            ? data["agent_report_path"]
            : null,
        });
      }
      case "bootstrap.plan_targets":
        return planTargetSeeding(
          Array.isArray(data["targets"])
            ? data["targets"].filter((item): item is Fields => isRecord(item))
            : [],
          String(data["actor"]),
          typeof data["target_actor"] === "string" ? data["target_actor"] : null,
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
