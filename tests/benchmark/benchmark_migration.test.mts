import assert from "node:assert/strict";
import {test} from "node:test";
import * as arena from "../../src/harness/benchmark/arena_logic.mts";
import * as tsec from "../../src/harness/benchmark/tsec_logic.mts";
import * as runner from "../../src/harness/benchmark/runner_logic.mts";
import * as sweep from "../../src/harness/benchmark/sweep_logic.mts";
import * as sweepFlow from "../../src/harness/benchmark/sweep_flow.mts";
import {RpcEngine} from "../../src/harness/benchmark/rpc.mts";
import type {Fields} from "../../src/harness/benchmark/arena_logic.mts";

test("arena attempt, participant, materials and handout planning", () => {
  const attempts: Fields[] = [
    {id: "closed", status: "closed", competitionId: "c"},
    {status: "running", competitionId: "c"},
    {id: "other", status: "running", competitionId: "other"},
    {id: "match", status: "running", competitionId: "c"},
  ];
  assert.equal(arena.selectReusableAttempt(attempts, "c")?.["attempt_id"], "match");
  assert.equal(arena.selectReusableAttempt([{id: "a", status: "running"}], "c")?.["attempt_id"], "a");
  assert.equal(arena.selectReusableAttempt([{id: "a", status: "closed"}], "c"), null);

  assert.match(
    arena.attemptRejection("a1", {id: "a1", status: "closed"}) ?? "",
    /attempt a1 is closed/,
  );
  assert.equal(arena.attemptRejection("a1", {id: "a1", status: "running"}), null);

  assert.equal(
    arena.selectParticipant(
      [{id: ""}, {competitionId: "other", id: "x"}, {competitionId: "c", id: "p1"}],
      "c",
    ),
    "p1",
  );
  assert.equal(arena.selectParticipant([{id: "p2"}], "c"), "p2");
  assert.equal(arena.selectParticipant([{competitionId: "other", id: "x"}], "c"), null);
  assert.equal(arena.participantIdOf({participantId: "p"}), "p");
  assert.equal(arena.participantIdOf({id: 1}), null);

  const view = arena.materialsView({
    solver_entry: {description: "fallback desc"},
    body: {files: [{path: "a.txt", size: 3}, {name: "b.txt"}], statement: ""},
    case_id: "c1",
  });
  assert.equal(view.statement, "fallback desc");
  assert.deepEqual(view.handouts, [{path: "a.txt", size: 3}, {path: "b.txt", size: null}]);
  const missing = arena.materialsView({
    solver_entry: {},
    body: {statement: "stmt", files: [{size: 1}]},
    case_id: "c1",
  });
  assert.equal(missing.statement, "stmt");
  assert.deepEqual(missing.handouts, [{path: null, size: 1}]);

  assert.equal(arena.solverCode({unique_code: "u"}, "case"), "u");
  assert.equal(arena.solverCode({uniqueCode: "v"}, "case"), "v");
  assert.equal(arena.solverCode({}, "case"), "case");

  const prepared = arena.prepareSession({
    competition_name: "Comp",
    competition_id: "comp",
    case_id: "c1",
    case_domain: "web",
    case_metadata: {offline: true},
    solver_entry: {unique_code: "u1"},
    statement: "find it",
    handouts: [{path: "readme.txt", size: 6}, {size: 1}],
    access: {wireguard: "wg"},
    solver_base_url: "https://a/openapi/v1",
    attempt_id: "attempt-1234",
    solver_token: "tok",
    attempt_short: "attempt-",
    case_short: "c1",
  });
  assert.equal(prepared.session_id, "arena-attempt--c1");
  assert.match(prepared.objective, /find it/);
  assert.equal(prepared.metadata["arena_unique_code"], "u1");
  assert.deepEqual(prepared.metadata["handout_paths"], ["readme.txt", null]);
  assert.equal(prepared.metadata["offline"], true);
  const preparedDefault = arena.prepareSession({
    competition_name: "Comp",
    competition_id: "comp",
    case_id: "c1",
    case_domain: "web",
    case_metadata: {},
    solver_entry: {},
    statement: "",
    handouts: [],
    access: {},
    solver_base_url: "https://a/openapi/v1",
    attempt_id: "att",
    solver_token: null,
    attempt_short: "a",
    case_short: "b",
  });
  assert.equal(preparedDefault.metadata["arena_unique_code"], "c1");
  assert.equal(preparedDefault.metadata["offline"], false);

  assert.equal(arena.validMaterialsIdentifier("good"), true);
  assert.equal(arena.validMaterialsIdentifier(""), false);
  assert.equal(arena.validMaterialsIdentifier("."), false);
  assert.equal(arena.validMaterialsIdentifier(".."), false);
  assert.equal(arena.validMaterialsIdentifier("a/b"), false);

  assert.deepEqual(
    arena.safeHandoutPaths({
      files: [
        {path: "ok.txt"},
        {name: "name.txt"},
        {path: "../escape"},
        {path: "/etc/passwd"},
        {path: "a/../b"},
        {path: "bad\u0000name"},
        {path: ""},
        "not-record",
      ],
    }),
    ["ok.txt", "name.txt"],
  );
  assert.deepEqual(arena.safeHandoutPaths([{path: "one"}, {path: "two"}], 1), ["one"]);

  const allowed = arena.acceptHandoutSize({size: 5, total: 5, max_file: 10, max_total: 20});
  assert.deepEqual(allowed, {allowed: true, total: 10});
  const tooBig = arena.acceptHandoutSize({size: 11, total: 0, max_file: 10, max_total: 20});
  assert.deepEqual(tooBig, {allowed: false, total: 11});
  const totalBig = arena.acceptHandoutSize({size: 5, total: 16, max_file: 10, max_total: 20});
  assert.deepEqual(totalBig, {allowed: false, total: 21});

  assert.deepEqual(arena.failureResultForKind("duplicate"), {
    accepted: false,
    metadata: {duplicate: true, reason: "duplicate"},
  });
  assert.deepEqual(arena.failureResultForKind("attempt_closed"), {
    accepted: false,
    metadata: {reason: "attempt_closed"},
  });
  assert.equal(arena.failureResultForKind("other"), null);
  assert.deepEqual(arena.unsupportedSubmission(), {
    accepted: false,
    metadata: {reason: "unsupported_submission_type"},
  });
  assert.equal(arena.startFailure("environment_limit", 409)["treat_as_started"], false);
  assert.match(
    arena.startFailure("environment_limit", 409)["message"] ?? "",
    /no free environment slot/,
  );
  assert.deepEqual(arena.startFailure("conflict", 409), {
    treat_as_started: true,
    message: null,
  });
  assert.deepEqual(arena.startFailure("request_failed", 400), {
    treat_as_started: false,
    message: null,
  });
  assert.equal(
    arena.submissionChallengeId({
      submission_metadata: {challengeId: "c1"},
      session_metadata: {},
      case_id: "case",
    }),
    "case",
  );
  assert.equal(
    arena.submissionChallengeId({
      submission_metadata: {challenge_id: "c2"},
      session_metadata: {arena_challenge_id: "c3"},
      case_id: "case",
    }),
    "c3",
  );
  assert.equal(
    arena.submissionChallengeId({
      submission_metadata: {},
      session_metadata: {arena_challenge_id: "c3"},
      case_id: "case",
    }),
    "c3",
  );
  assert.equal(
    arena.submissionChallengeId({
      submission_metadata: {},
      session_metadata: {arena_challenge_id: 1},
      case_id: 2,
    }),
    null,
  );

  const report = arena.arenaReportDict(
    {
      competition_id: "comp",
      competition_name: "Comp",
      attempt_id: "a",
      model_guard: {ok: true},
      finished: true,
      platform_failure: "forbidden",
      results: [1],
      failures: [2],
      extra: "ignored",
    },
    "2026-01-01T00:00:00+00:00",
  );
  assert.equal(report["schema_version"], "harness/arena-sweep/v1");
  assert.equal(report["finished"], true);
  assert.equal(report["finished_at"], "2026-01-01T00:00:00+00:00");
  const defaults = arena.arenaReportDict({}, "now");
  assert.equal(defaults["competition_id"], "");
  assert.equal(defaults["attempt_id"], null);
  assert.deepEqual(defaults["model_guard"], {});
  assert.equal(defaults["finished"], false);
  assert.deepEqual(defaults["results"], []);
  assert.deepEqual(defaults["failures"], []);
  assert.deepEqual(arena.arenaRequestFailureEntry("c", "kind", 403), {
    challenge_id: "c",
    kind: "kind",
    status: 403,
  });
  assert.deepEqual(arena.arenaCaseFailureEntry("c", null, "Err"), {
    challenge_id: "c",
    kind: null,
    error_type: "Err",
  });
  assert.deepEqual(arena.arenaFinishFailureEntry("x".repeat(250)), {
    challenge_id: null,
    kind: "finish_attempt",
    error: "x".repeat(200),
  });
});

