import assert from "node:assert/strict";
import {test} from "node:test";
import {
  DEFAULT_RESTART_CONSTANTS,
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
} from "../../src/harness/progress/logic.mts";
import {RpcEngine, encodeError} from "../../src/harness/progress/rpc.mts";

function state(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    event_count: 0,
    last_event_type: null,
    last_event_id: null,
    active_goal: null,
    tool_calls: 0,
    model_calls: 0,
    budget_used: {},
    budget_limits: {},
    completion_claims: [],
    claimed_completed_subgoals: [],
    blocked_subgoals: [],
    claims: [],
    hypotheses: {},
    active_actions: {},
    failed_skill_counts: {},
    failure_count: 0,
    no_progress_count: 0,
    unconfirmed_progress: 0,
    verified_actions: 0,
    evidence_confirmed: 0,
    capability_acquired: 0,
    goal_advanced: 0,
    contradicted_actions: 0,
    pending_actions: 0,
    unavailable_actions: 0,
    execution_succeeded: 0,
    context_restarts: 0,
    tool_calls_at_last_restart: 0,
    context_tokens_final: 0,
    context_tokens_at_restart: 0,
    context_window_tokens: 0,
    consecutive_tool_failures: 0,
    refusal_count: 0,
    consecutive_refusals: 0,
    accepted_submissions: 0,
    rejected_submissions: 0,
    submissions_attempted: 0,
    objective_completed: false,
    wall_time_grace_seconds: 0.0,
    last_action: null,
    ...overrides,
  };
}

function event(type: string, data: Record<string, unknown> = {}, id: string | null = null) {
  return {type, data, event_id: id};
}

test("recordEvent counts tool calls, results and failure streaks", () => {
  let current = state({
    action_intent: {skill_id: "recon", action_id: "action-1"},
    expected_observation: "old",
  });
  current = recordEvent(current, event("tool.call", {
    tool: "bash",
    tool_call_id: "call-1",
    expected_observation: "new",
  }, "e1"));
  assert.equal(current["event_count"], 1);
  assert.equal(current["last_event_type"], "tool.call");
  assert.equal(current["last_event_id"], "e1");
  assert.deepEqual(current["last_action"], {
    tool: "bash",
    tool_call_id: "call-1",
    status: "running",
    skill_id: "recon",
  });
  assert.equal(current["tool_calls"], 1);
  assert.equal(current["expected_observation"], "new");
  assert.equal(current["actual_observation"], null);
  assert.ok((current["active_actions"] as Record<string, unknown>)["call-1"]);

  current = recordEvent(current, event("tool.call", {}));
  assert.equal((current["last_action"] as Record<string, unknown>)["tool"], null);
  assert.equal((current["last_action"] as Record<string, unknown>)["tool_call_id"], null);
  assert.equal(current["expected_observation"], "new");

  current = recordEvent(current, event("tool.result", {
    tool: "bash",
    tool_call_id: "call-1",
    observation: "done",
  }));
  assert.deepEqual(current["last_action"], {
    tool: "bash",
    tool_call_id: "call-1",
    status: "succeeded",
    skill_id: "recon",
  });
  assert.equal(current["actual_observation"], "done");
  assert.equal(current["execution_succeeded"], 1);
  assert.equal(current["consecutive_tool_failures"], 0);
  assert.equal(current["unconfirmed_progress"], 1);
  assert.deepEqual(current["active_actions"], {});

  for (const index of [0, 1]) {
    current = recordEvent(current, event("tool.result", {
      tool: "bash",
      tool_call_id: `fail-${index}`,
      is_error: true,
    }));
  }
  assert.equal(current["failure_count"], 2);
  assert.equal(current["consecutive_tool_failures"], 2);
  assert.equal(current["no_progress_count"], 2);
  assert.equal(current["last_failed_tool"], "bash");
  assert.deepEqual(current["failed_skill_counts"], {recon: 2});
  assert.equal(current["unconfirmed_progress"], 3);

  current = recordEvent(current, event("tool.result", {
    is_error: true,
    tool_call_id: "non-string-active",
  }));
  assert.equal(current["last_failed_tool"], "bash");

  current = recordEvent(current, {
    type: "tool.result",
    data: {is_error: 0, tool: 7, tool_call_id: "numeric-tool"},
    event_id: "e-num",
  });
  assert.equal((current["last_action"] as Record<string, unknown>)["tool"], 7);
  assert.equal((current["last_action"] as Record<string, unknown>)["status"], "succeeded");

  current = recordEvent(current, event("tool.result", {is_error: false, observation: ""}));
  assert.equal(current["last_action"] !== null, true);
  current = recordEvent(current, event("unknown.event", {x: 1}, "u1"));
  assert.equal(current["last_event_type"], "unknown.event");
  assert.equal(current["last_event_id"], "u1");
});

