import assert from "node:assert/strict";
import {test} from "node:test";
import {
  agentOutcome,
  contextPlan,
  durationMs,
  failureDerive,
  failureRecord,
  failureSetup,
  finalMetrics,
  finalSummary,
  finalizationPlan,
  formatRunId,
  gatewayStart,
  initialVerification,
  resumeAgents,
  resumeDirectory,
  resumeIdentity,
  resumePlan,
  runInterruptedData,
  sessionCloseErrorPlan,
  sessionContextRestartPlan,
  sessionStopPlan,
  setupGuard,
  startTraceEvents,
  sumUsage,
  traceErrorData,
  verificationOutcome,
  worldResumePlan,
} from "../../src/harness/orchestrator/logic.mts";
import {RpcEngine} from "../../src/harness/orchestrator/rpc.mts";

test("formatRunId formats a UTC stamp and slices the hex suffix", () => {
  assert.equal(
    formatRunId({now: "2026-12-15T01:02:03.456789+00:00", hex: "0123456789abcdef0123"}),
    "run_20261215T010203Z_01234567",
  );
  assert.throws(() => formatRunId({now: "not-a-date", hex: "abc"}), /invalid run timestamp/);
});

test("setupGuard enforces executor, resume and run ID rules", () => {
  assert.throws(
    () => setupGuard({executor_count: 2}),
    /competing executor sessions are declared but not scheduled yet/,
  );
  assert.throws(
    () => setupGuard({resume_run_dir: true, resume_world_events: true}),
    /mutually exclusive/,
  );
  assert.throws(
    () => setupGuard({resume_run_dir: true, run_id: "run_x"}),
    /run_id cannot be set when resuming/,
  );
  assert.deepEqual(setupGuard({resume_run_dir: true}), {is_resume: true, run_id: null});
  assert.deepEqual(setupGuard({run_id: "run_abc-1"}), {is_resume: false, run_id: "run_abc-1"});
  assert.throws(() => setupGuard({run_id: "bad id"}), /invalid run ID/);
  assert.throws(() => setupGuard({run_id: "run_abc\n"}), /invalid run ID/);
  assert.deepEqual(setupGuard({run_id: ""}), {is_resume: false, run_id: null});
  assert.deepEqual(setupGuard({}), {is_resume: false, run_id: null});
});

test("resumeIdentity checks task hash, agent hash and task ID in order", () => {
  const matching = {
    started_task_sha256: "t",
    task_sha256: "t",
    started_agent_sha256: "a",
    agent_sha256: "a",
    started_task_id: "id",
    task_id: "id",
  };
  assert.equal(resumeIdentity(matching), null);
  assert.throws(() => resumeIdentity({...matching, task_sha256: "x"}), /resume task hash/);
  assert.throws(() => resumeIdentity({...matching, agent_sha256: "x"}), /resume agent hash/);
  assert.throws(() => resumeIdentity({...matching, task_id: "other"}), /resume task ID/);
  assert.throws(() => resumeIdentity({task_sha256: "t"}), /resume task hash/);
});

test("resumePlan validates the checkpoint and parses recovered usage", () => {
  assert.throws(
    () => resumePlan({reconciled_actions: true, agent_session_id: "s"}),
    /reconciled action history prevents automatic session resume/,
  );
  assert.throws(
    () => resumePlan({reconciled_actions: false, agent_session_id: null}),
    /checkpoint has no resumable Pi session ID/,
  );
  assert.throws(
    () => resumePlan({reconciled_actions: false, agent_session_id: ""}),
    /checkpoint has no resumable Pi session ID/,
  );
  assert.deepEqual(
    resumePlan({
      reconciled_actions: false,
      agent_session_id: "s",
      budget_used: {
        input_tokens: 4,
        output_tokens: 5.9,
        total_tokens: 9,
        model_calls: 1,
        tool_calls: 2,
        cost_usd: 0.25,
      },
    }),
    {
      usage: {
        input_tokens: 4,
        output_tokens: 5,
        total_tokens: 9,
        model_calls: 1,
        tool_calls: 2,
        cost_usd: 0.25,
      },
    },
  );
  assert.deepEqual(resumePlan({reconciled_actions: false, agent_session_id: "s"}), {
    usage: {
      input_tokens: 0,
      output_tokens: 0,
      total_tokens: 0,
      model_calls: 0,
      tool_calls: 0,
      cost_usd: 0,
    },
  });
});

