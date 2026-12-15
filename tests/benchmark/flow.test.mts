import assert from "node:assert/strict";
import {test} from "node:test";
import * as runnerFlow from "../../src/harness/benchmark/runner_flow.mts";
import * as sweepFlow from "../../src/harness/benchmark/sweep_flow.mts";
import {RpcEngine} from "../../src/harness/benchmark/rpc.mts";
import type {Fields} from "../../src/harness/benchmark/arena_logic.mts";

function runtimeEntry(overrides: Partial<runnerFlow.RuntimeResultEntry> = {}): runnerFlow.RuntimeResultEntry {
  return {
    executor_id: "exec-1",
    session_id: "sess-1",
    index: 0,
    agent_id: "agent",
    model: "model",
    provider: "provider",
    prompt: "prompt.md",
    status: "completed",
    completed: true,
    submissions: 2,
    budget_used: {tokens: 10},
    metrics: {total_tokens: 12},
    result_present: true,
    summary_present: true,
    summary_missing_sections: [],
    restart_briefs: [],
    loop_snapshot: {tool_calls: 1},
    first_submission_at: 11,
    ...overrides,
  };
}

test("runner flow plans goals, targets, task specs and startup events", () => {
  assert.deepEqual(runnerFlow.goalSpec({benchmark: "fake", case_id: "C1", description: "solve"}), {
    id: "goal:C1:objective",
    description: "solve",
    status: "active",
    priority: 1,
    attributes: {benchmark: "fake", case_id: "C1"},
  });
  assert.deepEqual(runnerFlow.targetSpecs({
    targets: [
      {id: "t1", address: "10.0.0.1:80", metadata: {source: "s", address: "override"}},
      {id: "t2", address: "host", metadata: {}},
    ],
  }), [
    {id: "t1", type: "benchmark.target", attributes: {address: "override", source: "s"}},
    {id: "t2", type: "benchmark.target", attributes: {address: "host"}},
  ]);
  assert.deepEqual(runnerFlow.taskSpec({
    case_id: "C1",
    benchmark: "tsec",
    difficulty: "hard",
    objective_description: "find it",
  }), {
    apiVersion: "harness/v1",
    id: "C1",
    name: "C1",
    category: "tsec",
    difficulty: "hard",
    objective: {description: "find it"},
  });
  const events = runnerFlow.startEvents({
    benchmark: "arena",
    case_id: "C1",
    agent_id: "a1",
    seed: 7,
    world_revision: 3,
    competing: true,
    shared_findings: "notes",
    runtimes: [{executor_id: "e1", session_id: "s1", model: null, root: "root"}],
  });
  assert.deepEqual(events["run_started"], {
    benchmark: "arena",
    case_id: "C1",
    agent_id: "a1",
    seed: 7,
    world_revision: 3,
  });
  assert.deepEqual(events["sessions_planned"], {
    count: 1,
    competing: true,
    shared_findings: "notes",
    sessions: [{executor_id: "e1", session_id: "s1", model: null, root: "root"}],
  });
  const started = runnerFlow.executorStartEvents({
    executor_id: "e1",
    session_id: "s1",
    model: "m",
    budgets: {wall_time: 30},
    live_steer: true,
    typed_event_channel: "agent_event_file",
    submission_channels: ["world_inbox"],
  });
  assert.deepEqual(started["started"], {
    executor_id: "e1",
    session_id: "s1",
    model: "m",
    budgets: {wall_time: 30},
  });
  assert.deepEqual(started["capabilities"], {
    executor_id: "e1",
    live_steer: true,
    typed_event_channel: "agent_event_file",
    submission_channels: ["world_inbox"],
  });
  assert.deepEqual(runnerFlow.executorFinishedEvent({
    executor_id: "e1",
    status: "completed",
    submissions: 2,
  }), {executor_id: "e1", status: "completed", submissions: 2});
});