test("recordEvent applies progress updates, claims and model telemetry", () => {
  let current = state({
    active_goal: "goal:main",
    tool_calls: 2,
    model_calls: 0,
    budget_used: {},
    budget_limits: {},
  });
  current = recordEvent(current, event("progress.updated", {
    current_subgoal: "sub-a",
    completed_subgoal: "",
    objective_completed: true,
    goal_id: true,
    blocked_subgoal: "blocked",
    confirmed_fact: "",
    expected_observation: "expected",
    actual_observation: "actual",
    hypothesis: {
      id: "hyp-1",
      extra: "ignored",
      evidence_for: ["a"],
    },
    made_progress: false,
  }));
  assert.equal(current["current_subgoal"], "sub-a");
  assert.deepEqual(current["claimed_completed_subgoals"], [""]);
  assert.deepEqual(current["completion_claims"], ["True"]);
  assert.deepEqual(current["blocked_subgoals"], ["blocked"]);
  assert.deepEqual(current["claims"], [""]);
  assert.equal(current["expected_observation"], "expected");
  assert.equal(current["actual_observation"], "actual");
  const hypothesis = (current["hypotheses"] as Record<string, Record<string, unknown>>)["hyp-1"];
  assert.deepEqual(hypothesis, {
    id: "hyp-1",
    statement: null,
    status: "open",
    confidence: null,
    evidence_for: ["a"],
    evidence_against: [],
  });
  assert.equal(current["no_progress_count"], 1);
  assert.equal(current["unconfirmed_progress"], 1);

  current = recordEvent(current, event("progress.updated", {
    current_subgoal: null,
    subgoal: "fallback-ignored",
    completed_subgoal: "",
    blocked_subgoal: "blocked",
    confirmed_fact: "",
    expected_observation: "",
    actual_observation: "",
    hypothesis: {id: 1},
    made_progress: true,
  }));
  assert.equal(current["current_subgoal"], "sub-a");
  assert.equal(current["expected_observation"], "expected");
  assert.equal(current["no_progress_count"], 1);

  current = recordEvent(current, event("progress.updated", {
    subgoal: "sub-b",
    objective_completed: true,
  }));
  assert.equal(current["current_subgoal"], "sub-b");
  assert.deepEqual(current["completion_claims"], ["True", "goal:main"]);

  current = recordEvent(current, event("progress.updated", {
    objective_completed: true,
  }));
  assert.deepEqual(current["completion_claims"], ["True", "goal:main"]);

  let noGoal = recordEvent(state(), event("progress.updated", {objective_completed: true}));
  assert.deepEqual(noGoal["completion_claims"], ["objective"]);

  current = recordEvent(current, event("goal.completed", {goal_id: "goal:main"}));
  assert.deepEqual(current["completion_claims"], ["True", "goal:main"]);
  current = recordEvent(current, event("goal.completed", {goal_id: "other"}));
  assert.equal((current["completion_claims"] as unknown[]).includes("other"), true);
  current = recordEvent(current, event("goal.completed", {}));
  assert.equal((current["completion_claims"] as unknown[]).length, 3);
  current = recordEvent(state({active_goal: 123}), event("goal.completed", {}));
  assert.deepEqual(current["completion_claims"], []);
  for (const activeGoal of [["x"], {a: 1}, 1n]) {
    current = recordEvent(state({active_goal: activeGoal}), event("goal.completed", {}));
    assert.deepEqual(current["completion_claims"], []);
  }
  const sparseActive = recordEvent(state({active_actions: []}), event("tool.call", {tool_call_id: "c"}));
  assert.ok((sparseActive["active_actions"] as Record<string, unknown>)["c"]);
  const sparseClaims = recordEvent(state({completion_claims: null}), event("goal.completed", {goal_id: "g"}));
  assert.deepEqual(sparseClaims["completion_claims"], ["g"]);

  let response = recordEvent(state(), event("model.response", {
    refusal: true,
    refusal_reason: "filter",
  }));
  assert.equal(response["refusal_count"], 1);
  assert.equal(response["consecutive_refusals"], 1);
  assert.equal(response["last_refusal_reason"], "filter");
  response = recordEvent(response, event("model.response", {refusal: true, refusal_reason: ""}));
  assert.equal(response["last_refusal_reason"], "refusal");
  response = recordEvent(response, event("model.response", {refusal: true, refusal_reason: 3}));
  assert.equal(response["last_refusal_reason"], "refusal");
  response = recordEvent(response, event("model.response", {refusal: false}));
  assert.equal(response["consecutive_refusals"], 0);
  assert.equal(response["last_refusal_reason"], null);

  let requests = recordEvent(state(), event("model.request", {}));
  assert.equal(requests["model_calls"], 1);
  requests = recordEvent(requests, event("model.request", {count: 3}));
  assert.equal(requests["model_calls"], 4);
  for (const count of [false, 0, -1, 1.5, "2", null]) {
    const next = recordEvent(state(), event("model.request", {count}));
    assert.equal(next["model_calls"], 0);
  }
  const boolTrue = recordEvent(state(), event("model.request", {count: true}));
  assert.equal(boolTrue["model_calls"], 1);

  let usage = recordEvent(state(), event("model.usage", {
    total_tokens: 10,
    cost_usd: 0.5,
    input_tokens: 6,
    cache_read_tokens: 4,
  }));
  assert.deepEqual(usage["budget_used"], {tokens: 10, cost_usd: 0.5});
  assert.equal(usage["context_tokens_final"], 10);
  usage = recordEvent(usage, event("model.usage", {total_tokens: 5}));
  assert.equal((usage["budget_used"] as Record<string, number>)["tokens"], 15);
  usage = recordEvent(usage, event("model.usage", {total_tokens: true, cost_usd: false}));
  assert.deepEqual(usage["budget_used"], {tokens: 16, cost_usd: 0.5});
  usage = recordEvent(usage, event("model.usage", {
    total_tokens: -1,
    cost_usd: "bad",
    input_tokens: true,
    cache_read_tokens: -1,
  }));
  assert.equal(usage["context_tokens_final"], 10);
  assert.equal((usage["budget_used"] as Record<string, number>)["tokens"], 16);
});