test("resumeAgents guards Pi configuration and workspace directory", () => {
  assert.throws(() => resumeAgents({has_pi: false}), /resume requires Pi configuration/);
  assert.throws(
    () => resumeAgents({has_pi: true, workspace_is_dir: false}),
    /agent workspace must be a real directory/,
  );
  assert.equal(resumeAgents({has_pi: true, workspace_is_dir: true}), null);
});

test("resumeDirectory maps facts to the same ordered errors", () => {
  const ok = {
    runs_root_exists: true,
    is_symlink: false,
    runs_root: "/runs",
    resolved_parent: "/runs",
    resolved_is_dir: true,
    result_exists: false,
    trace_regular: true,
    finished: false,
  };
  assert.equal(resumeDirectory(ok), null);
  assert.throws(
    () => resumeDirectory({...ok, runs_root_exists: false}),
    /runs root does not exist/,
  );
  assert.throws(
    () => resumeDirectory({...ok, is_symlink: true}),
    /resume run directory cannot be a symlink/,
  );
  assert.throws(
    () => resumeDirectory({...ok, resolved_parent: "/elsewhere"}),
    /resume run must be a direct child of runs root/,
  );
  assert.throws(
    () => resumeDirectory({...ok, resolved_is_dir: false}),
    /resume run must be a direct child of runs root/,
  );
  assert.throws(() => resumeDirectory({...ok, result_exists: true}), /terminal run cannot be resumed/);
  assert.throws(
    () => resumeDirectory({...ok, trace_regular: false}),
    /run trace must be a regular file/,
  );
  assert.throws(() => resumeDirectory({...ok, finished: true}), /terminal run cannot be resumed/);
});

test("failureSetup classifies setup stages and redacts error details", () => {
  for (const [stage, failureClass] of [
    ["environment_startup", "environment_failure"],
    ["gateway_startup", "gateway_failure"],
    ["agent_execution", "solver_failure"],
    ["setup", "harness_failure"],
  ]) {
    const outcome = failureSetup({stage, error_type: "RuntimeError"});
    assert.equal(outcome["failure_class"], failureClass);
    assert.deepEqual(outcome["verification"], {
      success: false,
      score: 0.0,
      message: "RuntimeError (details omitted)",
      milestones: {},
    });
    assert.deepEqual(outcome["trace"], {error_type: "RuntimeError"});
    assert.deepEqual(outcome["metrics"], {duration_ms: 0});
  }
});

test("failureRecord derives cancellation, class and verification message", () => {
  const cancelledError = failureRecord({
    phase: "gateway_startup",
    run_status: "cancelled",
    error_type: "CancelledError",
    is_cancelled_error: true,
    is_run_interrupted: false,
    message: "ignored",
  });
  assert.equal(cancelledError["failure_class"], "cancelled");
  assert.equal(cancelledError["status"], "cancelled");
  assert.equal((cancelledError["verification"] as Record<string, unknown>)["message"], "run cancelled");

  const interrupted = failureRecord({
    phase: "environment_startup",
    run_status: "cancelled",
    error_type: "RunInterrupted",
    is_cancelled_error: false,
    is_run_interrupted: true,
    message: "received SIGINT",
  });
  assert.equal(interrupted["failure_class"], "cancelled");
  assert.equal(
    (interrupted["verification"] as Record<string, unknown>)["message"],
    "received SIGINT",
  );

  const genericCancelled = failureRecord({
    phase: "agent_execution",
    run_status: "cancelled",
    error_type: "RuntimeError",
    is_cancelled_error: false,
    is_run_interrupted: false,
    message: "cancelled detail",
  });
  assert.equal(genericCancelled["failure_class"], "cancelled");
  assert.equal(
    (genericCancelled["verification"] as Record<string, unknown>)["message"],
    "cancelled detail",
  );

  const failed = failureRecord({
    phase: "agent_execution",
    run_status: "error",
    error_type: "RuntimeError",
    is_cancelled_error: false,
    is_run_interrupted: false,
    message: "secret",
  });
  assert.equal(failed["failure_class"], "solver_failure");
  assert.equal(
    (failed["verification"] as Record<string, unknown>)["message"],
    "RuntimeError (details omitted)",
  );
  assert.deepEqual(failed["trace"], {error_type: "RuntimeError"});
});