test("runner flow formats restart and error events", () => {
  assert.equal(runnerFlow.summaryIncompleteEvent({
    executor_id: "e1",
    has_file: true,
    sections: [],
  }), null);
  assert.deepEqual(runnerFlow.summaryIncompleteEvent({
    executor_id: "e1",
    has_file: true,
    sections: ["Established facts"],
  }), {
    executor_id: "e1",
    reason: "sections_missing",
    sections_missing: ["Established facts"],
  });
  assert.deepEqual(runnerFlow.summaryIncompleteEvent({
    executor_id: "e1",
    has_file: false,
    sections: ["Open intents"],
  }), {
    executor_id: "e1",
    reason: "summary_missing",
    sections_missing: ["Open intents"],
  });

  const plan = runnerFlow.restartPlan({
    reason: "context",
    restarts: 1,
    brief: "hé😀",
    notes_count: 2,
    empty_sections: ["Ruled out"],
    from_session: "old",
  });
  assert.equal(plan["attempt"], 2);
  assert.deepEqual(plan["event_base"], {
    reason: "context",
    from_session: "old",
    degraded: true,
    brief_chars: 3,
    notes_count: 2,
    empty_sections: ["Ruled out"],
  });
  assert.deepEqual(plan["record"], {
    index: 2,
    reason: "context",
    brief_chars: 3,
    notes_count: 2,
    empty_sections: ["Ruled out"],
  });
  assert.deepEqual(plan["observation"], {
    reason: "context",
    brief_file: "carry-forward.md",
    brief_chars: 3,
    message: "hé😀",
  });
  assert.deepEqual(runnerFlow.restartEvent({
    reason: "context",
    from_session: "old",
    to_session: "new",
    degraded: false,
    brief_chars: 3,
    notes_count: 2,
    empty_sections: [],
    restart: 2,
  }), {
    reason: "context",
    from_session: "old",
    to_session: "new",
    degraded: false,
    brief_chars: 3,
    notes_count: 2,
    empty_sections: [],
    restart: 2,
  });
  assert.deepEqual(runnerFlow.restartEvent({
    reason: "context",
    from_session: "old",
    to_session: null,
    degraded: true,
    brief_chars: 3,
    notes_count: 2,
    empty_sections: [],
    error_type: "RuntimeError",
    stage: "close",
  }), {
    reason: "context",
    from_session: "old",
    to_session: null,
    degraded: true,
    brief_chars: 3,
    notes_count: 2,
    empty_sections: [],
    error_type: "RuntimeError",
    stage: "close",
  });
  assert.deepEqual(runnerFlow.restartEvent({
    reason: "context",
    from_session: "old",
    to_session: null,
    degraded: true,
    brief_chars: 0,
    notes_count: 0,
    empty_sections: [],
    restart: null,
  }), {
    reason: "context",
    from_session: "old",
    to_session: null,
    degraded: true,
    brief_chars: 0,
    notes_count: 0,
    empty_sections: [],
  });
  assert.equal(runnerFlow.raceErrorEvent({
    executor_id: "e1",
    error_type: "RuntimeError",
    kind: "error",
  })["message"], "competing session failed; details omitted");
  assert.equal(runnerFlow.raceErrorEvent({
    executor_id: "e1",
    error_type: "RuntimeError",
    kind: "stop_error",
  })["message"], "session failed while stopping; details omitted");
});