test("intents, verifications, submissions and trusted progress", () => {
  let current = recordIntent(state({actual_observation: "old"}), {
    action_id: "a1",
    skill_id: "recon",
    subgoal_id: "sub",
    expected_observations: ["first", "second"],
    description: "d",
    success_conditions: [],
    replan_conditions: [],
    schema_version: "harness/action-intent/v1",
    tool: null,
  });
  assert.equal(current["current_subgoal"], "sub");
  assert.equal(current["expected_observation"], "first");
  assert.equal(current["actual_observation"], null);
  assert.equal((current["action_intent"] as Record<string, unknown>)["action_id"], "a1");

  current = recordIntent(state({current_subgoal: "keep"}), {
    action_id: "a2",
    subgoal_id: "",
    expected_observations: [],
  });
  assert.equal(current["current_subgoal"], "keep");
  assert.equal(current["expected_observation"], null);

  let verified = recordVerification(state({
    last_action: {status: "succeeded"},
    no_progress_count: 3,
    unconfirmed_progress: 4,
  }), {status: "verified"});
  assert.equal(verified["verified_actions"], 1);
  assert.equal(verified["evidence_confirmed"], 1);
  assert.equal(verified["no_progress_count"], 0);
  assert.equal(verified["unconfirmed_progress"], 0);
  assert.deepEqual(verified["last_verification"], {status: "verified"});

  let contradicted = recordVerification(state({last_action: {status: "failed"}}), {
    status: "contradicted",
  });
  assert.equal(contradicted["contradicted_actions"], 1);
  assert.equal(contradicted["failure_count"], 0);
  assert.equal(contradicted["no_progress_count"], 0);
  assert.equal(contradicted["unconfirmed_progress"], 1);
  contradicted = recordVerification(state({last_action: null}), {status: "contradicted"});
  assert.equal(contradicted["failure_count"], 1);
  assert.equal(contradicted["no_progress_count"], 1);
  assert.equal(recordVerification(state(), {status: "pending"})["pending_actions"], 1);
  assert.equal(recordVerification(state(), {status: "unavailable"})["unavailable_actions"], 1);
  assert.equal(recordVerification(state(), {status: "other"})["verified_actions"], 0);

  let submission = recordSubmission(state({no_progress_count: 2, unconfirmed_progress: 3}), true);
  assert.equal(submission["submissions_attempted"], 1);
  assert.equal(submission["accepted_submissions"], 1);
  assert.equal(submission["no_progress_count"], 0);
  assert.equal(submission["unconfirmed_progress"], 0);
  submission = recordSubmission(state({no_progress_count: 2, unconfirmed_progress: 3}), 0);
  assert.equal(submission["rejected_submissions"], 1);
  assert.equal(submission["failure_count"], 1);
  assert.equal(submission["no_progress_count"], 3);
  assert.equal(submission["unconfirmed_progress"], 4);

  let trusted = state({no_progress_count: 2, unconfirmed_progress: 3});
  trusted = recordTrustedProgress(trusted, "evidence_confirmed");
  assert.equal(trusted["evidence_confirmed"], 1);
  assert.equal(trusted["no_progress_count"], 0);
  trusted = recordTrustedProgress(trusted, "capability_acquired");
  assert.equal(trusted["capability_acquired"], 1);
  trusted = recordTrustedProgress(trusted, "goal_advanced");
  assert.equal(trusted["goal_advanced"], 1);
  assert.throws(
    () => recordTrustedProgress(state(), "objective_completed"),
    /authorized ObjectiveVerdict/,
  );
  assert.throws(
    () => recordTrustedProgress(state(), "bogus"),
    /unknown trusted progress kind: bogus/,
  );
  assert.throws(() => recordTrustedProgress(state(), null as unknown as string), /None/);
  assert.throws(() => recordTrustedProgress(state(), {} as unknown as string), /Object/);

  let objective = recordObjectiveVerdict(state({no_progress_count: 1, unconfirmed_progress: 2}), {
    status: "verified",
  });
  assert.equal(objective["objective_completed"], true);
  assert.equal(objective["no_progress_count"], 0);
  assert.equal(objective["unconfirmed_progress"], 0);
  objective = recordObjectiveVerdict(state({no_progress_count: 1}), {status: "contradicted"});
  assert.equal(objective["objective_completed"], false);
  assert.equal(objective["no_progress_count"], 1);

  const restarted = recordContextRestart(state({
    context_restarts: 1,
    tool_calls: 7,
    context_tokens_final: 99,
  }));
  assert.equal(restarted["context_restarts"], 2);
  assert.equal(restarted["tool_calls_at_last_restart"], 7);
  assert.equal(restarted["context_tokens_at_restart"], 99);
});