test("arena response shaping and request planning", () => {
  assert.deepEqual(arena.shapeResponse({a: 1}, "dict"), {a: 1});
  assert.deepEqual(arena.shapeResponse("bad", "dict"), {});
  assert.deepEqual(arena.shapeResponse([{a: 1}, "bad"], "list"), [{a: 1}]);
  assert.deepEqual(arena.shapeResponse({items: [{a: 2}, null]}, "list"), [{a: 2}]);
  assert.deepEqual(arena.shapeResponse({results: [{b: 1}]}, "list"), [{b: 1}]);
  assert.deepEqual(arena.shapeResponse({data: [{c: 1}]}, "list"), [{c: 1}]);
  assert.deepEqual(arena.shapeResponse({other: []}, "list"), []);
  assert.deepEqual(arena.shapeResponse([], "list"), []);
  assert.deepEqual(arena.shapeResponse({x: 1}, "none"), null);
  assert.equal(arena.shapeResponse("raw", "other"), "raw");

  const product = arena.requestPlan({
    path: "/whoami",
    solver: false,
    solver_base_url: null,
    solver_token: null,
    config_base_url: "https://arena.test",
    config_token: "pat",
    token: null,
    extra_headers: {"X-Extra": "yes", count: 1},
  });
  assert.equal(product.url, "https://arena.test/v1/whoami");
  assert.equal(product.headers["Authorization"], "Bearer pat");
  assert.equal(product.headers["X-Arena-Source"], "api");
  assert.equal(product.headers["X-Extra"], "yes");
  assert.equal(product.headers["BENCHMARK_TOKEN"], undefined);

  const solver = arena.requestPlan({
    path: "/challenges",
    solver: true,
    solver_base_url: "https://arena.test/openapi/v1",
    solver_token: "solver-tok",
    config_base_url: "https://arena.test",
    config_token: "pat",
    token: "override",
    extra_headers: {},
  });
  assert.equal(solver.url, "https://arena.test/openapi/v1/challenges");
  assert.equal(solver.headers["Authorization"], "Bearer solver-tok");
  assert.equal(solver.headers["BENCHMARK_TOKEN"], "solver-tok");

  const missingSolver = arena.requestPlan({
    path: "/x",
    solver: true,
    solver_base_url: null,
    solver_token: null,
    config_base_url: "https://arena.test",
    config_token: "pat",
    token: null,
    extra_headers: {},
  });
  assert.equal(missingSolver.url, "/x");
});