test("failureDerive selects the final failure class table", () => {
  assert.equal(failureDerive({failure_class: "success", status: "error"}), "success");
  assert.equal(failureDerive({failure_class: null, status: "timeout"}), "solver_budget_exhaustion");
  assert.equal(
    failureDerive({failure_class: null, status: "budget_exceeded"}),
    "solver_budget_exhaustion",
  );
  assert.equal(
    failureDerive({failure_class: null, status: "finished", verdict: {status: "unavailable"}}),
    "verifier_unavailable",
  );
  assert.equal(
    failureDerive({failure_class: null, status: "cancelled", verdict: "not-a-record"}),
    "cancelled",
  );
  assert.equal(failureDerive({failure_class: null, status: "error"}), "harness_failure");
  assert.equal(
    failureDerive({failure_class: null, status: "finished", verification_success: true}),
    "success",
  );
  assert.equal(failureDerive({status: "finished"}), "solver_failure");
});

test("initialVerification returns the untouched run placeholder", () => {
  assert.deepEqual(initialVerification(), {
    success: false,
    score: 0.0,
    message: "run did not complete",
    milestones: {},
  });
});

test("startTraceEvents builds started/resumed and phase events", () => {
  assert.deepEqual(
    startTraceEvents({
      is_resume: false,
      agent_id: "agent-1",
      seed: 42,
      gateway_enabled: true,
      task_sha256: "tsha",
      agent_sha256: "asha",
      resumed_world: true,
      previous_phase: "created",
      phase: "running",
    }),
    [
      {
        type: "run.started",
        data: {
          agent_id: "agent-1",
          seed: 42,
          gateway_enabled: true,
          task_sha256: "tsha",
          agent_sha256: "asha",
          resumed_world: true,
        },
      },
      {type: "run.phase", data: {previous: "created", phase: "running"}},
    ],
  );
  assert.deepEqual(
    startTraceEvents({is_resume: true, agent_session_id: "session-a", phase: "running"}),
    [
      {type: "run.resumed", data: {agent_session_id: "session-a"}},
      {type: "run.phase", data: {previous: null, phase: "running"}},
    ],
  );
  assert.deepEqual(startTraceEvents({is_resume: true}), [
    {type: "run.resumed", data: {agent_session_id: null}},
    {type: "run.phase", data: {previous: null, phase: null}},
  ]);
});

test("gatewayStart refuses network:none only when the Gateway is enabled", () => {
  assert.deepEqual(gatewayStart({enabled: true, network: "host"}), {enabled: true});
  assert.deepEqual(gatewayStart({enabled: false, network: "none"}), {enabled: false});
  assert.throws(
    () => gatewayStart({enabled: true, network: "none"}),
    /Pi network:none is incompatible with per-run Gateway/,
  );
});

test("contextPlan projects gateway and resume fields with defaults", () => {
  assert.deepEqual(contextPlan({seed: 3}), {
    seed: 3,
    gateway_url: null,
    gateway_token: null,
    gateway_usage_path: null,
    resume_gateway_event_offset: 0,
    resume_session_id: null,
  });
  assert.deepEqual(
    contextPlan({
      seed: 1,
      gateway: {url: "http://gw", token: "tok", usage_path: "/tmp/gw.jsonl"},
      resume: {gateway_event_offset: 7, agent_session_id: "pi-session"},
    }),
    {
      seed: 1,
      gateway_url: "http://gw",
      gateway_token: "tok",
      gateway_usage_path: "/tmp/gw.jsonl",
      resume_gateway_event_offset: 7,
      resume_session_id: "pi-session",
    },
  );
  assert.deepEqual(
    contextPlan({gateway: {}, resume: {agent_session_id: 5, gateway_event_offset: null}}),
    {
      seed: 0,
      gateway_url: "",
      gateway_token: "",
      gateway_usage_path: null,
      resume_gateway_event_offset: 0,
      resume_session_id: null,
    },
  );
});