test("runner flow finalizes outcome across evaluation, timeout and budget paths", () => {
  const evalPayload = {
    success: true,
    score: 100.5,
    message: "ok",
    milestones: {solved: true},
    metadata: {k: "v"},
  };
  const available = runnerFlow.finalizeOutcome({
    evaluation: evalPayload,
    evaluation_error: null,
    objective_completed: true,
    timed_out: false,
    agent_budget_exceeded: null,
    remaining_budget_fraction: 0.5,
  });
  assert.equal(available["available"], true);
  assert.equal(available["status"], "objective_completed");
  assert.equal(available["termination_reason"], "objective-complete");
  assert.equal(available["success"], true);
  assert.equal(available["score"], 100.5);
  assert.equal(available["failure_type"], "RuntimeError");
  assert.equal(available["fallback_evaluation"], null);
  assert.equal(available["message"], "ok");
  assert.deepEqual(available["milestones"], {solved: true});
  assert.deepEqual(available["evaluation_metadata"], {k: "v"});

  const minEval = runnerFlow.finalizeOutcome({
    evaluation: {},
    evaluation_error: null,
    objective_completed: false,
    timed_out: false,
    agent_budget_exceeded: false,
    remaining_budget_fraction: 1,
  });
  assert.equal(minEval["status"], "finished");
  assert.equal(minEval["success"], false);
  assert.equal(minEval["score"], 0);
  assert.equal(minEval["message"], null);
  assert.deepEqual(minEval["milestones"], {});
  assert.deepEqual(minEval["evaluation_metadata"], {});
  assert.equal(minEval["termination_reason"], null);

  const errored = runnerFlow.finalizeOutcome({
    evaluation: evalPayload,
    evaluation_error: "ValueError",
    objective_completed: false,
    timed_out: true,
    agent_budget_exceeded: false,
    remaining_budget_fraction: 1,
  });
  assert.equal(errored["available"], false);
  assert.equal(errored["status"], "error");
  assert.equal(errored["failure_type"], "ValueError");
  assert.equal(errored["score"], 0);
  assert.equal(errored["success"], false);
  assert.equal(errored["termination_reason"], null);
  assert.equal(errored["message"], "benchmark evaluator unavailable");
  assert.deepEqual(errored["fallback_evaluation"], {
    success: false,
    score: 0,
    message: "benchmark evaluator unavailable",
    milestones: {},
    metadata: {available: false, error_type: "ValueError"},
  });

  const missing = runnerFlow.finalizeOutcome({
    evaluation: null,
    evaluation_error: null,
    objective_completed: false,
    timed_out: false,
    agent_budget_exceeded: true,
    remaining_budget_fraction: 1,
  });
  assert.equal(missing["available"], false);
  assert.equal(missing["status"], "budget_exceeded");
  assert.equal(missing["termination_reason"], "budget-exhausted");
  assert.equal(missing["failure_type"], "RuntimeError");
  assert.equal(missing["budget_exhausted"], true);

  const timedOut = runnerFlow.finalizeOutcome({
    evaluation: evalPayload,
    evaluation_error: null,
    objective_completed: false,
    timed_out: true,
    agent_budget_exceeded: null,
    remaining_budget_fraction: 1,
  });
  assert.equal(timedOut["status"], "timeout");
  assert.equal(timedOut["termination_reason"], null);

  const emptyBudget = runnerFlow.finalizeOutcome({
    evaluation: evalPayload,
    evaluation_error: null,
    objective_completed: false,
    timed_out: false,
    agent_budget_exceeded: null,
    remaining_budget_fraction: 0,
  });
  assert.equal(emptyBudget["status"], "budget_exceeded");
  assert.equal(emptyBudget["budget_exhausted"], true);
  assert.equal(emptyBudget["termination_reason"], "budget-exhausted");
});

test("runner flow assembles results and submission records", () => {
  const base = {
    run_id: "run-1",
    case_id: "C1",
    case_domain: "web",
    case_difficulty: null,
    benchmark_type: "fake",
    session_metadata: {case: "meta"},
    agent_id: "agent",
    outcome: {
      status: "objective_completed",
      termination_reason: "objective-complete",
      success: true,
      score: 9.5,
    },
    summary: {summary: true},
    agent_report: {present: true, sections_missing: []},
    message: "ok",
    milestones: {solved: true},
    evaluation: {meta: 1},
    submissions: [{accepted: true}],
    cleanup: {ok: true, error: null},
    world: {revision: 2},
    network: {mode: "host"},
    progress: {submissions_attempted: 1},
    duration_ms: 1000,
    agent_metrics: {total_tokens: 10},
    started: 0,
    runtimes: [runtimeEntry()],
    competing: true,
  };
  const result = runnerFlow.assembleRunResult(base);
  assert.equal(result["schema_version"], "harness/result/v2");
  assert.equal(result["success"], true);
  assert.equal(result["score"], 9.5);
  assert.equal((result["metrics"] as Fields)["first_submission_ms"], 11000);
  assert.equal((result["executor_sessions"] as Fields[]).length, 1);
  assert.equal((result["executor_summary"] as Fields[]).length, 1);
  const single = runnerFlow.assembleRunResult({
    ...base,
    competing: false,
    outcome: {status: "finished", termination_reason: null, success: false, score: 0},
    runtimes: [runtimeEntry({result_present: false, completed: false})],
  });
  assert.equal("executor_sessions" in single, false);
  assert.equal((single["metrics"] as Fields)["first_submission_ms"], 11000);
  const minimal = runnerFlow.assembleRunResult({
    ...base,
    outcome: {},
    runtimes: [],
    competing: false,
  });
  assert.equal((minimal["metrics"] as Fields)["first_submission_ms"], null);
  assert.equal(minimal["score"], 0);

  assert.deepEqual(runnerFlow.submissionProposedEvent({
    submission_type: "flag",
    value_sha256: "abc",
    executor_id: "e1",
  }), {type: "flag", value_sha256: "abc", executor_id: "e1"});
  assert.deepEqual(runnerFlow.submissionProposedEvent({
    submission_type: "flag",
    value_sha256: "abc",
    executor_id: null,
  }), {type: "flag", value_sha256: "abc", executor_id: null});
  assert.deepEqual(runnerFlow.rejectionRecord({
    rejection_id: "r1",
    failure_attributes: {submission_type: "flag"},
  }), {
    id: "r1",
    type: "benchmark.candidate_rejected",
    message: "Benchmark rejected submitted candidate",
    recoverable: true,
    attributes: {submission_type: "flag"},
  });
});