test("tsec adapter helpers, token bucket and instance registry", () => {
  const discovered = tsec.discoverCase({
    unique_code: "WEB-1",
    domain: "",
    category: "Web",
    difficulty: null,
    level: "L1",
    flag_count: "2",
    correct_flag_count: true,
    total_score: 0,
    is_completed: 1,
  });
  assert.equal(discovered["domain"], "web");
  assert.equal(discovered["difficulty"], null);
  assert.deepEqual(discovered["metadata"], {
    level: "L1",
    flag_count: 2,
    correct_flag_count: 1,
    total_score: 0,
    is_completed: true,
  });
  const fallback = tsec.discoverCase({
    unique_code: "WEB-2",
    flag_count: 1,
    total_score: 50,
  });
  assert.equal(fallback["domain"], "general");
  assert.equal(fallback["difficulty"], null);
  assert.throws(() => tsec.discoverCase({unique_code: "x"}), /int\(\)/);
  assert.throws(() => tsec.discoverCase({unique_code: "x", flag_count: "bad"}), /int\(\)/);
  assert.equal(
    (tsec.discoverCase({
      unique_code: "x",
      flag_count: 1,
      correct_flag_count: null,
      total_score: "",
    })["metadata"] as Fields)["correct_flag_count"],
    0,
  );

  assert.deepEqual(
    tsec.refreshedMetadata({
      case_metadata: {level: "L1", flag_count: 1},
      challenge: {flag_count: 2, correct_flag_count: 1, is_completed: true},
    }),
    {level: "L1", flag_count: 2, correct_flag_count: 1, is_completed: true},
  );

  const plan = tsec.provisionPlan({
    case_id: "WEB-1",
    case_metadata: {level: "L1"},
    description: "desc",
    initial_correct: 0,
    total: 2,
    hint: "peek",
    use_hint: true,
    addresses: ["10.0.0.1:80"],
    session_uuid: "abc",
  });
  assert.equal(plan["session_id"], "tsec-session-abc");
  assert.deepEqual(plan["targets"], [
    {id: "target-1", address: "10.0.0.1:80", metadata: {source: "tsec.start_challenge"}},
  ]);
  assert.match(plan["objective"] as string, /Platform hint/);
  assert.deepEqual(plan["metadata"], {
    level: "L1",
    hint_used: true,
    hint: "peek",
    hint_trigger: "immediate",
    initial_correct: 0,
    total_flags: 2,
    remaining_at_start: 2,
  });
  const quiet = tsec.provisionPlan({
    case_id: "WEB-1",
    case_metadata: {},
    description: null,
    initial_correct: 1,
    total: 2,
    hint: null,
    use_hint: false,
    addresses: [],
    session_uuid: "def",
  });
  assert.equal((quiet["metadata"] as Fields)["hint_trigger"], null);
  assert.equal((quiet["metadata"] as Fields)["remaining_at_start"], 1);

  assert.deepEqual(tsec.submissionGate({type: "finding", value: "x", seen: []})["result"], {
    accepted: false,
    metadata: {reason: "unsupported_submission_type"},
  });
  assert.deepEqual(tsec.submissionGate({type: "flag", value: "f", seen: ["f"]})["result"], {
    accepted: false,
    completed: false,
    metadata: {duplicate: true, loot_gate: "already_submitted"},
  });
  assert.deepEqual(tsec.submissionGate({type: "flag", value: "g", seen: ["f"]}), {result: null});

  assert.deepEqual(tsec.teardownStep({attempt: 0, error_name: "InvalidState"}), {
    closed: true,
    delay: null,
  });
  assert.deepEqual(tsec.teardownStep({attempt: 0, error_name: "Other"}), {
    closed: false,
    delay: 2,
  });
  assert.deepEqual(tsec.teardownStep({attempt: 2, error_name: "Other"}), {
    closed: false,
    delay: null,
  });

  assert.deepEqual(
    tsec.bucketStep({tokens: 0, updated_at: 0, now: 1, rate: 1, capacity: 2}),
    {tokens: 0, updated_at: 1, granted: true, sleep: 0},
  );
  const wait = tsec.bucketStep({tokens: 0, updated_at: 1, now: 1, rate: 1, capacity: 2});
  assert.equal(wait.granted, false);
  assert.equal(wait.sleep, 1);
  assert.equal(wait.updated_at, 1);

  assert.deepEqual(
    tsec.registerInstance({open: ["A"], code: "A", limit: 2}),
    {error: "duplicate", open: ["A"]},
  );
  assert.deepEqual(
    tsec.registerInstance({open: ["A", "B"], code: "C", limit: 2}),
    {error: "limit", open: ["A", "B"]},
  );
  assert.deepEqual(
    tsec.registerInstance({open: ["A"], code: "B", limit: 2}),
    {error: null, open: ["A", "B"]},
  );
});