test("sessionStopPlan and close-error plan format payloads", () => {
  assert.deepEqual(sessionStopPlan({reason: "budget_exhausted"}), {
    trace_type: "solver.decision",
    trace: {actor: "harness", data: {action: "stop", reason: "budget_exhausted"}},
    observation: {type: "solver.stop", data: {reason: "budget_exhausted"}},
    close_reason: "solver-stop:budget_exhausted",
  });
  assert.equal(sessionStopPlan({})["close_reason"], "solver-stop:None");
  assert.deepEqual(sessionCloseErrorPlan({error_type: "OSError", message: "boom"}), {
    type: "agent.close_error",
    data: {error_type: "OSError", message: "boom"},
  });
  assert.deepEqual(sessionCloseErrorPlan({}), {
    type: "agent.close_error",
    data: {error_type: null, message: null},
  });
});

test("sessionContextRestartPlan builds degraded trace and observation payloads", () => {
  assert.deepEqual(
    sessionContextRestartPlan({
      reason: "context_load",
      brief_chars: 123,
      brief: "carry forward",
      degraded: true,
    }),
    {
      trace: {
        type: "solver.context_restart",
        actor: "harness",
        data: {
          reason: "context_load",
          from_session: null,
          to_session: null,
          brief_chars: 123,
          degraded: true,
        },
      },
      observation: {
        type: "solver.context_restart",
        data: {
          reason: "context_load",
          brief_file: "carry-forward.md",
          brief_chars: 123,
          degraded: true,
          message: "carry forward",
        },
      },
    },
  );
  assert.deepEqual(sessionContextRestartPlan({}), {
    trace: {
      type: "solver.context_restart",
      actor: "harness",
      data: {reason: null, from_session: null, to_session: null, brief_chars: 0, degraded: false},
    },
    observation: {
      type: "solver.context_restart",
      data: {
        reason: null,
        brief_file: "carry-forward.md",
        brief_chars: 0,
        degraded: false,
        message: "",
      },
    },
  });
});

test("traceErrorData includes the optional message only when provided", () => {
  assert.deepEqual(traceErrorData({error_type: "OSError", message: "detail"}), {
    error_type: "OSError",
    message: "detail",
  });
  assert.deepEqual(traceErrorData({error_type: "OSError"}), {error_type: "OSError"});
  assert.deepEqual(traceErrorData({error_type: "OSError", message: null}), {
    error_type: "OSError",
    message: null,
  });
  assert.deepEqual(traceErrorData({}), {error_type: null});
});

test("agentOutcome maps timeout and budget exhaustion branches", () => {
  assert.deepEqual(agentOutcome({timed_out: true}), {
    kind: "timeout",
    verification: {
      success: false,
      score: 0.0,
      message: "agent exceeded wall-time budget",
      milestones: {},
    },
  });
  assert.deepEqual(agentOutcome({budget_exceeded: "max_tokens"}), {
    kind: "budget_exceeded",
    verification: {
      success: false,
      score: 0.0,
      message: "agent exceeded max_tokens",
      milestones: {},
    },
  });
  assert.equal(agentOutcome({budget_exceeded: 7})["kind"], "budget_exceeded");
  assert.equal(agentOutcome({budget_exceeded: true})["kind"], "budget_exceeded");
  assert.deepEqual(agentOutcome({budget_exceeded: ""}), {kind: "verify"});
  assert.deepEqual(agentOutcome({budget_exceeded: 0}), {kind: "verify"});
  assert.deepEqual(agentOutcome({budget_exceeded: false}), {kind: "verify"});
});