test("context pressure triggers and telemetry lines", () => {
  assert.equal(contextLoadFraction(state()), 0);
  assert.equal(contextLoadFraction(state({context_window_tokens: 100, context_tokens_final: 250})), 1);
  assert.equal(contextLoadFraction(state({context_window_tokens: 100, context_tokens_final: 40})), 0.4);

  assert.equal(contextRestartDue(state({objective_completed: true})), null);
  assert.equal(contextRestartDue(state({context_restarts: 2})), null);
  assert.equal(contextRestartDue(state({tool_calls: 300})), "tool_calls");
  assert.equal(contextRestartDue(state({tool_calls: 300}), {
    CONTEXT_RESTART_TOOL_CALLS: 10,
    CONTEXT_RESTART_BUDGET_FRACTION: 0.5,
    CONTEXT_RESTART_TOKENS: 100,
    CONTEXT_COMPACTION_FRACTION: 0.5,
    CONTEXT_RESTART_LOAD_FRACTION: 0.8,
    MAX_CONTEXT_RESTARTS: 1,
  }), "tool_calls");
  assert.equal(contextRestartDue(state({tool_calls: 6, budget_limits: {max_tool_calls: 10}})), "tool_call_budget");
  assert.equal(contextRestartDue(state({tool_calls: 5, budget_limits: {max_tool_calls: 10}})), null);
  assert.equal(contextRestartDue(state({tool_calls: 0, budget_limits: {max_tool_calls: 0}})), null);
  assert.equal(contextRestartDue(state({
    context_window_tokens: 100_000,
    context_tokens_final: 70_000,
  })), "context_load");
  assert.equal(contextRestartDue(state({
    context_window_tokens: 100_000,
    context_tokens_final: 70_000,
    context_tokens_at_restart: 70_000,
  })), null);
  assert.equal(contextRestartDue(state({context_tokens_final: 150_000})), "context_pressure");
  assert.equal(contextRestartDue(state({context_tokens_final: 149_999})), null);
  assert.equal(contextRestartDue(state({
    context_window_tokens: 400_000,
    context_tokens_final: 150_000,
  })), null);
  assert.equal(contextRestartDue(state({
    context_window_tokens: 400_000,
    context_tokens_final: 280_000,
  })), "context_load");
  assert.equal(contextRestartDue(state({
    context_window_tokens: 400_000,
    context_tokens_final: 300_000,
  })), "context_load");
  assert.equal(contextRestartDue(state({context_tokens_final: 150_000}), {MAX_CONTEXT_RESTARTS: "x"}), "context_pressure");
  assert.equal(DEFAULT_RESTART_CONSTANTS.CONTEXT_RESTART_TOOL_CALLS, 300);

  assert.equal(contextCompactionDue(state({context_window_tokens: 100, context_tokens_final: 40})), true);
  assert.equal(contextCompactionDue(state({context_window_tokens: 100, context_tokens_final: 39})), false);
  assert.equal(contextCompactionDue(state(), {CONTEXT_COMPACTION_FRACTION: 0.5}), false);

  assert.equal(formatSecondsValue(0), "0s");
  assert.equal(formatSecondsValue(59.9), "59s");
  assert.equal(formatSecondsValue(-5), "0s");
  assert.equal(formatSecondsValue(60), "1m00s");
  assert.equal(formatSecondsValue(672), "11m12s");
  assert.equal(formatSecondsValue(3599), "59m59s");
  assert.equal(formatSecondsValue(3600), "1h00m");
  assert.equal(formatSecondsValue(3661), "1h01m");

  const telemetry = agentTelemetryLines(state({
    context_window_tokens: 800,
    context_tokens_final: 100,
    consecutive_tool_failures: 2,
    last_failed_tool: "bash",
    last_verification: {status: "verified"},
  }));
  assert.deepEqual(telemetry, [
    "context load 12% (100 / 800 tokens)",
    "consecutive tool failures: 2 (last: bash)",
    "last action verification: verified",
  ]);
  assert.deepEqual(agentTelemetryLines(state({
    context_window_tokens: 100_000,
    context_tokens_final: 45_000,
    consecutive_tool_failures: 1,
    last_verification: {status: ""},
  })), [
    "context load 45% (45000 / 100000 tokens)",
    "compaction advisory reached at 40%; the Harness restarts the session at 70%",
    "consecutive tool failures: 1",
  ]);
  assert.deepEqual(agentTelemetryLines(state({last_verification: {status: 1}})), []);
});