test("sweep options, result shaping and slot decisions", () => {
  const base = {
    parallel: null,
    concurrency: 1,
    max_wall_time_seconds: null,
    wall_time: 600,
    max_parallel_challenges: 3,
    max_evaluation_wall_time_seconds: 28800,
  };
  assert.deepEqual(sweep.resolveSweepOptions(base), {
    error: null,
    concurrency: 1,
    wall_time: 600,
  });
  assert.match(sweep.resolveSweepOptions({...base, parallel: 0})["error"] ?? "", /at least 1/);
  assert.match(sweep.resolveSweepOptions({...base, parallel: 4})["error"] ?? "", /at most 3/);
  assert.match(
    sweep.resolveSweepOptions({...base, parallel: 2, concurrency: 3})["error"] ?? "",
    /disagree/,
  );
  assert.match(
    sweep.resolveSweepOptions({...base, concurrency: 0})["error"] ?? "",
    /concurrency must be/,
  );
  assert.match(
    sweep.resolveSweepOptions({...base, max_wall_time_seconds: 0})["error"] ?? "",
    /at least 1/,
  );
  const capped = sweep.resolveSweepOptions({
    ...base,
    parallel: 2,
    concurrency: 1,
    wall_time: 999_999,
    max_wall_time_seconds: 1800,
  });
  assert.deepEqual(capped, {error: null, concurrency: 2, wall_time: 1800});
  assert.equal(
    sweep.resolveSweepOptions({
      ...base,
      concurrency: 2,
      wall_time: 60,
      max_evaluation_wall_time_seconds: 30,
    })["wall_time"],
    30,
  );

  assert.deepEqual(sweep.sweepResult({case_id: "C", status: "skipped", message: "m"}), {
    run_id: null,
    benchmark: {challenge: "C", case_id: "C"},
    status: "skipped",
    success: false,
    score: 0,
    message: "m",
  });

  const shaped = sweep.shapeCaseResult({
    result: {
      run_id: "r",
      benchmark: {session: {hint_used: true, hint_trigger: "immediate"}},
      evaluation: {
        expected_flags: "2",
        initial_correct: 0,
        remaining_at_start: 2,
        correct: 1,
        platform_cumulative_score: 50,
      },
    },
    case_id: "C",
    case_metadata: {level: "L2", total_score: 100},
  });
  assert.deepEqual(shaped["flags"], {
    expected: 2,
    initial_correct: 0,
    remaining_at_start: 2,
    correct: 1,
  });
  assert.equal(shaped["platform_cumulative_score"], 50);
  assert.deepEqual(shaped["benchmark"], {
    challenge: "C",
    level: "L2",
    challenge_total_score: 100,
    hint_used: true,
    hint_trigger: "immediate",
    session: {hint_used: true, hint_trigger: "immediate"},
  });
  const sparse = sweep.shapeCaseResult({
    result: {},
    case_id: "C",
    case_metadata: {},
  });
  assert.deepEqual(sparse["benchmark"], {
    challenge: "C",
    level: null,
    challenge_total_score: 0,
    hint_used: false,
    hint_trigger: null,
  });
  assert.deepEqual(sparse["flags"], {
    expected: 0,
    initial_correct: 0,
    remaining_at_start: 0,
    correct: 0,
  });
  assert.equal(sparse["platform_cumulative_score"], null);
  assert.equal(sweep.shapeCaseResult({
    result: {evaluation: {correct: 0}},
    case_id: "C",
    case_metadata: {},
  })["platform_cumulative_score"], null);

  assert.deepEqual(sweep.caseFailure("C", null, "Err"), {
    case_id: "C",
    failure_kind: "case_error",
    error_type: "Err",
  });
  assert.deepEqual(sweep.caseFailure("C", "vpn_unreachable", null), {
    case_id: "C",
    failure_kind: "vpn_unreachable",
  });

  const conflict = sweep.conflictState({
    kind: "instance_conflict",
    conflict_streak: 0,
    cooldown_until: 0,
    now: 10,
    conflict_streak_limit: 2,
    conflict_cooldown_seconds: 120,
  });
  assert.deepEqual(conflict, {conflict_streak: 1, cooldown_until: 0});
  const cooled = sweep.conflictState({
    kind: "instance_conflict",
    conflict_streak: 1,
    cooldown_until: 0,
    now: 10,
    conflict_streak_limit: 2,
    conflict_cooldown_seconds: 120,
  });
  assert.deepEqual(cooled, {conflict_streak: 0, cooldown_until: 130});
  assert.deepEqual(
    sweep.conflictState({
      kind: null,
      conflict_streak: 2,
      cooldown_until: 5,
      now: 10,
      conflict_streak_limit: 2,
      conflict_cooldown_seconds: 120,
    }),
    {conflict_streak: 0, cooldown_until: 5},
  );
  assert.deepEqual(
    sweep.conflictState({
      kind: "other",
      conflict_streak: 1,
      cooldown_until: 5,
      now: 10,
      conflict_streak_limit: 2,
      conflict_cooldown_seconds: 120,
    }),
    {conflict_streak: 1, cooldown_until: 5},
  );

  assert.equal(
    sweep.slotCanStart({remaining: 60, wall_time: 400, rapid_failure_seconds: 120}),
    false,
  );
  assert.equal(
    sweep.slotCanStart({remaining: 130, wall_time: 400, rapid_failure_seconds: 120}),
    true,
  );
  assert.equal(
    sweep.slotCanStart({remaining: 40, wall_time: 100, rapid_failure_seconds: 120}),
    false,
  );
  assert.equal(
    sweep.slotCanStart({remaining: 60, wall_time: 100, rapid_failure_seconds: 120}),
    true,
  );
  assert.equal(
    sweep.slotCanStart({remaining: 0.5, wall_time: 0.5, rapid_failure_seconds: 120}),
    false,
  );
  assert.equal(
    sweep.slotCanStart({remaining: 1.5, wall_time: 0.5, rapid_failure_seconds: 120}),
    true,
  );

  const stopSuccess = sweep.slotDecision({
    result: {success: true, evaluation: {correct: 2}},
    best_correct: 0,
    sessions_done: 1,
    elapsed: 10,
    wall_time: 100,
    max_sessions: 3,
    early_exit_fraction: 0.6,
  });
  assert.deepEqual(stopSuccess, {
    best_correct: 2,
    continue_slot: false,
    correct: 2,
    gained: true,
  });
  const maxReached = sweep.slotDecision({
    result: {success: false},
    best_correct: 0,
    sessions_done: 3,
    elapsed: 10,
    wall_time: 100,
    max_sessions: 3,
    early_exit_fraction: 0.6,
  });
  assert.equal(maxReached.continue_slot, false);
  const early = sweep.slotDecision({
    result: {success: false, evaluation: {correct: 0}},
    best_correct: 0,
    sessions_done: 1,
    elapsed: 10,
    wall_time: 100,
    max_sessions: 3,
    early_exit_fraction: 0.6,
  });
  assert.equal(early.continue_slot, true);
  const gained = sweep.slotDecision({
    result: {success: false, evaluation: {correct: 1}},
    best_correct: 0,
    sessions_done: 1,
    elapsed: 90,
    wall_time: 100,
    max_sessions: 3,
    early_exit_fraction: 0.6,
  });
  assert.equal(gained.continue_slot, true);
  const stalled = sweep.slotDecision({
    result: {success: false, evaluation: {correct: 0}},
    best_correct: 0,
    sessions_done: 1,
    elapsed: 90,
    wall_time: 100,
    max_sessions: 3,
    early_exit_fraction: 0.6,
  });
  assert.equal(stalled.continue_slot, false);

  assert.deepEqual(
    sweep.dispatchBudget({
      total_wall_time: null,
      elapsed: 100,
      wall_time: 600,
      floor_seconds: 300,
      grace_seconds: 60,
    }),
    {allowed: true, wall_time: 600},
  );
  assert.deepEqual(
    sweep.dispatchBudget({
      total_wall_time: 500,
      elapsed: 200,
      wall_time: 600,
      floor_seconds: 100,
      grace_seconds: 60,
    }),
    {allowed: true, wall_time: 300},
  );
  assert.deepEqual(
    sweep.dispatchBudget({
      total_wall_time: 500,
      elapsed: 200,
      wall_time: 200,
      floor_seconds: 100,
      grace_seconds: 60,
    }),
    {allowed: true, wall_time: 200},
  );
  assert.deepEqual(
    sweep.dispatchBudget({
      total_wall_time: 500,
      elapsed: 200,
      wall_time: 600,
      floor_seconds: 300,
      grace_seconds: 100,
    }),
    {allowed: false, wall_time: 600},
  );
  assert.equal(
    sweep.passWindowOpen({
      total_wall_time: null,
      elapsed: 0,
      floor_seconds: 300,
      grace_seconds: 60,
    }),
    true,
  );
  assert.equal(
    sweep.passWindowOpen({
      total_wall_time: 500,
      elapsed: 100,
      floor_seconds: 300,
      grace_seconds: 60,
    }),
    true,
  );
  assert.equal(
    sweep.passWindowOpen({
      total_wall_time: 500,
      elapsed: 200,
      floor_seconds: 300,
      grace_seconds: 60,
    }),
    false,
  );
});