test("verificationOutcome handles unavailable and available verdicts", () => {
  assert.deepEqual(verificationOutcome({available: false, error_type: "VerifierError"}), {
    available: false,
    verification: {
      success: false,
      score: 0.0,
      message: "task verifier unavailable",
      milestones: {},
    },
    verdict: {status: "unavailable", failure_type: "VerifierError"},
  });
  assert.deepEqual(verificationOutcome({available: false}), {
    available: false,
    verification: {
      success: false,
      score: 0.0,
      message: "task verifier unavailable",
      milestones: {},
    },
    verdict: {status: "unavailable", failure_type: ""},
  });
  const available = {
    success: true,
    score: 100.0,
    message: "ok",
    milestones: {flag: true},
  };
  assert.deepEqual(verificationOutcome({available: true, verification: available}), {
    available: true,
    verification: available,
    verdict: {success: true, score: 100, milestones: {flag: true}},
  });
  assert.deepEqual(verificationOutcome({available: true}), {
    available: true,
    verification: {},
    verdict: {success: false, score: 0, milestones: {}},
  });
  assert.deepEqual(verificationOutcome({available: true, verification: {milestones: "bad"}}), {
    available: true,
    verification: {milestones: "bad"},
    verdict: {success: false, score: 0, milestones: {}},
  });
});

test("durationMs and finalMetrics compute elapsed milliseconds envelope", () => {
  assert.equal(durationMs({elapsed_seconds: 1.5}), 1500);
  assert.equal(durationMs({elapsed_seconds: -2}), 0);
  assert.equal(durationMs({}), 0);
  assert.deepEqual(
    finalMetrics({
      elapsed_seconds: 2.5,
      usage: {input_tokens: 1, total_tokens: 2, cost_usd: 0.5},
      refusal_count: 3,
      consecutive_refusals: 1,
      last_refusal_reason: "content_filter",
    }),
    {
      duration_ms: 2500,
      input_tokens: 1,
      total_tokens: 2,
      cost_usd: 0.5,
      refusal_count: 3,
      consecutive_refusals: 1,
      last_refusal_reason: "content_filter",
    },
  );
  assert.deepEqual(finalMetrics({}), {
    duration_ms: 0,
    refusal_count: 0,
    consecutive_refusals: 0,
    last_refusal_reason: null,
  });
});

test("runInterruptedData and finalizationPlan format envelopes", () => {
  assert.deepEqual(runInterruptedData({message: "received SIGTERM"}), {
    message: "received SIGTERM",
    checkpoint_preserved: true,
  });
  assert.deepEqual(runInterruptedData({}), {message: null, checkpoint_preserved: true});
  assert.deepEqual(
    finalizationPlan({status: "finished", success: true, failure_class: "success", resumed: true}),
    {resumed: true, outcome: {status: "finished", success: true, failure_class: "success"}},
  );
  assert.deepEqual(finalizationPlan({}), {
    resumed: false,
    outcome: {status: null, success: false, failure_class: null},
  });
});

test("worldResumePlan rejects a missing source and chooses sqlite or copy", () => {
  assert.throws(
    () => worldResumePlan({exists: false, suffix: ".db", source: "/runs/world.db"}),
    /resume world state not found: \/runs\/world\.db/,
  );
  assert.equal(worldResumePlan({exists: true, suffix: ".db"}), "sqlite");
  assert.equal(worldResumePlan({exists: true, suffix: ".jsonl"}), "copy");
  assert.equal(worldResumePlan({exists: true}), "copy");
});

