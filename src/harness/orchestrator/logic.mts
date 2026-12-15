export type Fields = Record<string, unknown>;

function isRecord(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fail(name: string, message: string): never {
  const error = new Error(message);
  error.name = name;
  throw error;
}

function splitTraceLines(text: string): string[] {
  if (text === "") return [];
  const lines = text.split(/\r\n|\r|\n/);
  if (text.endsWith("\n") || text.endsWith("\r")) lines.pop();
  return lines;
}

export function remainingBudget(input: Fields): Fields {
  const budget = isRecord(input["budget"]) ? input["budget"] : {};
  const used = isRecord(input["used"]) ? input["used"] : {};
  const wallTime = Number(budget["wall_time"] ?? 0);
  const elapsed = Math.max(0, Math.ceil(Number(input["elapsed_seconds"] ?? 0)));
  const remainingWallTime = wallTime - elapsed;
  if (remainingWallTime <= 0) {
    fail("RuntimeError", "resume budget exhausted: wall_time");
  }
  const remaining: Fields = {wall_time: remainingWallTime};
  const spent: Record<string, number> = {
    max_tokens: Number(used["total_tokens"] ?? 0),
    max_model_calls: Number(used["model_calls"] ?? 0),
    max_tool_calls: Number(used["tool_calls"] ?? 0),
    max_cost_usd: Number(used["cost_usd"] ?? 0),
  };
  for (const field of ["max_tokens", "max_model_calls", "max_tool_calls", "max_cost_usd"]) {
    const rawLimit = budget[field];
    if (rawLimit === null || rawLimit === undefined) {
      remaining[field] = null;
    } else if (field === "max_cost_usd") {
      remaining[field] = Math.max(Number(rawLimit) - (spent[field] ?? 0), 1e-6);
    } else {
      remaining[field] = Math.max(
        Math.trunc(Number(rawLimit)) - Math.trunc(spent[field] ?? 0),
        1,
      );
    }
  }
  return remaining;
}

export function baseResult(input: Fields): Fields {
  const verification = isRecord(input["verification"]) ? input["verification"] : {};
  const success = Boolean(verification["success"]);
  const status = String(input["status"] ?? "");
  let terminationReason: string | null = null;
  if (status === "cancelled") terminationReason = "cancelled";
  else if (status === "error") terminationReason = "error";
  else if (status === "timeout") terminationReason = "timeout";
  else if (status === "budget_exceeded") terminationReason = "budget-exhausted";
  else if (success) terminationReason = "objective-complete";
  const gateway = isRecord(input["gateway"]) ? input["gateway"] : {};
  const milestones = verification["milestones"];
  return {
    schema_version: "harness/result/v2",
    run_id: String(input["run_id"] ?? ""),
    task_id: String(input["task_id"] ?? ""),
    agent_id: String(input["agent_id"] ?? ""),
    seed: Number(input["seed"] ?? 0),
    status,
    termination_reason: terminationReason,
    failure_class: String(input["failure_class"] ?? ""),
    success,
    score: Number(verification["score"] ?? 0.0),
    message: verification["message"] ?? null,
    milestones: isRecord(milestones) ? milestones : {},
    gateway: {
      enabled: Boolean(gateway["enabled"]),
      model_proxy: Boolean(gateway["model_proxy"]),
      docker_access: Boolean(gateway["docker_access"]),
    },
    metrics: isRecord(input["metrics"]) ? input["metrics"] : {},
    progress: isRecord(input["progress"]) ? input["progress"] : {},
    network: isRecord(input["network"]) ? input["network"] : {},
    versions: isRecord(input["versions"]) ? input["versions"] : {},
  };
}

export function traceEvents(input: Fields): Fields[] {
  const text = String(input["text"] ?? "");
  const lines = splitTraceLines(text);
  const truncatedTail = lines.length > 0 && !text.endsWith("\n") && !text.endsWith("\r");
  const events: Fields[] = [];
  for (let index = 0; index < lines.length; index += 1) {
    if (index === lines.length - 1 && truncatedTail) break;
    const line = lines[index] ?? "";
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch (error) {
      fail("ValueError", error instanceof Error ? error.message : "invalid JSON trace line");
    }
    if (!isRecord(parsed)) {
      fail("ValueError", "run trace contains a non-object event");
    }
    events.push(parsed);
  }
  return events;
}

export function startEvent(input: Fields): Fields {
  const rawEvents = input["events"];
  const events = Array.isArray(rawEvents) ? rawEvents : [];
  for (const item of events) {
    if (!isRecord(item) || item["type"] !== "run.started") continue;
    const data = item["data"];
    if (!isRecord(data)) break;
    return {...data, task_id: item["task_id"] ?? null};
  }
  fail("ValueError", "run trace has no valid run.started event");
}

export function formatRunId(input: Fields): string {
  const raw = String(input["now"] ?? "");
  const date = new Date(raw);
  if (Number.isNaN(date.getTime())) fail("ValueError", "invalid run timestamp");
  const pad = (value: number, width = 2): string => String(value).padStart(width, "0");
  const stamp =
    `${date.getUTCFullYear()}${pad(date.getUTCMonth() + 1)}${pad(date.getUTCDate())}` +
    `T${pad(date.getUTCHours())}${pad(date.getUTCMinutes())}${pad(date.getUTCSeconds())}Z`;
  const hex = String(input["hex"] ?? "");
  return `run_${stamp}_${hex.slice(0, 8)}`;
}

export function setupGuard(input: Fields): Fields {
  const executorCount = Number(input["executor_count"] ?? 0);
  const resumeRunDir = Boolean(input["resume_run_dir"]);
  const resumeWorldEvents = Boolean(input["resume_world_events"]);
  const runId = input["run_id"];
  if (executorCount > 1) {
    fail(
      "ValueError",
      "competing executor sessions are declared but not scheduled yet; " +
        "declare one executor or wait for PLN-04",
    );
  }
  if (resumeRunDir && resumeWorldEvents) {
    fail("ValueError", "resume_run_dir and resume_world_events are mutually exclusive");
  }
  if (resumeRunDir) {
    if (runId !== null && runId !== undefined) {
      fail("ValueError", "run_id cannot be set when resuming an existing run");
    }
    return {is_resume: true, run_id: null};
  }
  if (typeof runId === "string" && runId.length > 0) {
    if (!/^run_[A-Za-z0-9_-]{1,128}$/.test(runId) || /[\r\n]/.test(runId)) {
      fail("ValueError", "invalid run ID");
    }
    return {is_resume: false, run_id: runId};
  }
  return {is_resume: false, run_id: null};
}

export function resumeIdentity(input: Fields): null {
  if (input["started_task_sha256"] !== input["task_sha256"]) {
    fail("ValueError", "resume task hash does not match original run");
  }
  if (input["started_agent_sha256"] !== input["agent_sha256"]) {
    fail("ValueError", "resume agent hash does not match original run");
  }
  if (input["started_task_id"] !== input["task_id"]) {
    fail("ValueError", "resume task ID does not match original run");
  }
  return null;
}

function usageCount(budgetUsed: Fields, key: string): number {
  return Math.trunc(Number(budgetUsed[key] ?? 0));
}

export function resumePlan(input: Fields): Fields {
  if (Boolean(input["reconciled_actions"])) {
    fail("RuntimeError", "reconciled action history prevents automatic session resume");
  }
  const sessionId = input["agent_session_id"];
  if (typeof sessionId !== "string" || sessionId.length === 0) {
    fail("RuntimeError", "checkpoint has no resumable Pi session ID");
  }
  const used = isRecord(input["budget_used"]) ? input["budget_used"] : {};
  return {
    usage: {
      input_tokens: usageCount(used, "input_tokens"),
      output_tokens: usageCount(used, "output_tokens"),
      total_tokens: usageCount(used, "total_tokens"),
      model_calls: usageCount(used, "model_calls"),
      tool_calls: usageCount(used, "tool_calls"),
      cost_usd: Number(used["cost_usd"] ?? 0),
    },
  };
}

function phaseFailureClass(phase: string): string {
  if (phase === "environment_startup") return "environment_failure";
  if (phase === "gateway_startup") return "gateway_failure";
  if (phase === "agent_execution") return "solver_failure";
  return "harness_failure";
}

export function failureSetup(input: Fields): Fields {
  const stage = String(input["stage"] ?? "");
  const errorType = String(input["error_type"] ?? "");
  return {
    failure_class: phaseFailureClass(stage),
    verification: {
      success: false,
      score: 0.0,
      message: `${errorType} (details omitted)`,
      milestones: {},
    },
    trace: {error_type: errorType},
    metrics: {duration_ms: 0},
  };
}

export function failureRecord(input: Fields): Fields {
  const phase = String(input["phase"] ?? "");
  const runStatus = String(input["run_status"] ?? "");
  const errorType = String(input["error_type"] ?? "");
  const cancelled = Boolean(input["is_run_interrupted"]) || runStatus === "cancelled";
  let message: string;
  if (Boolean(input["is_cancelled_error"])) message = "run cancelled";
  else if (cancelled) message = String(input["message"] ?? "");
  else message = `${errorType} (details omitted)`;
  return {
    status: runStatus,
    failure_class: cancelled ? "cancelled" : phaseFailureClass(phase),
    verification: {
      success: false,
      score: 0.0,
      message,
      milestones: {},
    },
    trace: {error_type: errorType},
  };
}

export function failureDerive(input: Fields): string {
  const current = input["failure_class"];
  if (current !== null && current !== undefined) return String(current);
  const status = String(input["status"] ?? "");
  if (status === "timeout" || status === "budget_exceeded") return "solver_budget_exhaustion";
  const verdict = input["verdict"];
  if (isRecord(verdict) && verdict["status"] === "unavailable") return "verifier_unavailable";
  if (status === "cancelled") return "cancelled";
  if (status === "error") return "harness_failure";
  if (Boolean(input["verification_success"])) return "success";
  return "solver_failure";
}

export function initialVerification(): Fields {
  return {success: false, score: 0.0, message: "run did not complete", milestones: {}};
}

export function startTraceEvents(input: Fields): Fields[] {
  const events: Fields[] = [];
  if (Boolean(input["is_resume"])) {
    events.push({
      type: "run.resumed",
      data: {agent_session_id: input["agent_session_id"] ?? null},
    });
  } else {
    events.push({
      type: "run.started",
      data: {
        agent_id: input["agent_id"] ?? null,
        seed: input["seed"] ?? 0,
        gateway_enabled: Boolean(input["gateway_enabled"]),
        task_sha256: input["task_sha256"] ?? null,
        agent_sha256: input["agent_sha256"] ?? null,
        resumed_world: Boolean(input["resumed_world"]),
      },
    });
  }
  events.push({
    type: "run.phase",
    data: {previous: input["previous_phase"] ?? null, phase: input["phase"] ?? null},
  });
  return events;
}

export function gatewayStart(input: Fields): Fields {
  const enabled = Boolean(input["enabled"]);
  if (enabled && String(input["network"] ?? "") === "none") {
    fail("ValueError", "Pi network:none is incompatible with per-run Gateway");
  }
  return {enabled};
}

export function contextPlan(input: Fields): Fields {
  const gateway = isRecord(input["gateway"]) ? input["gateway"] : null;
  const resume = isRecord(input["resume"]) ? input["resume"] : null;
  const usagePath = gateway === null ? null : gateway["usage_path"];
  const sessionId = resume === null ? null : resume["agent_session_id"];
  return {
    seed: Number(input["seed"] ?? 0),
    gateway_url: gateway === null ? null : String(gateway["url"] ?? ""),
    gateway_token: gateway === null ? null : String(gateway["token"] ?? ""),
    gateway_usage_path:
      typeof usagePath === "string" && usagePath.length > 0 ? usagePath : null,
    resume_gateway_event_offset:
      resume === null ? 0 : Number(resume["gateway_event_offset"] ?? 0),
    resume_session_id: typeof sessionId === "string" ? sessionId : null,
  };
}

export function sessionStopPlan(input: Fields): Fields {
  const reason = input["reason"] ?? null;
  return {
    trace_type: "solver.decision",
    trace: {actor: "harness", data: {action: "stop", reason}},
    observation: {type: "solver.stop", data: {reason}},
    close_reason: `solver-stop:${reason === null ? "None" : String(reason)}`,
  };
}

export function sessionContextRestartPlan(input: Fields): Fields {
  const reason = input["reason"] ?? null;
  const briefChars = Number(input["brief_chars"] ?? 0);
  const brief = String(input["brief"] ?? "");
  const degraded = Boolean(input["degraded"]);
  return {
    trace: {
      type: "solver.context_restart",
      actor: "harness",
      data: {
        reason,
        from_session: null,
        to_session: null,
        brief_chars: briefChars,
        degraded,
      },
    },
    observation: {
      type: "solver.context_restart",
      data: {
        reason,
        brief_file: "carry-forward.md",
        brief_chars: briefChars,
        degraded,
        message: brief,
      },
    },
  };
}

export function sessionCloseErrorPlan(input: Fields): Fields {
  return {
    type: "agent.close_error",
    data: {
      error_type: input["error_type"] ?? null,
      message: input["message"] ?? null,
    },
  };
}

export function traceErrorData(input: Fields): Fields {
  const data: Fields = {error_type: input["error_type"] ?? null};
  if (Object.prototype.hasOwnProperty.call(input, "message")) {
    data["message"] = input["message"] ?? null;
  }
  return data;
}

export function agentOutcome(input: Fields): Fields {
  if (Boolean(input["timed_out"])) {
    return {
      kind: "timeout",
      verification: {
        success: false,
        score: 0.0,
        message: "agent exceeded wall-time budget",
        milestones: {},
      },
    };
  }
  const budgetExceeded = input["budget_exceeded"];
  const truthy =
    (typeof budgetExceeded === "string" && budgetExceeded.length > 0) ||
    (typeof budgetExceeded === "number" && budgetExceeded !== 0) ||
    budgetExceeded === true;
  if (truthy) {
    return {
      kind: "budget_exceeded",
      verification: {
        success: false,
        score: 0.0,
        message: `agent exceeded ${String(budgetExceeded)}`,
        milestones: {},
      },
    };
  }
  return {kind: "verify"};
}

export function verificationOutcome(input: Fields): Fields {
  if (!Boolean(input["available"])) {
    const errorType = String(input["error_type"] ?? "");
    return {
      available: false,
      verification: {
        success: false,
        score: 0.0,
        message: "task verifier unavailable",
        milestones: {},
      },
      verdict: {status: "unavailable", failure_type: errorType},
    };
  }
  const verification = isRecord(input["verification"]) ? input["verification"] : {};
  const milestones = verification["milestones"];
  return {
    available: true,
    verification,
    verdict: {
      success: Boolean(verification["success"]),
      score: Number(verification["score"] ?? 0.0),
      milestones: isRecord(milestones) ? milestones : {},
    },
  };
}

export function durationMs(input: Fields): number {
  return Math.max(0, Math.trunc(Number(input["elapsed_seconds"] ?? 0) * 1000));
}

export function finalMetrics(input: Fields): Fields {
  const usage = isRecord(input["usage"]) ? input["usage"] : {};
  return {
    duration_ms: durationMs(input),
    ...usage,
    refusal_count: Number(input["refusal_count"] ?? 0),
    consecutive_refusals: Number(input["consecutive_refusals"] ?? 0),
    last_refusal_reason: input["last_refusal_reason"] ?? null,
  };
}

export function runInterruptedData(input: Fields): Fields {
  return {message: input["message"] ?? null, checkpoint_preserved: true};
}

export function finalizationPlan(input: Fields): Fields {
  return {
    resumed: Boolean(input["resumed"]),
    outcome: {
      status: input["status"] ?? null,
      success: Boolean(input["success"]),
      failure_class: input["failure_class"] ?? null,
    },
  };
}

export function worldResumePlan(input: Fields): string {
  if (!Boolean(input["exists"])) {
    fail("FileNotFoundError", `resume world state not found: ${String(input["source"] ?? "")}`);
  }
  return String(input["suffix"] ?? "") === ".db" ? "sqlite" : "copy";
}

export function resumeAgents(input: Fields): null {
  if (!Boolean(input["has_pi"])) {
    fail("ValueError", "resume requires Pi configuration");
  }
  if (!Boolean(input["workspace_is_dir"])) {
    fail("ValueError", "agent workspace must be a real directory");
  }
  return null;
}

export function resumeDirectory(input: Fields): null {
  if (!Boolean(input["runs_root_exists"])) {
    fail("ValueError", "runs root does not exist");
  }
  if (Boolean(input["is_symlink"])) {
    fail("ValueError", "resume run directory cannot be a symlink");
  }
  if (
    String(input["resolved_parent"] ?? "") !== String(input["runs_root"] ?? "") ||
    !Boolean(input["resolved_is_dir"])
  ) {
    fail("ValueError", "resume run must be a direct child of runs root");
  }
  if (Boolean(input["result_exists"])) {
    fail("ValueError", "terminal run cannot be resumed");
  }
  if (!Boolean(input["trace_regular"])) {
    fail("ValueError", "run trace must be a regular file");
  }
  if (Boolean(input["finished"])) {
    fail("ValueError", "terminal run cannot be resumed");
  }
  return null;
}

export function sumUsage(input: Fields): Fields {
  const previous = isRecord(input["previous"]) ? input["previous"] : {};
  const current = isRecord(input["current"]) ? input["current"] : {};
  const numeric = (value: unknown): number =>
    typeof value === "number" && Number.isFinite(value) ? value : 0;
  const total: Fields = {};
  for (const field of [
    "input_tokens",
    "output_tokens",
    "total_tokens",
    "model_calls",
    "tool_calls",
    "cost_usd",
  ]) {
    total[field] = numeric(previous[field]) + numeric(current[field]);
  }
  return total;
}

export function finalSummary(input: Fields): Fields {
  const metrics = finalMetrics(input);
  const verification = isRecord(input["verification"]) ? input["verification"] : {};
  const failureClass = failureDerive({...input, verification_success: Boolean(verification["success"])});
  return {
    metrics,
    failure_class: failureClass,
    finalization: finalizationPlan({
      status: input["status"],
      success: Boolean(verification["success"]),
      failure_class: failureClass,
      resumed: Boolean(input["resumed"]),
    }),
  };
}