test("runner flow builds core observations, results and statements", () => {
  const observation = runnerFlow.coreSubmissionObservation({
    attempted: 1,
    accepted: true,
    completed: false,
    value: "flag{x}",
  });
  assert.equal(observation["observation_id"], "submit:1");
  assert.equal(observation["producer"], "harness.evaluator");
  assert.equal(observation["kind"], "benchmark.submission");
  assert.equal((observation["payload"] as Fields)["accepted"], true);
  assert.equal((observation["payload"] as Fields)["completed"], false);
  assert.match(String((observation["payload"] as Fields)["value_sha256"]), /^[0-9a-f]{64}$/);
  const witness = runnerFlow.coreEvaluationWitness({
    case_id: "C1",
    objective: "C1:objective-complete",
    score: 5,
  });
  assert.deepEqual(witness["observation"], {
    observation_id: "platform-evaluation",
    producer: "harness.evaluator",
    kind: "benchmark.evaluation",
    payload: {success: true, score: 5},
  });
  assert.deepEqual(witness["evidence"], {
    evidence_id: "C1:objective",
    proposition: "C1:objective-complete",
    observations: ["platform-evaluation"],
    producer: "harness.evaluator",
    supports: true,
  });
  assert.deepEqual(runnerFlow.coreContextObservation({text: "ctx", revision: 2}), {
    type: "core.context",
    data: {text: "ctx", revision: 2},
  });
  assert.deepEqual(runnerFlow.teardownFailure({error_type: "TimeoutError"}), {
    error: "TimeoutError: details omitted",
    event_data: {
      error_type: "TimeoutError",
      message: "benchmark teardown failed; details omitted",
    },
  });
  assert.deepEqual(runnerFlow.coreStatement({
    case_id: "C1",
    benchmark: "arena",
    metadata: {statement: "real"},
  }), {statement: "real", placeholder: false});
  assert.deepEqual(runnerFlow.coreStatement({
    case_id: "C1",
    benchmark: "arena",
    metadata: {},
  }), {statement: "Solve challenge C1 (arena).", placeholder: true});
  assert.deepEqual(runnerFlow.coreStatement({
    case_id: "C1",
    benchmark: "arena",
    metadata: {statement: ""},
  }), {statement: "Solve challenge C1 (arena).", placeholder: true});
  assert.deepEqual(runnerFlow.coreStatement({
    case_id: "C1",
    benchmark: "arena",
    metadata: {statement: 5},
  }), {statement: "Solve challenge C1 (arena).", placeholder: true});

  const solved = runnerFlow.coreCaseResult({
    run_id: "r",
    case_id: "C1",
    error_type: null,
    objective_closed: true,
    reason: "objective_closed",
    duration_ms: 100,
    submissions_attempted: 1,
    submissions_accepted: 1,
    terminal_reason: "objective_closed",
    verdict: "verified",
    metrics: {tokens: 1},
    score: 10,
  });
  assert.equal(solved["status"], "solved");
  assert.equal(solved["success"], true);
  const ended = runnerFlow.coreCaseResult({
    run_id: "r",
    case_id: "C1",
    error_type: null,
    objective_closed: false,
    reason: "session_ended",
    duration_ms: 100,
    submissions_attempted: 0,
    submissions_accepted: 0,
    terminal_reason: "session_ended",
    verdict: null,
    metrics: {},
    score: 0,
  });
  assert.equal(ended["status"], "ended");
  assert.equal(ended["success"], false);
  const erased = runnerFlow.coreCaseResult({
    run_id: "r",
    case_id: "C1",
    error_type: "RuntimeError",
    objective_closed: true,
    reason: "harness_error",
    duration_ms: 1,
    submissions_attempted: 0,
    submissions_accepted: 0,
    terminal_reason: "harness_error",
    verdict: null,
    metrics: {},
    score: 0,
  });
  assert.equal(erased["status"], "error");
});