test("runner result assembly and submission artifacts", () => {
  const artifacts = runner.submissionArtifacts({
    submission_type: "flag",
    value_sha256: "a".repeat(64),
    accepted: true,
    score_delta: 10,
    completed: true,
    metadata: {correct_flag_count: 1},
  });
  assert.equal(artifacts["observation_id"], `submission:${"a".repeat(16)}`);
  assert.equal(artifacts["feedback_id"], `benchmark-feedback:${"a".repeat(16)}`);
  assert.equal(artifacts["rejection_id"], `benchmark-rejection:${"a".repeat(16)}`);
  assert.equal(
    artifacts["verdict_summary"],
    "platform accepted a flag candidate (score delta 10.0, completed=True)",
  );
  const rejected = runner.submissionArtifacts({
    submission_type: "flag",
    value_sha256: "b".repeat(64),
    accepted: false,
    score_delta: 0.5,
    completed: false,
    metadata: {},
  });
  assert.equal(
    rejected["verdict_summary"],
    "platform rejected a flag candidate (score delta 0.5, completed=False)",
  );

  const runtime = (index: number, overrides: Fields = {}): runner.RuntimeResultRecord => ({
    executor_id: `exec-${index}`,
    session_id: `sess-${index}`,
    index,
    agent_id: "agent",
    model: "m",
    provider: "p",
    prompt: "prompt.md",
    status: "completed",
    completed: true,
    submissions: 2,
    budget_used: {tokens: 10},
    metrics: {total_tokens: 12},
    result_metrics: {total_tokens: 12},
    summary_present: true,
    summary_missing_sections: [],
    restart_briefs: [],
    loop_snapshot: {
      steer_counts: {hint: 1},
      tool_calls: 2,
      tool_failures: 0,
      tool_time_ms: 10,
      context_tokens_final: 100,
      slow_tool_calls: [],
    },
    first_submission_at: 12,
    ...(overrides as Partial<runner.RuntimeResultRecord>),
  });
  const baseInput: runner.BuildBenchmarkResultInput = {
    run_id: "run-1",
    case_id: "C",
    case_domain: "web",
    case_difficulty: null,
    benchmark_type: "fake",
    session_metadata: {k: "v"},
    agent_id: "agent",
    status: "objective_completed",
    termination_reason: "objective-complete",
    summary: {ok: true},
    agent_report: {present: true, sections_missing: []},
    success: true,
    score: 1,
    message: "ok",
    milestones: {},
    evaluation: {},
    submissions: [],
    cleanup: {ok: true, error: null},
    world: {},
    network: {},
    progress: {},
    duration_ms: 1000,
    agent_metrics: {total_tokens: 12},
    started: 10,
    runtimes: [runtime(1), runtime(2, {first_submission_at: 11})],
    competing: true,
  };
  const result = runner.buildBenchmarkResult({
    ...baseInput,
    runtimes: [
      runtime(1, {
        restart_briefs: [{index: 1, reason: "tool_calls", brief_chars: 5}],
        first_submission_at: null,
      }),
      runtime(2, {completed: false, result_metrics: null, first_submission_at: 11}),
    ],
  });
  assert.equal(result["schema_version"], "harness/result/v2");
  assert.equal((result["benchmark"] as Fields)["session"], baseInput.session_metadata);
  const metrics = result["metrics"] as Fields;
  assert.equal(metrics["first_submission_ms"], 1000);
  assert.equal(metrics["submitted_at_fraction"], 1);
  assert.equal(metrics["submissions_attempted"], 4);
  assert.equal((metrics["steer_counts"] as Fields)["hint"], 2);
  const briefs = result["restart_briefs"] as Fields[];
  assert.equal(briefs[0]?.["executor_id"], "exec-1");
  const sessions = result["executor_sessions"] as Fields[];
  assert.equal(sessions.length, 2);
  assert.deepEqual(sessions[0]?.["restart_briefs"], [
    {index: 1, reason: "tool_calls", brief_chars: 5},
  ]);
  assert.equal((result["executor_summary"] as Fields[]).length, 1);
  const noCompete = runner.buildBenchmarkResult({
    ...baseInput,
    competing: false,
    duration_ms: 0,
    started: 20,
    runtimes: [],
  });
  assert.equal("executor_sessions" in noCompete, false);
  assert.equal("executor_summary" in noCompete, false);
  assert.equal("restart_briefs" in noCompete, false);
  assert.equal((noCompete["metrics"] as Fields)["first_submission_ms"], null);
  assert.equal((noCompete["metrics"] as Fields)["submitted_at_fraction"], null);
  const nullMetrics = runner.buildBenchmarkResult({
    ...baseInput,
    competing: true,
    runtimes: [runtime(1, {submissions: 0, result_metrics: null})],
    duration_ms: 1000,
  });
  assert.ok(Array.isArray(nullMetrics["executor_summary"]));
  const nullRestart = runner.buildBenchmarkResult({
    ...baseInput,
    competing: true,
    runtimes: [runtime(1, {restart_briefs: []})],
  });
  assert.equal(((nullRestart["executor_sessions"] as Fields[])[0] ?? {})["restart_briefs"], undefined);
});

