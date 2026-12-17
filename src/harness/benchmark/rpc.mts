import * as coreSession from "./core_session.mts";
import {arenaClientMethodParams, arenaRequestSpec} from "./arena_requests.mts";
import * as arena from "./arena_logic.mts";
import * as tsec from "./tsec_logic.mts";
import * as runner from "./runner_logic.mts";
import * as runnerFlow from "./runner_flow.mts";
import * as sweep from "./sweep_logic.mts";
import * as sweepFlow from "./sweep_flow.mts";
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

      case "arena.shape_response":
        return arena.shapeResponse(data["value"], String(data["shape"] ?? ""));
      case "arena.request_plan":
        return arena.requestPlan({
          path: String(data["path"] ?? ""),
          solver: Boolean(data["solver"]),
          solver_base_url: stringOrNull(data["solver_base_url"]),
          solver_token: stringOrNull(data["solver_token"]),
          config_base_url: String(data["config_base_url"] ?? ""),
          config_token: String(data["config_token"] ?? ""),
          token: stringOrNull(data["token"]),
          extra_headers: record(data["extra_headers"]),
        });
      case "arena.request_spec":
        return arenaRequestSpec(String(data["op"]), record(data["args"]));
      case "arena.client_methods":
        return arenaClientMethodParams();
      case "arena.bind_args":
        return arena.bindClientArgs({
          op: String(data["op"] ?? ""),
          params: Array.isArray(data["params"]) ? data["params"].map(String) : [],
          args: Array.isArray(data["args"]) ? data["args"] : [],
          kwargs: record(data["kwargs"]),
        });
      case "arena.handout_plan":
        return arena.handoutPlan({
          competition_id: String(data["competition_id"] ?? ""),
          case_id: String(data["case_id"] ?? ""),
          has_materials_root: Boolean(data["has_materials_root"]),
          listing: data["listing"],
          max_files: numberOrNull(data["max_files"]),
        });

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
        return arena.decodeDownload(
          data["payload"],
          typeof data["max_bytes"] === "number" ? data["max_bytes"] : null,
        );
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
      case "arena.select_reusable_attempt":
        return arena.selectReusableAttempt(
          records(data["attempts"]),
          String(data["competition_id"] ?? ""),
        );
      case "arena.attempt_rejection":
        return arena.attemptRejection(
          String(data["attempt_id"] ?? ""),
          record(data["attempt"]),
        );
      case "arena.select_participant":
        return arena.selectParticipant(
          records(data["participants"]),
          String(data["competition_id"] ?? ""),
        );
      case "arena.participant_id":
        return arena.participantIdOf(record(data["participant"]));
      case "arena.materials_view":
        return arena.materialsView({
          solver_entry: record(data["solver_entry"]),
          body: data["body"],
          case_id: String(data["case_id"] ?? ""),
        });
      case "arena.solver_code":
        return arena.solverCode(
          record(data["solver_entry"]),
          String(data["case_id"] ?? ""),
        );
      case "arena.prepare_session":
        return arena.prepareSession({
          competition_name: String(data["competition_name"] ?? ""),
          competition_id: String(data["competition_id"] ?? ""),
          case_id: String(data["case_id"] ?? ""),
          case_domain: String(data["case_domain"] ?? ""),
          case_metadata: record(data["case_metadata"]),
          solver_entry: record(data["solver_entry"]),
          statement: String(data["statement"] ?? ""),
          handouts: records(data["handouts"]),
          access: record(data["access"]),
          solver_base_url: String(data["solver_base_url"] ?? ""),
          attempt_id: String(data["attempt_id"] ?? ""),
          solver_token: stringOrNull(data["solver_token"]),
          attempt_short: String(data["attempt_short"] ?? ""),
          case_short: String(data["case_short"] ?? ""),
        });
      case "arena.valid_materials_identifier":
        return arena.validMaterialsIdentifier(String(data["value"] ?? ""));
      case "arena.safe_handout_paths":
        return arena.safeHandoutPaths(
          data["listing"],
          typeof data["max_files"] === "number" ? data["max_files"] : undefined,
        );
      case "arena.accept_handout_size":
        return arena.acceptHandoutSize({
          size: Number(data["size"] ?? 0),
          total: Number(data["total"] ?? 0),
          max_file: Number(data["max_file"] ?? 0),
          max_total: Number(data["max_total"] ?? 0),
        });
      case "arena.request_failure_result":
        return arena.failureResultForKind(String(data["kind"] ?? ""));
      case "arena.unsupported_submission":
        return arena.unsupportedSubmission();
      case "arena.start_failure":
        return arena.startFailure(
          String(data["kind"] ?? ""),
          numberOrNull(data["status"]),
        );
      case "arena.submission_challenge_id":
        return arena.submissionChallengeId({
          submission_metadata: record(data["submission_metadata"]),
          session_metadata: record(data["session_metadata"]),
          case_id: data["case_id"],
        });
      case "arena.report_dict":
        return arena.arenaReportDict(record(data["report"]), String(data["finished_at"] ?? ""));
      case "arena.request_failure_entry":
        return arena.arenaRequestFailureEntry(
          String(data["challenge_id"] ?? ""),
          String(data["kind"] ?? ""),
          numberOrNull(data["status"]),
        );
      case "arena.case_failure_entry":
        return arena.arenaCaseFailureEntry(
          String(data["challenge_id"] ?? ""),
          stringOrNull(data["kind"]),
          String(data["error_type"] ?? ""),
        );
      case "arena.finish_failure_entry":
        return arena.arenaFinishFailureEntry(String(data["error"] ?? ""));

      case "tsec.config_plan":
        return tsec.tsecConfigPlan({
          base_url: String(data["base_url"] ?? ""),
          token: String(data["token"] ?? ""),
          skip_vpn: String(data["skip_vpn"] ?? ""),
          base_url_env: String(data["base_url_env"] ?? ""),
          token_env: String(data["token_env"] ?? ""),
        });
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
      case "tsec.discover_case":
        return tsec.discoverCase(record(data["challenge"]));
      case "tsec.refreshed_metadata":
        return tsec.refreshedMetadata({
          case_metadata: record(data["case_metadata"]),
          challenge: record(data["challenge"]),
        });
      case "tsec.provision_plan":
        return tsec.provisionPlan({
          case_id: String(data["case_id"] ?? ""),
          case_metadata: record(data["case_metadata"]),
          description: stringOrNull(data["description"]),
          initial_correct: Number(data["initial_correct"] ?? 0),
          total: Number(data["total"] ?? 0),
          hint: stringOrNull(data["hint"]),
          use_hint: Boolean(data["use_hint"]),
          addresses: Array.isArray(data["addresses"])
            ? data["addresses"].map(String)
            : [],
          session_uuid: String(data["session_uuid"] ?? ""),
        });
      case "tsec.submission_gate":
        return tsec.submissionGate({
          type: String(data["type"] ?? ""),
          value: String(data["value"] ?? ""),
          seen: Array.isArray(data["seen"]) ? data["seen"].map(String) : [],
        });
      case "tsec.teardown_step":
        return tsec.teardownStep({
          attempt: Number(data["attempt"] ?? 0),
          error_name: String(data["error_name"] ?? ""),
        });
      case "tsec.bucket_step":
        return tsec.bucketStep({
          tokens: Number(data["tokens"] ?? 0),
          updated_at: Number(data["updated_at"] ?? 0),
          now: Number(data["now"] ?? 0),
          rate: Number(data["rate"] ?? 0),
          capacity: Number(data["capacity"] ?? 0),
        });
      case "tsec.register_instance":
        return tsec.registerInstance({
          open: Array.isArray(data["open"]) ? data["open"].map(String) : [],
          code: String(data["code"] ?? ""),
          limit: Number(data["limit"] ?? 0),
        });
      case "sweep.resolve_options":
        return sweep.resolveSweepOptions({
          parallel: numberOrNull(data["parallel"]),
          concurrency: Number(data["concurrency"] ?? 1),
          max_wall_time_seconds: numberOrNull(data["max_wall_time_seconds"]),
          wall_time: Number(data["wall_time"] ?? 0),
          max_parallel_challenges: Number(data["max_parallel_challenges"] ?? 3),
          max_evaluation_wall_time_seconds: Number(
            data["max_evaluation_wall_time_seconds"] ?? 8 * 3600,
          ),
        });
      case "sweep.result":
        return sweep.sweepResult({
          case_id: String(data["case_id"] ?? ""),
          status: String(data["status"] ?? ""),
          message: String(data["message"] ?? ""),
        });
      case "sweep.shape_case_result":
        return sweep.shapeCaseResult({
          result: record(data["result"]),
          case_id: String(data["case_id"] ?? ""),
          case_metadata: record(data["case_metadata"]),
        });
      case "sweep.case_failure":
        return sweep.caseFailure(
          String(data["case_id"] ?? ""),
          stringOrNull(data["kind"]),
          stringOrNull(data["error_type"]),
        );
      case "sweep.conflict_state":
        return sweep.conflictState({
          kind: stringOrNull(data["kind"]),
          conflict_streak: Number(data["conflict_streak"] ?? 0),
          cooldown_until: Number(data["cooldown_until"] ?? 0),
          now: Number(data["now"] ?? 0),
          conflict_streak_limit: Number(data["conflict_streak_limit"] ?? 2),
          conflict_cooldown_seconds: Number(data["conflict_cooldown_seconds"] ?? 120),
        });
      case "sweep.slot_can_start":
        return sweep.slotCanStart({
          remaining: Number(data["remaining"] ?? 0),
          wall_time: Number(data["wall_time"] ?? 0),
          rapid_failure_seconds: Number(data["rapid_failure_seconds"] ?? 120),
        });
      case "sweep.slot_decision":
        return sweep.slotDecision({
          result: record(data["result"]),
          best_correct: Number(data["best_correct"] ?? 0),
          sessions_done: Number(data["sessions_done"] ?? 0),
          elapsed: Number(data["elapsed"] ?? 0),
          wall_time: Number(data["wall_time"] ?? 0),
          max_sessions: Number(data["max_sessions"] ?? 3),
          early_exit_fraction: Number(data["early_exit_fraction"] ?? 0.6),
        });
      case "sweep.dispatch_budget":
        return sweep.dispatchBudget({
          total_wall_time: numberOrNull(data["total_wall_time"]),
          elapsed: Number(data["elapsed"] ?? 0),
          wall_time: Number(data["wall_time"] ?? 0),
          floor_seconds: Number(data["floor_seconds"] ?? 300),
          grace_seconds: Number(data["grace_seconds"] ?? 0),
        });
      case "sweep.pass_window_open":
        return sweep.passWindowOpen({
          total_wall_time: numberOrNull(data["total_wall_time"]),
          elapsed: Number(data["elapsed"] ?? 0),
          floor_seconds: Number(data["floor_seconds"] ?? 300),
          grace_seconds: Number(data["grace_seconds"] ?? 0),
        });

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
      case "runner.evaluation_rejection":
        return runner.evaluationRejection({
          is_mapping: Boolean(data["is_mapping"]),
          raw: data["raw"] ?? null,
        });
      case "runner.submission_records":
        return runner.submissionRecords({
          submission_type: String(data["submission_type"] ?? ""),
          value_sha256: String(data["value_sha256"] ?? ""),
          accepted: Boolean(data["accepted"]),
          score_delta: Number(data["score_delta"] ?? 0),
          completed: Boolean(data["completed"]),
          metadata: record(data["metadata"]),
          benchmark: String(data["benchmark"] ?? ""),
          run_id: String(data["run_id"] ?? ""),
          world_revision: Number(data["world_revision"] ?? 0),
        });
      case "runner.submission_artifacts":
        return runner.submissionArtifacts({
          submission_type: String(data["submission_type"] ?? ""),
          value_sha256: String(data["value_sha256"] ?? ""),
          accepted: Boolean(data["accepted"]),
          score_delta: Number(data["score_delta"] ?? 0),
          completed: Boolean(data["completed"]),
          metadata: record(data["metadata"]),
        });
      case "runner.build_result":
        return runner.buildBenchmarkResult({
          run_id: String(data["run_id"] ?? ""),
          case_id: String(data["case_id"] ?? ""),
          case_domain: String(data["case_domain"] ?? ""),
          case_difficulty: stringOrNull(data["case_difficulty"]),
          benchmark_type: String(data["benchmark_type"] ?? ""),
          session_metadata: record(data["session_metadata"]),
          agent_id: String(data["agent_id"] ?? ""),
          status: String(data["status"] ?? ""),
          termination_reason: stringOrNull(data["termination_reason"]),
          summary: record(data["summary"]),
          agent_report: record(data["agent_report"]),
          success: Boolean(data["success"]),
          score: Number(data["score"] ?? 0),
          message: data["message"] ?? null,
          milestones: record(data["milestones"]),
          evaluation: record(data["evaluation"]),
          submissions: records(data["submissions"]),
          cleanup: record(data["cleanup"]),
          world: record(data["world"]),
          network: record(data["network"]),
          progress: record(data["progress"]),
          duration_ms: Number(data["duration_ms"] ?? 0),
          agent_metrics: record(data["agent_metrics"]),
          started: Number(data["started"] ?? 0),
          runtimes: records(data["runtimes"]).map((item) => ({
            executor_id: String(item["executor_id"] ?? ""),
            session_id: String(item["session_id"] ?? ""),
            index: Number(item["index"] ?? 0),
            agent_id: String(item["agent_id"] ?? ""),
            model: stringOrNull(item["model"]),
            provider: stringOrNull(item["provider"]),
            prompt: stringOrNull(item["prompt"]),
            status: String(item["status"] ?? ""),
            completed: Boolean(item["completed"]),
            submissions: Number(item["submissions"] ?? 0),
            budget_used: record(item["budget_used"]),
            metrics: record(item["metrics"]),
            result_metrics: isRecord(item["result_metrics"])
              ? item["result_metrics"]
              : null,
            summary_present: Boolean(item["summary_present"]),
            summary_missing_sections: Array.isArray(item["summary_missing_sections"])
              ? item["summary_missing_sections"].map(String)
              : [],
            restart_briefs: records(item["restart_briefs"]),
            loop_snapshot: record(item["loop_snapshot"]),
            first_submission_at: numberOrNull(item["first_submission_at"]),
          })),
          competing: Boolean(data["competing"]),
        });
      case "runner.goal_spec":
        return runnerFlow.goalSpec({
          benchmark: String(data["benchmark"] ?? ""),
          case_id: String(data["case_id"] ?? ""),
          description: String(data["description"] ?? ""),
        });
      case "runner.target_specs":
        return runnerFlow.targetSpecs({
          targets: records(data["targets"]).map((item) => ({
            id: String(item["id"] ?? ""),
            address: String(item["address"] ?? ""),
            metadata: record(item["metadata"]),
          })),
        });
      case "runner.task_spec":
        return runnerFlow.taskSpec({
          case_id: String(data["case_id"] ?? ""),
          benchmark: String(data["benchmark"] ?? ""),
          difficulty: stringOrNull(data["difficulty"]),
          objective_description: String(data["objective_description"] ?? ""),
        });
      case "runner.start_events":
        return runnerFlow.startEvents({
          benchmark: String(data["benchmark"] ?? ""),
          case_id: String(data["case_id"] ?? ""),
          agent_id: String(data["agent_id"] ?? ""),
          seed: Number(data["seed"] ?? 0),
          world_revision: Number(data["world_revision"] ?? 0),
          competing: Boolean(data["competing"]),
          shared_findings: stringOrNull(data["shared_findings"]),
          runtimes: records(data["runtimes"]).map((item) => ({
            executor_id: String(item["executor_id"] ?? ""),
            session_id: String(item["session_id"] ?? ""),
            model: stringOrNull(item["model"]),
            root: String(item["root"] ?? ""),
          })),
        });
      case "runner.executor_start_events":
        return runnerFlow.executorStartEvents({
          executor_id: String(data["executor_id"] ?? ""),
          session_id: String(data["session_id"] ?? ""),
          model: stringOrNull(data["model"]),
          budgets: record(data["budgets"]),
          live_steer: Boolean(data["live_steer"]),
          typed_event_channel: String(data["typed_event_channel"] ?? ""),
          submission_channels: Array.isArray(data["submission_channels"])
            ? data["submission_channels"].map(String)
            : [],
        });
      case "runner.executor_finished_event":
        return runnerFlow.executorFinishedEvent({
          executor_id: String(data["executor_id"] ?? ""),
          status: String(data["status"] ?? ""),
          submissions: Number(data["submissions"] ?? 0),
        });
      case "runner.summary_incomplete_event":
        return runnerFlow.summaryIncompleteEvent({
          executor_id: String(data["executor_id"] ?? ""),
          has_file: Boolean(data["has_file"]),
          sections: Array.isArray(data["sections"]) ? data["sections"].map(String) : [],
        });
      case "runner.restart_plan":
        return runnerFlow.restartPlan({
          reason: String(data["reason"] ?? ""),
          restarts: Number(data["restarts"] ?? 0),
          brief: String(data["brief"] ?? ""),
          notes_count: Number(data["notes_count"] ?? 0),
          empty_sections: Array.isArray(data["empty_sections"])
            ? data["empty_sections"].map(String)
            : [],
          from_session: stringOrNull(data["from_session"]),
        });
      case "runner.restart_event":
        return runnerFlow.restartEvent({
          reason: String(data["reason"] ?? ""),
          from_session: stringOrNull(data["from_session"]),
          to_session: stringOrNull(data["to_session"]),
          degraded: Boolean(data["degraded"]),
          brief_chars: Number(data["brief_chars"] ?? 0),
          notes_count: Number(data["notes_count"] ?? 0),
          empty_sections: Array.isArray(data["empty_sections"])
            ? data["empty_sections"].map(String)
            : [],
          restart: numberOrNull(data["restart"]),
          error_type: stringOrNull(data["error_type"]),
          stage: stringOrNull(data["stage"]),
        });
      case "runner.race_error_event":
        return runnerFlow.raceErrorEvent({
          executor_id: String(data["executor_id"] ?? ""),
          error_type: String(data["error_type"] ?? ""),
          kind: data["kind"] === "stop_error" ? "stop_error" : "error",
        });
      case "runner.finalize_outcome":
        return runnerFlow.finalizeOutcome({
          evaluation: isRecord(data["evaluation"]) ? data["evaluation"] : null,
          evaluation_error: stringOrNull(data["evaluation_error"]),
          objective_completed: Boolean(data["objective_completed"]),
          timed_out: Boolean(data["timed_out"]),
          agent_budget_exceeded: data["agent_budget_exceeded"] ?? null,
          remaining_budget_fraction: Number(data["remaining_budget_fraction"] ?? 0),
        });
      case "runner.assemble_result":
        return runnerFlow.assembleRunResult({
          run_id: String(data["run_id"] ?? ""),
          case_id: String(data["case_id"] ?? ""),
          case_domain: String(data["case_domain"] ?? ""),
          case_difficulty: stringOrNull(data["case_difficulty"]),
          benchmark_type: String(data["benchmark_type"] ?? ""),
          session_metadata: record(data["session_metadata"]),
          agent_id: String(data["agent_id"] ?? ""),
          outcome: record(data["outcome"]),
          summary: record(data["summary"]),
          agent_report: record(data["agent_report"]),
          message: data["message"] ?? null,
          milestones: record(data["milestones"]),
          evaluation: record(data["evaluation"]),
          submissions: records(data["submissions"]),
          cleanup: record(data["cleanup"]),
          world: record(data["world"]),
          network: record(data["network"]),
          progress: record(data["progress"]),
          duration_ms: Number(data["duration_ms"] ?? 0),
          agent_metrics: record(data["agent_metrics"]),
          started: Number(data["started"] ?? 0),
          runtimes: records(data["runtimes"]).map((item) => ({
            executor_id: String(item["executor_id"] ?? ""),
            session_id: String(item["session_id"] ?? ""),
            index: Number(item["index"] ?? 0),
            agent_id: String(item["agent_id"] ?? ""),
            model: stringOrNull(item["model"]),
            provider: stringOrNull(item["provider"]),
            prompt: stringOrNull(item["prompt"]),
            status: String(item["status"] ?? ""),
            completed: Boolean(item["completed"]),
            submissions: Number(item["submissions"] ?? 0),
            budget_used: record(item["budget_used"]),
            metrics: record(item["metrics"]),
            result_present: Boolean(item["result_present"]),
            summary_present: Boolean(item["summary_present"]),
            summary_missing_sections: Array.isArray(item["summary_missing_sections"])
              ? item["summary_missing_sections"].map(String)
              : [],
            restart_briefs: records(item["restart_briefs"]),
            loop_snapshot: record(item["loop_snapshot"]),
            first_submission_at: numberOrNull(item["first_submission_at"]),
          })),
          competing: Boolean(data["competing"]),
        });
      case "runner.submission_proposed_event":
        return runnerFlow.submissionProposedEvent({
          submission_type: String(data["submission_type"] ?? ""),
          value_sha256: String(data["value_sha256"] ?? ""),
          executor_id: stringOrNull(data["executor_id"]),
        });
      case "runner.rejection_record":
        return runnerFlow.rejectionRecord({
          rejection_id: String(data["rejection_id"] ?? ""),
          failure_attributes: record(data["failure_attributes"]),
        });

      case "core.submission_observation":
        return runnerFlow.coreSubmissionObservation({
          attempted: Number(data["attempted"] ?? 0),
          accepted: Boolean(data["accepted"]),
          completed: Boolean(data["completed"]),
          value: String(data["value"] ?? ""),
        });
      case "core.evaluation_witness":
        return runnerFlow.coreEvaluationWitness({
          case_id: String(data["case_id"] ?? ""),
          objective: String(data["objective"] ?? ""),
          score: Number(data["score"] ?? 0),
        });
      case "core.case_result":
        return runnerFlow.coreCaseResult({
          run_id: String(data["run_id"] ?? ""),
          case_id: String(data["case_id"] ?? ""),
          error_type: stringOrNull(data["error_type"]),
          objective_closed: Boolean(data["objective_closed"]),
          reason: String(data["reason"] ?? ""),
          duration_ms: Number(data["duration_ms"] ?? 0),
          submissions_attempted: Number(data["submissions_attempted"] ?? 0),
          submissions_accepted: Number(data["submissions_accepted"] ?? 0),
          terminal_reason: stringOrNull(data["terminal_reason"]),
          verdict: stringOrNull(data["verdict"]),
          metrics: record(data["metrics"]),
          score: Number(data["score"] ?? 0),
        });
      case "core.context_observation":
        return runnerFlow.coreContextObservation({
          text: String(data["text"] ?? ""),
          revision: Number(data["revision"] ?? 0),
        });
      case "runner.teardown_failure":
        return runnerFlow.teardownFailure({
          error_type: String(data["error_type"] ?? ""),
        });
      case "core.statement":
        return runnerFlow.coreStatement({
          case_id: String(data["case_id"] ?? ""),
          benchmark: String(data["benchmark"] ?? ""),
          metadata: record(data["metadata"]),
        });
      case "arena.competition_state":
        return runnerFlow.competitionState({competition: record(data["competition"])});
      case "arena.select_run_cases":
        return runnerFlow.selectRunCases({
          cases: records(data["cases"]),
          challenge_ids: Array.isArray(data["challenge_ids"])
            ? data["challenge_ids"].map(String)
            : [],
          max_cases: numberOrNull(data["max_cases"]),
        });

      case "tsec.register_instance_outcome":
        return sweepFlow.registerInstanceOutcome({
          open: Array.isArray(data["open"]) ? data["open"].map(String) : [],
          code: String(data["code"] ?? ""),
          limit: Number(data["limit"] ?? 0),
        });
      case "tsec.start_retry_action":
        return sweepFlow.startRetryAction({
          error_name: String(data["error_name"] ?? ""),
          message: String(data["message"] ?? ""),
          resource_attempts: Number(data["resource_attempts"] ?? 0),
          resource_retries: Number(data["resource_retries"] ?? 0),
          conflict_attempts: Number(data["conflict_attempts"] ?? 0),
          conflict_attempts_limit: Number(data["conflict_attempts_limit"] ?? 0),
        });
      case "tsec.unique_flag_values":
        return sweepFlow.uniqueFlagValues(String(data["raw_jsonl"] ?? ""));
      case "tsec.retry_action":
        return sweepFlow.discoverAction({
          kind: stringOrNull(data["kind"]),
          attempt: Number(data["attempt"] ?? 0),
          attempts: Number(data["attempts"] ?? 0),
        });
      case "sweep.failure_plan":
        return sweepFlow.failurePlan({
          case_id: String(data["case_id"] ?? ""),
          kind: stringOrNull(data["kind"]),
          error_type: String(data["error_type"] ?? ""),
          conflict_streak: Number(data["conflict_streak"] ?? 0),
          cooldown_until: Number(data["cooldown_until"] ?? 0),
          now: Number(data["now"] ?? 0),
          conflict_streak_limit: Number(data["conflict_streak_limit"] ?? 0),
          conflict_cooldown_seconds: Number(data["conflict_cooldown_seconds"] ?? 0),
          fatal_kinds: Array.isArray(data["fatal_kinds"])
            ? data["fatal_kinds"].map(String)
            : [],
        });
      case "sweep.cooldown_message":
        return sweepFlow.cooldownMessage(Number(data["delay"] ?? 0));
      case "sweep.continuing_message":
        return sweepFlow.continuingMessage({
          case_id: String(data["case_id"] ?? ""),
          sessions_done: Number(data["sessions_done"] ?? 0),
          elapsed: Number(data["elapsed"] ?? 0),
          correct: Number(data["correct"] ?? 0),
        });
      case "sweep.conflict_wait_message":
        return sweepFlow.conflictWaitMessage({
          case_id: String(data["case_id"] ?? ""),
          wait: Number(data["wait"] ?? 0),
          attempt: Number(data["attempt"] ?? 0),
          limit: Number(data["limit"] ?? 0),
        });
      case "sweep.pass_message":
        return sweepFlow.passMessage({
          pass_index: Number(data["pass_index"] ?? 0),
          max_passes: Number(data["max_passes"] ?? 0),
          cases: Number(data["cases"] ?? 0),
          completed: Number(data["completed"] ?? 0),
        });
      case "sweep.scoreless_message":
        return sweepFlow.scorelessMessage(Number(data["count"] ?? 0));
      case "sweep.reaped_message":
        return sweepFlow.reapedMessage(Number(data["count"] ?? 0));
      case "sweep.teardown_failure_message":
        return sweepFlow.teardownFailureMessage({
          case_id: String(data["case_id"] ?? ""),
          error_name: String(data["error_name"] ?? ""),
        });
      case "tsec.discover_retry_message":
        return sweepFlow.discoverRetryMessage({
          error_name: String(data["error_name"] ?? ""),
          wait: Number(data["wait"] ?? 0),
          attempt: Number(data["attempt"] ?? 0),
          attempts: Number(data["attempts"] ?? 0),
        });
      case "tsec.preflight_retry_message":
        return sweepFlow.preflightRetryMessage({
          error_name: String(data["error_name"] ?? ""),
          wait: Number(data["wait"] ?? 0),
          attempt: Number(data["attempt"] ?? 0),
          attempts: Number(data["attempts"] ?? 0),
        });
      case "sweep.pass_outcome":
        return sweepFlow.passOutcome({
          pass_results: records(data["pass_results"]),
          pass_index: Number(data["pass_index"] ?? 0),
          max_passes: Number(data["max_passes"] ?? 0),
          cases: Number(data["cases"] ?? 0),
          zero_score_passes: Number(data["zero_score_passes"] ?? 0),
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