test("runner flow guards competition state and filters run cases", () => {
  assert.deepEqual(runnerFlow.competitionState({
    competition: {id: "c1", name: "Comp", status: "running"},
  }), {competition_id: "c1", competition_name: "Comp", error: null});
  assert.deepEqual(runnerFlow.competitionState({competition: {id: "c1"}}), {
    competition_id: "c1",
    competition_name: "c1",
    error: "competition 'c1' is None; wait for it to start",
  });
  assert.deepEqual(runnerFlow.competitionState({competition: {}}), {
    competition_id: "None",
    competition_name: "None",
    error: "competition 'None' is None; wait for it to start",
  });
  assert.deepEqual(runnerFlow.competitionState({
    competition: {id: true, name: false, status: 2},
  }), {
    competition_id: "True",
    competition_name: "False",
    error: "competition 'False' is 2; wait for it to start",
  });
  assert.deepEqual(runnerFlow.competitionState({
    competition: {id: "c", name: ["a"], status: {b: 1}},
  }), {
    competition_id: "c",
    competition_name: "[\"a\"]",
    error: "competition '[\"a\"]' is {\"b\":1}; wait for it to start",
  });
  assert.deepEqual(runnerFlow.competitionState({
    competition: {id: "c", name: null, status: "scheduled"},
  }), {
    competition_id: "c",
    competition_name: "None",
    error: "competition 'None' is scheduled; wait for it to start",
  });

  const cases: Fields[] = [
    {id: "c1", metadata: {name: "Alpha"}},
    {id: "c2", metadata: {name: "Beta"}},
    {id: "c3"},
    {id: 4, metadata: {name: 5}},
  ];
  assert.equal(runnerFlow.selectRunCases({
    cases,
    challenge_ids: [],
    max_cases: null,
  }).length, 4);
  assert.deepEqual(runnerFlow.selectRunCases({
    cases,
    challenge_ids: ["c1", "Beta"],
    max_cases: null,
  }).map((item) => item["id"]), ["c1", "c2"]);
  assert.deepEqual(runnerFlow.selectRunCases({
    cases,
    challenge_ids: ["c3"],
    max_cases: 1,
  }).map((item) => item["id"]), ["c3"]);
  assert.deepEqual(runnerFlow.selectRunCases({
    cases,
    challenge_ids: ["missing"],
    max_cases: null,
  }), []);
});