test("RPC dispatches the migrated benchmark operations", () => {
  const engine = new RpcEngine();
  const handle = (op: string, args: unknown = {}): unknown => engine.handle(op, args);
  assert.deepEqual(handle("arena.shape_response", {value: {a: 1}, shape: "dict"}), {a: 1});
  assert.equal(
    (handle("arena.request_plan", {
      path: "/whoami", solver: false, config_base_url: "https://a",
      config_token: "t", extra_headers: {},
    }) as Fields)["url"],
    "https://a/v1/whoami",
  );
  assert.equal(
    handle("arena.select_reusable_attempt", {
      attempts: [{id: "a", status: "running"}], competition_id: "c",
    }) !== null,
    true,
  );
  assert.equal(
    handle("arena.attempt_rejection", {attempt_id: "a", attempt: {status: "closed"}}),
    "attempt a is closed; an attempt cannot be reopened",
  );
  assert.equal(
    handle("arena.select_participant", {
      participants: [{id: "p"}], competition_id: "c",
    }),
    "p",
  );
  assert.equal(handle("arena.participant_id", {participant: {participantId: "p"}}), "p");
  assert.deepEqual(
    handle("arena.materials_view", {solver_entry: {}, body: {statement: "s"}, case_id: "c"}),
    {statement: "s", handouts: []},
  );
  assert.equal(handle("arena.solver_code", {solver_entry: {}, case_id: "c"}), "c");
  assert.equal(
    (handle("arena.prepare_session", {
      competition_name: "C", competition_id: "comp", case_id: "c", case_domain: "web",
      case_metadata: {}, solver_entry: {}, statement: "s", handouts: [], access: {},
      solver_base_url: "https://a/openapi/v1", attempt_id: "att", solver_token: null,
      attempt_short: "a", case_short: "c",
    }) as Fields)["session_id"],
    "arena-a-c",
  );
  assert.equal(handle("arena.valid_materials_identifier", {value: "ok"}), true);
  assert.deepEqual(handle("arena.safe_handout_paths", {listing: [{path: "a"}]}), ["a"]);
  assert.deepEqual(
    handle("arena.accept_handout_size", {size: 1, total: 1, max_file: 2, max_total: 5}),
    {allowed: true, total: 2},
  );
  assert.deepEqual(
    handle("arena.request_failure_result", {kind: "duplicate"}),
    {accepted: false, metadata: {duplicate: true, reason: "duplicate"}},
  );
  assert.deepEqual(handle("arena.unsupported_submission"), {
    accepted: false,
    metadata: {reason: "unsupported_submission_type"},
  });
  assert.equal(
    (handle("arena.start_failure", {kind: "conflict", status: 409}) as Fields)["treat_as_started"],
    true,
  );
  assert.equal(
    handle("arena.submission_challenge_id", {
      submission_metadata: {}, session_metadata: {arena_challenge_id: "c"}, case_id: "x",
    }),
    "c",
  );
  assert.equal(
    (handle("arena.report_dict", {report: {}, finished_at: "now"}) as Fields)["finished_at"],
    "now",
  );
  assert.deepEqual(
    handle("arena.request_failure_entry", {challenge_id: "c", kind: "k", status: 403}),
    {challenge_id: "c", kind: "k", status: 403},
  );
  assert.deepEqual(
    handle("arena.case_failure_entry", {challenge_id: "c", kind: null, error_type: "E"}),
    {challenge_id: "c", kind: null, error_type: "E"},
  );
  assert.deepEqual(handle("arena.finish_failure_entry", {error: "x"}), {
    challenge_id: null, kind: "finish_attempt", error: "x",
  });

  assert.equal(
    (handle("tsec.discover_case", {challenge: {unique_code: "W", flag_count: 1}}) as Fields)["id"],
    "W",
  );
  assert.deepEqual(
    handle("tsec.refreshed_metadata", {
      case_metadata: {}, challenge: {flag_count: 1, correct_flag_count: 0, is_completed: false},
    }),
    {flag_count: 1, correct_flag_count: 0, is_completed: false},
  );
  assert.equal(
    (handle("tsec.provision_plan", {
      case_id: "W", case_metadata: {}, initial_correct: 0, total: 1, use_hint: false,
      addresses: ["a"], session_uuid: "u",
    }) as Fields)["session_id"],
    "tsec-session-u",
  );
  assert.deepEqual(handle("tsec.submission_gate", {type: "flag", value: "v", seen: []}), {
    result: null,
  });
  assert.deepEqual(handle("tsec.teardown_step", {attempt: 2, error_name: "X"}), {
    closed: false, delay: null,
  });
  assert.equal(
    (handle("tsec.bucket_step", {tokens: 1, updated_at: 0, now: 0, rate: 1, capacity: 2}) as Fields)[
      "granted"
    ],
    true,
  );
  assert.deepEqual(
    handle("tsec.register_instance", {open: [], code: "A", limit: 1}),
    {error: null, open: ["A"]},
  );

  assert.equal(
    (handle("sweep.resolve_options", {
      concurrency: 1, wall_time: 60,
    }) as Fields)["wall_time"],
    60,
  );
  assert.equal(
    (handle("sweep.result", {case_id: "C", status: "error", message: "m"}) as Fields)["status"],
    "error",
  );
  assert.equal(
    (handle("sweep.shape_case_result", {result: {}, case_id: "C", case_metadata: {}}) as Fields)[
      "benchmark"
    ] !== undefined,
    true,
  );
  assert.deepEqual(handle("sweep.case_failure", {case_id: "C", kind: null, error_type: "E"}), {
    case_id: "C", failure_kind: "case_error", error_type: "E",
  });
  assert.equal(
    (handle("sweep.conflict_state", {kind: null, conflict_streak: 1}) as Fields)["conflict_streak"],
    0,
  );
  assert.equal(
    handle("sweep.slot_can_start", {remaining: 10, wall_time: 10}),
    true,
  );
  assert.equal(
    (handle("sweep.slot_decision", {result: {success: true}}) as Fields)["continue_slot"],
    false,
  );
  assert.equal(
    (handle("sweep.dispatch_budget", {wall_time: 10}) as Fields)["allowed"],
    true,
  );
  assert.equal(handle("sweep.pass_window_open", {}), true);

  assert.equal(
    (handle("runner.submission_artifacts", {
      submission_type: "flag", value_sha256: "a".repeat(64), accepted: true,
      score_delta: 1, completed: true, metadata: {},
    }) as Fields)["observation_id"],
    `submission:${"a".repeat(16)}`,
  );
  const built = handle("runner.build_result", {
    run_id: "r", case_id: "C", benchmark_type: "fake", agent_id: "a", status: "finished",
    summary: {}, agent_report: {}, cleanup: {}, world: {}, network: {}, progress: {},
    runtimes: [], competing: false,
  }) as Fields;
  assert.equal(built["schema_version"], "harness/result/v2");
});