test("budget snapshots, fractions and advisory lines", () => {
  assert.deepEqual(usageSnapshot(state({
    budget_used: {tokens: 4, cost_usd: 0.5},
    model_calls: 2,
    tool_calls: 3,
  })), {tokens: 4, cost_usd: 0.5, model_calls: 2, tool_calls: 3});
  assert.deepEqual(usageSnapshot(state({budget_used: {cost_usd: 0.1}})), {
    cost_usd: 0.1,
    model_calls: 0,
    tool_calls: 0,
  });
  assert.equal(budgetUsed(state({budget_used: {tokens: 5}}), "max_tokens"), 5);
  assert.equal(budgetUsed(state({model_calls: 2}), "max_model_calls"), 2);
  assert.equal(budgetUsed(state(), "max_tokens"), null);
  assert.equal(budgetUsed(state(), "bogus"), null);

  assert.equal(wallTimeExpired(state(), 100, 0), false);
  assert.equal(wallTimeExpired(state({budget_limits: {wall_time: 0}}), 100, 0), false);
  assert.equal(wallTimeExpired(state({budget_limits: {wall_time: 10}}), 20, 0), true);
  assert.equal(wallTimeExpired(state({budget_limits: {wall_time: 10}}), 5, 10), false);
  assert.equal(budgetGraceElapsed(state(), 100, null), false);
  assert.equal(budgetGraceElapsed(state({wall_time_grace_seconds: 5}), 10, 5), true);
  assert.equal(budgetGraceElapsed(state({wall_time_grace_seconds: 5}), 9, 5), false);

  const fractions = budgetFractions(state({
    budget_limits: {wall_time: 100, max_tokens: 10, max_tool_calls: 4, unknown: 5, zero: 0},
    wall_time_grace_seconds: 20,
    budget_used: {tokens: 2},
    tool_calls: 2,
  }), 60, 0);
  assert.deepEqual(fractions, {
    wall_time: 0.5,
    max_tokens: 0.8,
    max_tool_calls: 0.5,
  });
  assert.equal(remainingBudgetFraction(state(), 0, 0), 1);
  assert.equal(remainingBudgetFraction(state({
    budget_limits: {max_tokens: 10},
    budget_used: {tokens: 2},
  }), 0, 0), 0.8);

  assert.equal(budgetExceededDimension(state({
    budget_limits: {wall_time: 10, max_tokens: 10},
    budget_used: {tokens: 100},
  }), 20, 0), "wall_time");
  assert.equal(budgetExceededDimension(state({
    budget_limits: {max_tokens: 10},
    budget_used: {tokens: 10},
  }), 20, 0), "max_tokens");
  assert.equal(budgetExceededDimension(state({budget_limits: {max_tokens: 10}}), 20, 0), null);

  assert.deepEqual(agentBudgetLines(state(), 0, 0), [
    "no declared budget; the operator owns the wall clock",
  ]);
  assert.deepEqual(agentBudgetLines(state({
    budget_limits: {max_tokens: 100, wall_time: 3600, max_tool_calls: 10},
    wall_time_grace_seconds: 180,
    budget_used: {tokens: 20},
    tool_calls: 1,
  }), 1890, 0), [
    "wall_time 50% left (31m30s of 1h03m)",
    "max_tokens 80% left",
    "max_tool_calls 90% left",
  ]);
  assert.deepEqual(agentBudgetLines(state({
    budget_limits: {wall_time: 1800},
  }), 900, 0), [
    "wall_time 50% left (15m00s of 30m00s)",
  ]);
});