test("sweep flow register, retry and failure decisions", () => {
  assert.deepEqual(sweepFlow.registerInstanceOutcome({open: ["A"], code: "A", limit: 3}), {
    message: "challenge already has a running instance: A",
    open: ["A"],
  });
  assert.deepEqual(sweepFlow.registerInstanceOutcome({open: ["A", "B"], code: "C", limit: 2}), {
    message: "concurrent instance limit reached (2); retry this case on a later pass",
    open: ["A", "B"],
  });
  assert.deepEqual(sweepFlow.registerInstanceOutcome({open: [], code: "A", limit: 2}), {
    message: null,
    open: ["A"],
  });

  assert.equal(sweepFlow.startRetryAction({
    error_name: "ResourceUnavailable",
    message: "no resource",
    resource_attempts: 0,
    resource_retries: 2,
    conflict_attempts: 0,
    conflict_attempts_limit: 6,
  }), "resource");
  assert.equal(sweepFlow.startRetryAction({
    error_name: "ResourceUnavailable",
    message: "no resource",
    resource_attempts: 2,
    resource_retries: 2,
    conflict_attempts: 0,
    conflict_attempts_limit: 6,
  }), "raise");
  assert.equal(sweepFlow.startRetryAction({
    error_name: "InvalidState",
    message: "max active challenge instances reached (3)",
    resource_attempts: 0,
    resource_retries: 2,
    conflict_attempts: 0,
    conflict_attempts_limit: 6,
  }), "conflict");
  assert.equal(sweepFlow.startRetryAction({
    error_name: "InvalidState",
    message: "max active challenge instances reached (3)",
    resource_attempts: 0,
    resource_retries: 2,
    conflict_attempts: 6,
    conflict_attempts_limit: 6,
  }), "raise");
  assert.equal(sweepFlow.startRetryAction({
    error_name: "Other",
    message: "boom",
    resource_attempts: 0,
    resource_retries: 2,
    conflict_attempts: 0,
    conflict_attempts_limit: 6,
  }), "raise");

  const raw = [
    {message: {role: "assistant", content: "HARNESS_FLAG=flag{one} HARNESS_FLAG=flag{one}"}},
    {message: {role: "assistant", content: "HARNESS_FLAG=flag{two}"}},
    {message: {role: "user", content: "HARNESS_FLAG=flag{three}"}},
  ].map((item) => JSON.stringify(item)).join("\n");
  assert.deepEqual(sweepFlow.uniqueFlagValues(raw), ["flag{one}", "flag{two}"]);

  assert.equal(sweepFlow.discoverAction({kind: "vpn_unreachable", attempt: 0, attempts: 3}), "raise");
  assert.equal(sweepFlow.discoverAction({kind: null, attempt: 0, attempts: 3}), "retry");
  assert.equal(sweepFlow.discoverAction({kind: null, attempt: 2, attempts: 3}), "raise");

  const fatal = sweepFlow.failurePlan({
    case_id: "WEB-1",
    kind: "vpn_unreachable",
    error_type: "VpnCheckError",
    conflict_streak: 0,
    cooldown_until: 0,
    now: 0,
    conflict_streak_limit: 2,
    conflict_cooldown_seconds: 120,
    fatal_kinds: ["vpn_unreachable", "platform_unreachable"],
  });
  assert.equal(fatal["fatal"], true);
  assert.deepEqual(fatal["failure"], {
    case_id: "WEB-1",
    failure_kind: "vpn_unreachable",
    error_type: "VpnCheckError",
  });
  assert.equal(fatal["platform_message"], "platform failure: vpn_unreachable");
  assert.equal(fatal["case_message"], "case failed: VpnCheckError");
  const local = sweepFlow.failurePlan({
    case_id: "WEB-1",
    kind: null,
    error_type: "RuntimeError",
    conflict_streak: 1,
    cooldown_until: 5,
    now: 0,
    conflict_streak_limit: 2,
    conflict_cooldown_seconds: 120,
    fatal_kinds: [],
  });
  assert.equal(local["fatal"], false);
  assert.equal(local["conflict_streak"], 0);
  assert.equal(local["cooldown_until"], 5);
  const conflict = sweepFlow.failurePlan({
    case_id: "WEB-1",
    kind: "instance_conflict",
    error_type: "InvalidState",
    conflict_streak: 1,
    cooldown_until: 0,
    now: 10,
    conflict_streak_limit: 2,
    conflict_cooldown_seconds: 120,
    fatal_kinds: [],
  });
  assert.equal(conflict["conflict_streak"], 0);
  assert.equal(conflict["cooldown_until"], 130);
  assert.equal(conflict["fatal"], false);
});