test("evaluation rejection and submission records map evaluator outputs", () => {
  assert.equal(
    runner.evaluationRejection({is_mapping: false, raw: null}),
    "benchmark evaluator returned an inconsistent result",
  );
  assert.equal(
    runner.evaluationRejection({is_mapping: true, raw: null}),
    "benchmark evaluator returned an inconsistent result",
  );
  assert.equal(
    runner.evaluationRejection({is_mapping: true, raw: {success: "yes"}}),
    "benchmark evaluator returned an inconsistent result",
  );
  assert.equal(
    runner.evaluationRejection({is_mapping: true, raw: {success: true, score: true}}),
    "benchmark evaluator returned an inconsistent result",
  );
  assert.equal(
    runner.evaluationRejection({is_mapping: true, raw: {success: true, score: 2}}),
    null,
  );
  assert.equal(
    runner.evaluationRejection({is_mapping: true, raw: {success: false}}),
    null,
  );

  const accepted = runner.submissionRecords({
    submission_type: "flag",
    value_sha256: "a".repeat(64),
    accepted: true,
    score_delta: 5,
    completed: true,
    metadata: {correct: true},
    benchmark: "arena",
    run_id: "run-1",
    world_revision: 3,
  });
  assert.equal(accepted["failure"], null);
  assert.deepEqual(accepted["observation"], {
    id: `submission:${"a".repeat(16)}`,
    type: "benchmark.submission.feedback",
    content: {
      submission_type: "flag",
      value_sha256: "a".repeat(64),
      accepted: true,
      score_delta: 5,
      completed: true,
      metadata: {correct: true},
    },
    confidence: 1,
    source: "arena",
  });
  assert.deepEqual(accepted["verdict_observation"], {
    observation_id: `submission:${"a".repeat(16)}`,
    run_id: "run-1",
    producer: "benchmark_evaluator",
    world_revision: 3,
    kind: "benchmark.submission.verdict",
    summary: "platform accepted a flag candidate (score delta 5.0, completed=True)",
  });
  assert.deepEqual(accepted["feedback"], {
    submission_type: "flag",
    accepted: true,
    score_delta: 5,
    completed: true,
    metadata: {correct: true},
    value_sha256: "a".repeat(64),
  });
  assert.deepEqual(accepted["result_record"], {
    accepted: true,
    score_delta: 5,
    completed: true,
    metadata: {correct: true},
    value_sha256: "a".repeat(64),
  });

  const rejected = runner.submissionRecords({
    submission_type: "flag",
    value_sha256: "b".repeat(64),
    accepted: false,
    score_delta: 0.5,
    completed: false,
    metadata: {},
    benchmark: "tsec",
    run_id: "run-2",
    world_revision: 0,
  });
  assert.deepEqual(rejected["failure"], {
    id: `benchmark-rejection:${"b".repeat(16)}`,
    type: "benchmark.candidate_rejected",
    message: "Benchmark rejected submitted candidate",
    recoverable: true,
    attributes: {submission_type: "flag", value_sha256: "b".repeat(64)},
  });
});

