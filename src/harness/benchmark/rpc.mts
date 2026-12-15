import * as coreSession from "./core_session.mts";
import {arenaRequestSpec} from "./arena_requests.mts";
import * as arena from "./arena_logic.mts";
import * as tsec from "./tsec_logic.mts";
import * as runner from "./runner_logic.mts";
import type {Fields} from "./arena_logic.mts";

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

function record(value: unknown): Fields {
  return isRecord(value) ? value : {};
}

function records(value: unknown): Fields[] {
  return Array.isArray(value) ? value.filter((item): item is Fields => isRecord(item)) : [];
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function numberOrNull(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function stringMap(value: unknown): Record<string, string> {
  const output: Record<string, string> = {};
  if (!isRecord(value)) return output;
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === "string") output[key] = item;
  }
  return output;
}

function numberMap(value: unknown): Record<string, number> {
  const output: Record<string, number> = {};
  if (!isRecord(value)) return output;
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === "number") output[key] = item;
  }
  return output;
}

function recordMap(value: unknown): Record<string, Fields> {
  const output: Record<string, Fields> = {};
  if (!isRecord(value)) return output;
  for (const [key, item] of Object.entries(value)) {
    if (isRecord(item)) output[key] = item;
  }
  return output;
}

export class RpcEngine {
  handle(op: string, args: unknown): unknown {
    const data: Fields = record(args);
    switch (op) {
      case "ping":
        return {ok: true};

      case "core_session.translate": {
        const event = {
          type: data["type"],
          data: data["data"],
          event_id: data["event_id"],
        };
        return coreSession.translate(event);
      }
      case "core_session.core_limits":
        return coreSession.coreLimits(isRecord(data["budgets"]) ? data["budgets"] : null);
      case "core_session.tool_payload":
        return coreSession.toolPayload(String(data["tool_call_id"]), data["tool"]);
      case "core_session.tool_action_id":
        return coreSession.toolActionId(String(data["tool_call_id"]), data["tool"]);

      case "arena.request_spec":
        return arenaRequestSpec(String(data["op"]), record(data["args"]));

      case "arena.first":
        return arena.first(
          record(data["mapping"]),
          Array.isArray(data["keys"]) ? data["keys"].map(String) : [],
          data["default"] ?? null,
        );
      case "arena.completed":
        return arena.completed(record(data["entry"]));
      case "arena.attempt_id":
        return arena.attemptId(record(data["attempt"]));
      case "arena.attempt_state":
        return arena.attemptState(record(data["attempt"]));
      case "arena.is_terminal_attempt":
        return arena.isTerminalAttempt(record(data["attempt"]));
      case "arena.attempt_competition":
        return arena.attemptCompetition(record(data["attempt"]));
      case "arena.solver_token":
        return arena.solverTokenValue(data["body"]);
      case "arena.statement_text":
        return arena.statementText(data["body"]);
      case "arena.file_entries":
        return arena.fileEntries(data["body"]);
      case "arena.as_int":
        return arena.asInt(data["value"], typeof data["default"] === "number" ? data["default"] : 0);
      case "arena.match_entry":
        return arena.matchEntry(
          records(data["entries"]),
          String(data["challenge_id"]),
          data["code"] ?? null,
          data["name"] ?? null,
        );
      case "arena.decode_download":
        return arena.decodeDownload(data["payload"]);
      case "arena.access_lines":
        return arena.accessLines(record(data["access"]));
      case "arena.build_objective":
        return arena.buildObjective({
          competition_name: String(data["competition_name"]),
          case_id: String(data["case_id"]),
          case_domain: String(data["case_domain"]),
          case_metadata: record(data["case_metadata"]),
          statement: String(data["statement"]),
          handouts: records(data["handouts"]),
          access: record(data["access"]),
          solver_base_url: String(data["solver_base_url"]),
          attempt_id: stringOrNull(data["attempt_id"]),
          solver_token: stringOrNull(data["solver_token"]),
        });
      case "arena.build_targets":
        return arena.buildTargets(
          String(data["case_id"]),
          record(data["access"]),
          record(data["start"]),
        );
      case "arena.discover":
        return arena.discoverCases({
          competition: record(data["competition"]),
          challenges: records(data["challenges"]),
          competition_id: String(data["competition_id"]),
          competition_name: String(data["competition_name"]),
        });
      case "arena.parse_submission":
        return arena.parseSubmissionResult(record(data["body"]));
      case "arena.parse_evaluation":
        return arena.parseEvaluationResult(
          record(data["entry"]),
          String(data["attempt_id"]),
          String(data["challenge_id"]),
        );
      case "arena.extract_flags":
        return arena.extractFlagValues(String(data["stdout"] ?? ""));
      case "arena.model_guard":
        return arena.modelProviderGuard(
          stringOrNull(data["provider"]),
          stringOrNull(data["model_upstream"]),
        );
      case "arena.resolve_competition":
        return arena.resolveCompetitionSelection(
          records(data["competitions"]),
          String(data["selector"]),
        );
      case "arena.body_text":
        return arena.bodyText(data["body"]);
      case "arena.error_kind":
        return arena.errorKind(Number(data["status"]), data["body"]);
      case "arena.classify_failure":
        return arena.classifyPlatformFailure({
          platform_kind: stringOrNull(data["platform_kind"]),
          error_name: String(data["error_name"] ?? ""),
          timeout_or_connection: Boolean(data["timeout_or_connection"]),
        });
      case "arena.forbidden_status":
        return arena.forbiddenStatus(numberOrNull(data["status"]), String(data["kind"]));
      case "arena.validate_base_url":
        return arena.validateArenaBaseUrl(String(data["base_url"] ?? ""));

      case "tsec.classify_failure":
        return tsec.classifyPlatformFailure({
          error_name: String(data["error_name"] ?? ""),
          message: String(data["message"] ?? ""),
        });
      case "tsec.is_instance_conflict":
        return tsec.isInstanceConflict(
          String(data["error_name"] ?? ""),
          String(data["message"] ?? ""),
        );
      case "tsec.platform_error_detail":
        return tsec.platformErrorDetail(
          String(data["message"] ?? ""),
          String(data["error_name"] ?? ""),
        );
      case "tsec.is_rate_limited":
        return tsec.isRateLimited({
          status_code: numberOrNull(data["status_code"]),
          error_name: String(data["error_name"] ?? ""),
          message: String(data["message"] ?? ""),
        });
      case "tsec.case_from_run_id":
        return tsec.caseFromRunId(String(data["name"] ?? ""));
      case "tsec.attempt_counts":
        return tsec.attemptCounts(
          String(data["runs_root"]),
          String(data["benchmark"] ?? "tsec"),
        );
      case "tsec.case_budget":
        return tsec.caseBudget(
          stringOrNull(data["difficulty"]),
          Number(data["effective_wall_time"]),
          numberOrNull(data["ceiling"]),
        );
      case "tsec.locally_solved":
        return tsec.locallySolvedCases(
          String(data["runs_root"]),
          String(data["benchmark"] ?? "tsec"),
        );
      case "tsec.latest_attempt":
        return tsec.latestAttemptSummary(
          String(data["runs_root"]),
          String(data["case_id"]),
          String(data["benchmark"] ?? "tsec"),
        );
      case "tsec.select_discovered":
        return tsec.selectDiscoveredCases(
          records(data["discovered"]),
          stringOrNull(data["challenge_code"]),
          Boolean(data["run_all"]),
          stringMap(data["solved_cases"]),
          Boolean(data["resume"]),
        );
      case "tsec.order_pass":
        return tsec.orderPassCases(
          records(data["cases"]),
          Number(data["pass_index"]),
          numberMap(data["attempts"]),
        );
      case "tsec.extract_flags":
        return tsec.extractFlags(String(data["raw_jsonl"] ?? ""));
      case "tsec.build_objective":
        return tsec.buildTsecObjective({
          description: stringOrNull(data["description"]),
          initial_correct: Number(data["initial_correct"] ?? 0),
          total: Number(data["total"] ?? 0),
          hint: stringOrNull(data["hint"]),
        });
      case "tsec.build_submission":
        return tsec.buildTsecSubmissionResult(record(data["submitted"]));
      case "tsec.build_evaluation":
        return tsec.buildTsecEvaluationResult({
          initial_correct: Number(data["initial_correct"] ?? 0),
          total_flags: Number(data["total_flags"] ?? 0),
          remaining_at_start: Number(data["remaining_at_start"] ?? 0),
          submissions: records(data["submissions"]),
        });
      case "tsec.write_sweep_summary":
        return tsec.writeSweepSummary({
          path: stringOrNull(data["path"]),
          runs_root: String(data["runs_root"]),
          selected: records(data["selected"]),
          skipped: records(data["skipped"]),
          failures: records(data["failures"]),
          results: recordMap(data["results"]),
          parallel: Number(data["parallel"] ?? 1),
          started_at: String(data["started_at"]),
          platform_error: isRecord(data["platform_error"])
            ? {
              kind: String(data["platform_error"]["kind"]),
              detail: stringOrNull(data["platform_error"]["detail"]),
            }
            : null,
          finished_at: String(data["finished_at"]),
        });
      case "tsec.candidate_flag":
        return tsec.candidateFlag(String(data["value"] ?? ""));

      case "runner.submission_hash":
        return runner.submissionHash(String(data["value"] ?? ""));
      case "runner.summary_key":
        return runner.summaryKey(
          Array.isArray(data["key"])
            ? data["key"].map((item) => (typeof item === "string" ? item : null))
            : [],
        );
      case "runner.first_submission_ms":
        return runner.firstSubmissionMs(
          Array.isArray(data["stamps"])
            ? data["stamps"].map((value) => (typeof value === "number" ? value : null))
            : [],
          Number(data["started"] ?? 0),
        );
      case "runner.merged_loop_metrics":
        return runner.mergedLoopMetrics(records(data["snapshots"]));
      case "runner.executor_summary":
        return runner.executorSummary(
          records(data["entries"]).map((entry) => ({
            prompt: stringOrNull(entry["prompt"]),
            provider: stringOrNull(entry["provider"]),
            model: stringOrNull(entry["model"]),
            submissions: Number(entry["submissions"] ?? 0),
            completed: Boolean(entry["completed"]),
            budget_used: isRecord(entry["budget_used"]) ? entry["budget_used"] : {},
            result_metrics: isRecord(entry["result_metrics"]) ? entry["result_metrics"] : null,
          })),
        );
      case "runner.merge_results":
        return runner.mergeResults(records(data["results"]));
      case "runner.empty_brief_sections":
        return runner.emptyBriefSections(String(data["brief"] ?? ""));
      case "runner.valid_raw_evaluation":
        return runner.validRawEvaluation(data["raw"]);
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