test("sweep flow formats operator messages", () => {
  assert.equal(sweepFlow.cooldownMessage(12.4), "[tsec] cooling dispatch 12s after persistent instance conflicts");
  assert.equal(sweepFlow.continuingMessage({
    case_id: "WEB-1",
    sessions_done: 2,
    elapsed: 59.6,
    correct: 1,
  }), "[tsec] WEB-1 session 2 ended in 60s (flags 1); continuing in the same slot");
  assert.equal(sweepFlow.conflictWaitMessage({
    case_id: "WEB-1",
    wait: 15,
    attempt: 1,
    limit: 6,
  }), "[tsec] instance slots full for WEB-1; waiting 15s (1/6)");
  assert.equal(sweepFlow.passMessage({
    pass_index: 0,
    max_passes: 3,
    cases: 2,
    completed: 1,
  }), "[tsec] pass 1/3: 2 cases, 1 newly completed");
  assert.equal(sweepFlow.scorelessMessage(2), "[tsec] scoreless pass 2; continuing the endgame");
  assert.equal(sweepFlow.reapedMessage(3),
    "[tsec] re-closed 3 leaked challenge instance(s) at the pass boundary");
  assert.equal(sweepFlow.teardownFailureMessage({
    case_id: "WEB-1",
    error_name: "RuntimeError",
  }), "[tsec] closing challenge WEB-1 failed after retries (RuntimeError); the platform will reclaim the container");
  assert.equal(sweepFlow.discoverRetryMessage({
    error_name: "RuntimeError",
    wait: 15,
    attempt: 1,
    attempts: 3,
  }), "[tsec] challenge listing failed (RuntimeError); retrying in 15s (1/3)");
  assert.equal(sweepFlow.preflightRetryMessage({
    error_name: "RuntimeError",
    wait: 15,
    attempt: 2,
    attempts: 3,
  }), "[tsec] platform preflight failed (RuntimeError); retrying in 15s (2/3)");
});