test("arena client argument binding enforces the published signature", () => {
  const params = ["attempt_id", "action"];
  assert.deepEqual(
    arena.bindClientArgs({op: "control", params, args: ["a1"], kwargs: {action: "start"}}),
    {attempt_id: "a1", action: "start"},
  );
  assert.deepEqual(
    arena.bindClientArgs({op: "whoami", params: [], args: [], kwargs: {}}),
    {},
  );
  assert.throws(
    () => arena.bindClientArgs({op: "m", params, args: ["a1", "start", "extra"], kwargs: {}}),
    /m\(\) takes at most 2 positional arguments/,
  );
  assert.throws(
    () => arena.bindClientArgs({op: "m", params, args: ["a1"], kwargs: {}}),
    /m\(\) missing required argument: 'action'/,
  );
});

test("sweep pass outcome aggregates cases and scoreless passes", () => {
  const scored = sweepFlow.passOutcome({
    pass_results: [
      {benchmark: {challenge: "C1"}, success: true},
      {benchmark: {challenge: "C2"}, success: false},
      {success: true},
    ],
    pass_index: 0,
    max_passes: 2,
    cases: 3,
    zero_score_passes: 2,
  });
  assert.deepEqual(scored["raw_by_case"], {
    C1: {benchmark: {challenge: "C1"}, success: true},
    C2: {benchmark: {challenge: "C2"}, success: false},
  });
  assert.equal(scored["completed_now"], 2);
  assert.equal(scored["zero_score_passes"], 0);
  assert.deepEqual(scored["messages"], ["[tsec] pass 1/2: 3 cases, 2 newly completed"]);

  const scoreless = sweepFlow.passOutcome({
    pass_results: [{benchmark: {challenge: "C3"}, success: false}],
    pass_index: 1,
    max_passes: 3,
    cases: 1,
    zero_score_passes: 0,
  });
  assert.equal(scoreless["completed_now"], 0);
  assert.equal(scoreless["zero_score_passes"], 1);
  assert.deepEqual(scoreless["messages"], [
    "[tsec] pass 2/3: 1 cases, 0 newly completed",
    "[tsec] scoreless pass 1; continuing the endgame",
  ]);
});

test("RPC dispatches evaluation, submission, binding and pass outcome operations", () => {
  const engine = new RpcEngine();
  const handle = (op: string, args: unknown = {}): unknown => engine.handle(op, args);
  assert.equal(handle("runner.evaluation_rejection", {is_mapping: true, raw: {success: true}}), null);
  assert.equal(
    handle("runner.evaluation_rejection", {is_mapping: false}),
    "benchmark evaluator returned an inconsistent result",
  );
  const records = handle("runner.submission_records", {
    submission_type: "flag",
    value_sha256: "c".repeat(64),
    accepted: false,
    score_delta: 0,
    completed: false,
    metadata: {},
    benchmark: "fake",
    run_id: "r",
    world_revision: 1,
  }) as Fields;
  assert.equal((records["failure"] as Fields)["type"], "benchmark.candidate_rejected");
  assert.deepEqual(
    handle("arena.bind_args", {
      op: "control_environment",
      params: ["attempt_id", "action"],
      args: ["a", "close"],
      kwargs: {},
    }),
    {attempt_id: "a", action: "close"},
  );
  assert.deepEqual(
    handle("arena.bind_args", {op: "whoami"}),
    {},
  );
  const outcome = handle("sweep.pass_outcome", {
    pass_results: [{benchmark: {challenge: "C"}, success: true}],
    pass_index: 0,
    max_passes: 1,
    cases: 1,
    zero_score_passes: 0,
  }) as Fields;
  assert.equal(outcome["completed_now"], 1);
});