test("progress RPC dispatches every operation and encodes errors", () => {
  const engine = new RpcEngine();
  const base = state();
  assert.deepEqual(engine.handle("ping", {}), {ok: true});
  assert.equal((engine.handle("record_event", {state: base, event: event("model.request")}) as Record<string, unknown>)["model_calls"], 1);
  assert.ok(engine.handle("record_intent", {state: base, intent: {expected_observations: ["x"]}}));
  assert.ok(engine.handle("record_verification", {state: base, verification: {status: "pending"}}));
  assert.ok(engine.handle("record_submission", {state: base, accepted: true}));
  assert.ok(engine.handle("record_trusted_progress", {state: base, kind: "goal_advanced"}));
  assert.ok(engine.handle("record_objective_verdict", {state: base, verdict: {status: "verified"}}));
  assert.ok(engine.handle("record_context_restart", {state: base}));
  assert.equal(engine.handle("context_load_fraction", {state: base}), 0);
  assert.equal(engine.handle("context_restart_due", {state: base}), null);
  assert.equal(engine.handle("context_compaction_due", {state: base}), false);
  assert.deepEqual(engine.handle("agent_telemetry_lines", {state: base}), []);
  assert.deepEqual(engine.handle("agent_budget_lines", {state: base}), [
    "no declared budget; the operator owns the wall clock",
  ]);
  assert.deepEqual(engine.handle("usage_snapshot", {state: base}), {
    model_calls: 0,
    tool_calls: 0,
  });
  assert.equal(engine.handle("budget_used", {state: base, dimension: "max_tokens"}), null);
  assert.equal(engine.handle("wall_time_expired", {state: base}), false);
  assert.equal(engine.handle("budget_exceeded_dimension", {state: base}), null);
  assert.equal(engine.handle("budget_grace_elapsed", {state: base}), false);
  assert.deepEqual(engine.handle("budget_fractions", {state: base}), {});
  assert.equal(engine.handle("remaining_budget_fraction", {state: base}), 1);
  assert.equal(engine.handle("format_seconds", {seconds: 61}), "1m01s");
  assert.deepEqual(engine.handle("format_seconds", null), "0s");
  assert.equal(engine.handle("record_submission", null) !== null, true);
  assert.throws(() => engine.handle("bogus", {}), /unknown operation/);
  assert.deepEqual(encodeError(new Error("bad")), {name: "Error", message: "bad"});
  assert.deepEqual(encodeError(1), {name: "Error", message: "1"});
});