test("RPC dispatches new runner, core, arena and sweep flow operations", () => {
  const engine = new RpcEngine();
  const handle = (op: string, args: unknown = {}): unknown => engine.handle(op, args);
  assert.equal(
    (handle("runner.goal_spec", {benchmark: "b", case_id: "c", description: "d"}) as Fields)["id"],
    "goal:c:objective",
  );
  assert.equal(
    (handle("runner.target_specs", {targets: [{id: "t", address: "a"}]}) as Fields[]).length,
    1,
  );
  assert.equal(
    (handle("runner.task_spec", {case_id: "c", benchmark: "b"}) as Fields)["name"],
    "c",
  );
  const events = handle("runner.start_events", {
    benchmark: "b",
    case_id: "c",
    agent_id: "a",
    seed: 1,
    world_revision: 2,
    competing: false,
    shared_findings: null,
    runtimes: [{executor_id: "e", session_id: "s", model: null, root: "r"}],
  }) as Fields;
  assert.equal((events["sessions_planned"] as Fields)["count"], 1);
  assert.equal(
    ((handle("runner.executor_start_events", {
      executor_id: "e",
      session_id: "s",
      budgets: {wall_time: 1},
      submission_channels: ["world_inbox"],
    }) as Fields)["capabilities"] as Fields)["live_steer"],
    false,
  );
  assert.equal(
    (handle("runner.executor_finished_event", {
      executor_id: "e",
      status: "finished",
      submissions: 1,
    }) as Fields)["status"],
    "finished",
  );
  assert.equal(handle("runner.summary_incomplete_event", {executor_id: "e"}), null);
  assert.equal(
    (handle("runner.restart_plan", {reason: "r", restarts: 0, brief: "b"}) as Fields)["attempt"],
    1,
  );
  assert.equal(
    (handle("runner.restart_event", {
      reason: "r",
      from_session: "a",
      to_session: "b",
      degraded: false,
      brief_chars: 1,
      notes_count: 0,
      empty_sections: [],
      restart: 1,
    }) as Fields)["restart"],
    1,
  );
  assert.equal(
    (handle("runner.race_error_event", {executor_id: "e", error_type: "E", kind: "stop_error"}) as Fields)["message"],
    "session failed while stopping; details omitted",
  );
  assert.equal(
    (handle("runner.finalize_outcome", {
      evaluation: {success: true, score: 1},
      evaluation_error: null,
      objective_completed: true,
      timed_out: false,
      agent_budget_exceeded: null,
      remaining_budget_fraction: 1,
    }) as Fields)["status"],
    "objective_completed",
  );
  assert.equal(
    (handle("runner.assemble_result", {
      run_id: "r",
      case_id: "c",
      benchmark_type: "b",
      agent_id: "a",
      outcome: {status: "finished", success: false, score: 0},
      summary: {},
      agent_report: {},
      cleanup: {},
      world: {},
      network: {},
      progress: {},
      runtimes: [],
      competing: false,
    }) as Fields)["status"],
    "finished",
  );
  assert.equal(
    (handle("runner.submission_proposed_event", {
      submission_type: "flag",
      value_sha256: "x",
    }) as Fields)["type"],
    "flag",
  );
  assert.equal(
    (handle("runner.rejection_record", {rejection_id: "r"}) as Fields)["id"],
    "r",
  );
  assert.equal(
    (handle("core.submission_observation", {attempted: 1, value: "v"}) as Fields)["observation_id"],
    "submit:1",
  );
  assert.equal(
    ((handle("core.evaluation_witness", {case_id: "c", objective: "o", score: 1}) as Fields)["observation"] as Fields)["kind"],
    "benchmark.evaluation",
  );
  assert.equal(
    (handle("core.case_result", {run_id: "r", case_id: "c"}) as Fields)["status"],
    "ended",
  );
  assert.equal(
    (handle("core.context_observation", {text: "t", revision: 1}) as Fields)["type"],
    "core.context",
  );
  assert.equal(
    (handle("runner.teardown_failure", {error_type: "E"}) as Fields)["error"],
    "E: details omitted",
  );
  assert.equal(
    (handle("core.statement", {case_id: "c", benchmark: "b"}) as Fields)["placeholder"],
    true,
  );
  assert.deepEqual(
    handle("arena.competition_state", {competition: {id: "c", status: "running"}}),
    {competition_id: "c", competition_name: "c", error: null},
  );
  assert.deepEqual(
    handle("arena.select_run_cases", {cases: [{id: "c"}], challenge_ids: ["c"]}),
    [{id: "c"}],
  );
  assert.equal(
    (handle("tsec.register_instance_outcome", {open: [], code: "A", limit: 1}) as Fields)["message"],
    null,
  );
  assert.equal(
    handle("tsec.start_retry_action", {
      error_name: "ResourceUnavailable",
      resource_attempts: 0,
      resource_retries: 1,
    }),
    "resource",
  );
  assert.deepEqual(
    handle("tsec.unique_flag_values", {raw_jsonl: ""}),
    [],
  );
  assert.equal(
    handle("tsec.retry_action", {kind: null, attempt: 0, attempts: 3}),
    "retry",
  );
  assert.equal(
    (handle("sweep.failure_plan", {
      case_id: "c",
      error_type: "E",
      fatal_kinds: ["vpn_unreachable"],
    }) as Fields)["fatal"],
    false,
  );
  assert.equal(handle("sweep.cooldown_message", {delay: 1}), "[tsec] cooling dispatch 1s after persistent instance conflicts");
  assert.equal(
    handle("sweep.continuing_message", {case_id: "c", sessions_done: 1, elapsed: 1, correct: 0}),
    "[tsec] c session 1 ended in 1s (flags 0); continuing in the same slot",
  );
  assert.equal(
    handle("sweep.conflict_wait_message", {case_id: "c", wait: 1, attempt: 1, limit: 2}),
    "[tsec] instance slots full for c; waiting 1s (1/2)",
  );
  assert.equal(
    handle("sweep.pass_message", {pass_index: 0, max_passes: 1, cases: 1, completed: 1}),
    "[tsec] pass 1/1: 1 cases, 1 newly completed",
  );
  assert.equal(
    handle("sweep.scoreless_message", {count: 1}),
    "[tsec] scoreless pass 1; continuing the endgame",
  );
  assert.equal(
    handle("sweep.reaped_message", {count: 1}),
    "[tsec] re-closed 1 leaked challenge instance(s) at the pass boundary",
  );
  assert.equal(
    handle("sweep.teardown_failure_message", {case_id: "c", error_name: "E"}),
    "[tsec] closing challenge c failed after retries (E); the platform will reclaim the container",
  );
  assert.equal(
    handle("tsec.discover_retry_message", {
      error_name: "E",
      wait: 1,
      attempt: 1,
      attempts: 2,
    }),
    "[tsec] challenge listing failed (E); retrying in 1s (1/2)",
  );
  assert.equal(
    handle("tsec.preflight_retry_message", {
      error_name: "E",
      wait: 1,
      attempt: 1,
      attempts: 2,
    }),
    "[tsec] platform preflight failed (E); retrying in 1s (1/2)",
  );
});