test("RPC engine dispatches every orchestrator planning operation", () => {
  const engine = new RpcEngine();
  const calls: Array<[string, Record<string, unknown>]> = [
    ["run.new_id", {now: "2026-12-15T01:02:03+00:00", hex: "abcdef0123456789"}],
    ["run.setup", {run_id: "run_abc"}],
    ["resume.identity", {
      started_task_sha256: "t", task_sha256: "t", started_agent_sha256: "a",
      agent_sha256: "a", started_task_id: "id", task_id: "id",
    }],
    ["resume.plan", {reconciled_actions: false, agent_session_id: "s", budget_used: {}}],
    ["resume.agents", {has_pi: true, workspace_is_dir: true}],
    ["resume.directory", {
      runs_root_exists: true, is_symlink: false, runs_root: "/r", resolved_parent: "/r",
      resolved_is_dir: true, result_exists: false, trace_regular: true, finished: false,
    }],
    ["failure.setup", {stage: "setup", error_type: "RuntimeError"}],
    ["failure.record", {phase: "setup", run_status: "error", error_type: "RuntimeError"}],
    ["failure.derive", {failure_class: null, status: "finished", verification_success: true}],
    ["verification.initial", {}],
    ["verification.outcome", {available: true, verification: {success: true, score: 1}}],
    ["run.trace_setup", {is_resume: false, agent_id: "a"}],
    ["gateway.start", {enabled: false}],
    ["run.context_plan", {seed: 1}],
    ["session.stop_plan", {reason: "stop"}],
    ["session.context_restart_plan", {reason: "context_load", brief: "b"}],
    ["session.close_error", {error_type: "OSError", message: "boom"}],
    ["trace.error_data", {error_type: "OSError"}],
    ["run.agent_outcome", {timed_out: false, budget_exceeded: null}],
    ["metrics.duration", {elapsed_seconds: 1}],
    ["run.metrics", {usage: {input_tokens: 1}}],
    ["run.interrupted", {message: "msg"}],
    ["run.finalization", {status: "finished", success: true}],
    ["world_resume.plan", {exists: true, suffix: ".db"}],
  ];
  for (const [op, args] of calls) {
    assert.doesNotThrow(() => engine.handle(op, args), op);
  }
  assert.throws(() => engine.handle("gateway.start", {enabled: true, network: "none"}), /incompatible/);
  assert.throws(() => engine.handle("world_resume.plan", {exists: false, source: "/x"}), /not found/);
});


test("usage sums combine previous metrics with per-session deltas", () => {
  assert.deepEqual(sumUsage({
    previous: {
      input_tokens: 4,
      output_tokens: 5,
      total_tokens: 9,
      model_calls: 1,
      tool_calls: 2,
      cost_usd: 0.01,
    },
    current: {input_tokens: 1, output_tokens: 2, total_tokens: 3, tool_calls: 1, cost_usd: 0.02},
  }), {
    input_tokens: 5,
    output_tokens: 7,
    total_tokens: 12,
    model_calls: 1,
    tool_calls: 3,
    cost_usd: 0.03,
  });
  assert.deepEqual(sumUsage({previous: "bad", current: null}), {
    input_tokens: 0,
    output_tokens: 0,
    total_tokens: 0,
    model_calls: 0,
    tool_calls: 0,
    cost_usd: 0,
  });
  assert.equal(sumUsage({previous: {cost_usd: Number.NaN}, current: {cost_usd: 2}})["cost_usd"], 2);
});

test("final summaries derive metrics, failure class and finalization together", () => {
  const completed = finalSummary({
    status: "finished",
    failure_class: null,
    verdict: null,
    verification: {success: true, score: 100},
    resumed: true,
    elapsed_seconds: 1.5,
    usage: {total_tokens: 7, model_calls: 1},
    refusal_count: 0,
    consecutive_refusals: 0,
    last_refusal_reason: null,
  });
  assert.equal(completed["failure_class"], "success");
  assert.equal((completed["metrics"] as Record<string, unknown>)["duration_ms"], 1500);
  assert.deepEqual(completed["finalization"], {
    resumed: true,
    outcome: {status: "finished", success: true, failure_class: "success"},
  });
  const failed = finalSummary({
    status: "error",
    failure_class: "environment_failure",
    verification: {success: false},
    resumed: false,
    elapsed_seconds: Number.NaN,
    usage: null,
  });
  assert.equal(failed["failure_class"], "environment_failure");
  assert.deepEqual(failed["finalization"], {
    resumed: false,
    outcome: {status: "error", success: false, failure_class: "environment_failure"},
  });
  const cancelled = finalSummary({
    status: "cancelled",
    failure_class: null,
    verdict: null,
    verification: {success: false},
    resumed: false,
    elapsed_seconds: 0,
  });
  assert.equal(cancelled["failure_class"], "cancelled");
  assert.equal((cancelled["metrics"] as Record<string, unknown>)["duration_ms"], 0);
});
