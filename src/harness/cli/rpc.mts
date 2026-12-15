import {
  arenaError,
  arenaOutcome,
  arenaPlan,
  arenaPrepare,
  auditExitCode,
  capabilitiesReport,
  gatewayConfigPlan,
  gatewayPrepare,
  gcRemovedLines,
  gcScan,
  hintDirectoryError,
  hintOutput,
  hintTextError,
  hintWriteError,
  invalidContractPlan,
  isRecord,
  preflightPlan,
  runResultPlan,
  runResumeConflict,
  subagentAgentPath,
  subagentExitCode,
  sweepFailureCount,
  sweepOutcome,
  tsecPlatformError,
  tsecPrepare,
  validateMessage,
} from "./logic.mts";
import type {Fields, RunResultProjection} from "./logic.mts";

export class RpcError extends Error {
  readonly errorName: string;

  constructor(name: string, message: string) {
    super(message);
    this.name = name;
    this.errorName = name;
  }
}

function nullableString(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

function nullableNumber(value: unknown): number | null {
  return value === null || value === undefined ? null : Number(value);
}

function projections(value: unknown): RunResultProjection[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => {
    const entry = isRecord(item) ? item : {};
    const projection: RunResultProjection = {
      status: String(entry["status"] ?? ""),
    };
    if (Object.hasOwn(entry, "success")) projection.success = entry["success"];
    if (Object.hasOwn(entry, "score")) projection.score = entry["score"];
    return projection;
  });
}

export class RpcEngine {
  handle(op: string, args: unknown): unknown {
    const data = isRecord(args) ? args : {};
    switch (op) {
      case "ping":
        return {ok: true};
      case "subagent_agent_path":
        return subagentAgentPath({
          explicit: nullableString(data["explicit"]),
          environment: nullableString(data["environment"]),
        });
      case "subagent_exit_code":
        return subagentExitCode(
          Number(data["returncode"] ?? 0),
          Boolean(data["timed_out"] ?? false),
        );
      case "hint_validate":
        return hintDirectoryError({
          run_dir: String(data["run_dir"] ?? ""),
          is_symlink: Boolean(data["is_symlink"] ?? false),
          is_dir: Boolean(data["is_dir"] ?? false),
        });
      case "hint_validate_text":
        return hintTextError(String(data["text"] ?? ""));
      case "hint_write_error":
        return hintWriteError(String(data["message"] ?? ""));
      case "hint_output":
        return hintOutput({
          id: String(data["id"] ?? ""),
          created_at: String(data["created_at"] ?? ""),
        });
      case "audit_exit_code":
        return auditExitCode(String(data["status"] ?? ""));
      case "gateway_config":
        return gatewayConfigPlan({
          enabled: Boolean(data["enabled"] ?? false),
          policy: nullableString(data["policy"]),
          model_upstream: nullableString(data["model_upstream"]),
          model_api_key: nullableString(data["model_api_key"]),
          input_price: Number(data["input_price"] ?? 0),
          output_price: Number(data["output_price"] ?? 0),
        });
      case "gateway_prepare":
        return gatewayPrepare({
          env_var: String(data["env_var"] ?? ""),
          token: nullableString(data["token"]),
          input_price: Number(data["input_price"] ?? 0),
          output_price: Number(data["output_price"] ?? 0),
        });
      case "validate_message":
        return validateMessage(
          String(data["task_id"] ?? ""),
          String(data["api_version"] ?? ""),
        );
      case "invalid_contract":
        return invalidContractPlan(String(data["message"] ?? ""));
      case "preflight_outcome":
        return preflightPlan(Boolean(data["ready"] ?? false));
      case "run_resume_conflict":
        return runResumeConflict({
          resume_run: Boolean(data["resume_run"] ?? false),
          resume_world: Boolean(data["resume_world"] ?? false),
          repeat: Number(data["repeat"] ?? 1),
        });
      case "run_result_plan":
        return runResultPlan({
          repeat: Number(data["repeat"] ?? 1),
          results: projections(data["results"]),
        });
      case "tsec_prepare":
        return tsecPrepare({
          wall_time: Number(data["wall_time"] ?? 0),
          max_tokens: nullableNumber(data["max_tokens"]),
          max_model_calls: nullableNumber(data["max_model_calls"]),
          max_tool_calls: nullableNumber(data["max_tool_calls"]),
          max_cost_usd: nullableNumber(data["max_cost_usd"]),
          timestamp: nullableString(data["timestamp"]),
        });
      case "tsec_platform_error":
        return tsecPlatformError({
          kind: String(data["kind"] ?? ""),
          detail: String(data["detail"] ?? ""),
          summary_path: String(data["summary_path"] ?? ""),
        });
      case "sweep_failure_count":
        return sweepFailureCount(nullableString(data["text"]));
      case "sweep_outcome":
        return sweepOutcome({
          failures: Number(data["failures"] ?? 0),
          summary_path: String(data["summary_path"] ?? ""),
        });
      case "arena_prepare":
        return arenaPrepare({
          competition: nullableString(data["competition"]),
          plan_only: Boolean(data["plan_only"] ?? false),
          has_agent: Boolean(data["has_agent"] ?? false),
          timestamp: nullableString(data["timestamp"]),
        });
      case "arena_plan": {
        const competition = isRecord(data["competition"]) ? data["competition"] : {};
        const guard = isRecord(data["model_guard"]) ? data["model_guard"] : {};
        return arenaPlan({
          competition: {
            id: competition["id"] ?? null,
            name: competition["name"] ?? null,
            status: competition["status"] ?? null,
          },
          model_guard: {
            ok: Boolean(guard["ok"] ?? false),
            detail: String(guard["detail"] ?? ""),
          },
          challenges: Array.isArray(data["challenges"])
            ? (data["challenges"] as unknown[]).map(String)
            : [],
          cases: Array.isArray(data["cases"]) ? (data["cases"] as unknown[]) : [],
        });
      }
      case "arena_error":
        return arenaError({
          kind: String(data["kind"] ?? ""),
          message: String(data["message"] ?? ""),
          kind_detail: String(data["kind_detail"] ?? ""),
          detail: String(data["detail"] ?? ""),
          platform: Boolean(data["platform"] ?? false),
        });
      case "arena_outcome":
        return arenaOutcome(data["output"], String(data["summary_path"] ?? ""));
      case "gc_scan":
        return gcScan({
          paths: Array.isArray(data["paths"])
            ? (data["paths"] as unknown[]).map(String)
            : [],
          root: String(data["root"] ?? ""),
          apply: Boolean(data["apply"] ?? false),
        });
      case "gc_removed": {
        const outcomes = Array.isArray(data["outcomes"])
          ? (data["outcomes"] as unknown[]).map((item) => {
              const entry: Fields = isRecord(item) ? item : {};
              return {
                path: String(entry["path"] ?? ""),
                removed: Boolean(entry["removed"] ?? false),
                strerror: nullableString(entry["strerror"]),
              };
            })
          : [];
        return gcRemovedLines({outcomes});
      }
      case "capabilities_report":
        return capabilitiesReport(
          isRecord(data["capabilities"]) ? data["capabilities"] : {},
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
