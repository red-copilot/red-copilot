import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmdirSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import {test} from "node:test";
import {
  isTerminalPhase,
  resolveRunPhase,
  resolveRunStatus,
  settle,
  settleForStatus,
  transition,
} from "../../src/harness/runtime/lifecycle.mts";
import {
  deriveRunMetrics,
  findEmptyRunDirs,
  steerCounts,
  submissionFraction,
  writeResultFile,
} from "../../src/harness/runtime/results.mts";
import {
  SHARED_FINDINGS_HEADER,
  SHARED_FINDINGS_NAME,
  SHARED_DIRNAME,
  executorSlug,
  findingsSnapshot,
  foldSessionProgress,
  planExecutorSessions,
  prepareExecutorDirectories,
  prepareSharedFindings,
  splitBudgets,
} from "../../src/harness/runtime/executors.mts";
import {
  MAX_CHECKPOINT_BYTES,
  buildSessionRecord,
  checkRecoveryCheckpoint,
  checkRecoveryProgress,
  encodeCheckpoint,
  migrateCheckpoint,
  reconcilePendingActions,
  serializeCheckpoint,
  validateBudgetUsageTypes,
  validateRecoveryData,
} from "../../src/harness/runtime/checkpoint.mts";
import {persistObjectiveEvidence} from "../../src/harness/runtime/evidence.mts";
import {networkResult, runSummary, worldResult} from "../../src/harness/runtime/projections.mts";
import {planTargetSeeding} from "../../src/harness/runtime/bootstrap.mts";
import {
  asNumber,
  canonicalJson,
  codePointLength,
  codePointSlice,
  fsyncDirectory,
  intOrNull,
  isRecord,
  pythonRepr,
  pythonRound,
  wrapOsError,
  OsError,
} from "../../src/harness/runtime/util.mts";
import {RpcEngine} from "../../src/harness/runtime/rpc.mts";
import type {Fields} from "../../src/harness/runtime/util.mts";

function temp(t: {after(fn: () => void): void}): string {
  const dir = mkdtempSync(join(tmpdir(), "runtime-ts-"));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  return dir;
}

test("util helpers cover primitive, JSON and error paths", (t) => {
  assert.equal(isRecord({}), true);
  assert.equal(isRecord(null), false);
  assert.equal(isRecord([]), false);
  assert.equal(intOrNull(1), 1);
  assert.equal(intOrNull(1.5), null);
  assert.equal(intOrNull("1"), null);
  assert.equal(asNumber(2), 2);
  assert.equal(asNumber("3"), 3);
  assert.equal(pythonRound(0.1 + 0.2, 3), 0.3);
  assert.equal(pythonRound(1.23456, 3), 1.235);
  assert.equal(codePointLength("😀a"), 2);
  assert.equal(codePointSlice("😀ab", 2), "😀a");
  assert.equal(codePointSlice("abc", 0), "");
  assert.equal(canonicalJson({b: 1, a: [true, null, "x"]}), '{"a":[true,null,"x"],"b":1}');
  assert.equal(canonicalJson(undefined), "null");
  assert.match(pythonRepr({text: "hi", n: 1}), /text/);
  assert.equal(pythonRepr(true), "True");
  assert.equal(pythonRepr(null), "None");
  assert.equal(pythonRepr(["a", 1]), "['a', 1]");
  assert.equal(pythonRepr(undefined), "None");
  const dir = temp(t);
  fsyncDirectory(dir);
  assert.throws(() => fsyncDirectory(join(dir, "missing")), (error: unknown) =>
    error instanceof OsError);
  assert.ok(wrapOsError(new Error("ko")) instanceof OsError);
  assert.ok(wrapOsError(new OsError("already")) instanceof OsError);
  assert.ok(wrapOsError("text") instanceof OsError);
});

test("lifecycle machine resolves transitions and rejects invalid ones", () => {
  assert.equal(isTerminalPhase("created"), false);
  assert.equal(isTerminalPhase("succeeded"), true);
  assert.equal(transition("created", "running"), "running");
  assert.equal(settle("running", true, false, false), "succeeded");
  assert.equal(settle("running", false, true, false), "exhausted");
  assert.equal(settle("running", false, false, true), "cancelled");
  assert.equal(settle("running", false, false, false), "failed");
  assert.throws(() => settle("running", true, true, false), /both successful/);
  assert.throws(() => transition("created", "verifying"), /invalid run transition/);
  assert.throws(() => transition("succeeded", "running"), /terminal run phase/);
  assert.throws(() => transition("bogus", "running"), /invalid run transition/);
  assert.equal(settleForStatus("running", "objective_completed", false), "succeeded");
  assert.equal(settleForStatus("running", "cancelled", true), "cancelled");
  assert.equal(settleForStatus("running", "error", true), "failed");
  assert.equal(settleForStatus("running", "timeout", true), "exhausted");
  assert.equal(settleForStatus("running", "budget_exceeded", false), "exhausted");
  assert.equal(settleForStatus("running", "finished", true), "succeeded");
  assert.equal(settleForStatus("running", "finished", false), "failed");
  assert.equal(resolveRunPhase("objective_completed", true), "succeeded");
  assert.equal(resolveRunPhase("finished", false), "failed");
  assert.equal(resolveRunStatus(true, true, true), "objective_completed");
  assert.equal(resolveRunStatus(true, true, false), "timeout");
  assert.equal(resolveRunStatus(false, true, false), "budget_exceeded");
  assert.equal(resolveRunStatus(false, false, false), "finished");
});

test("results scan empty directories and derive trace metrics", (t) => {
  const root = temp(t);
  assert.deepEqual(findEmptyRunDirs(join(root, "missing")), []);
  const file = join(root, "plain.txt");
  writeFileSync(file, "x");
  assert.deepEqual(findEmptyRunDirs(file), []);
  const empty = join(root, "01-empty");
  mkdirSync(join(empty, "nested"), {recursive: true});
  mkdirSync(join(root, ".hidden"));
  const real = join(root, "02-filled");
  mkdirSync(real);
  writeFileSync(join(real, "result.json"), "{}");
  const linked = join(root, "03-link");
  mkdirSync(linked);
  symlinkSync(file, join(linked, "link.txt"));
  const dangling = join(root, "04-dangling");
  mkdirSync(dangling);
  symlinkSync(join(root, "missing-target"), join(dangling, "link.txt"));
  const unreadable = join(root, "05-unreadable");
  mkdirSync(unreadable);
  chmodSync(unreadable, 0o000);
  try {
    const found = findEmptyRunDirs(root).map((item) => item.split("/").pop());
    assert.deepEqual(found, ["01-empty", "04-dangling"]);
  } finally {
    chmodSync(unreadable, 0o700);
  }
  assert.deepEqual(steerCounts(null), {
    hint: 0,
    finalize: 0,
    submission: 0,
    verification: 0,
  });
  assert.deepEqual(
    steerCounts([
      null,
      {type: "other"},
      {type: "solver.hint"},
      {type: "benchmark.feedback"},
      {type: "solver.finalize"},
      {type: "solver.submission_due"},
    ]),
    {hint: 1, finalize: 1, submission: 1, verification: 1},
  );
  const trace: Fields[] = [
    null as unknown as Fields,
    {type: "tool.result", data: null},
    {
      type: "tool.result",
      data: {tool: "bash", tool_call_id: "c1", duration_ms: 20, is_error: false},
    },
    {
      type: "tool.result",
      data: {tool: "bash", tool_call_id: "c2", duration_ms: 50, exit_code: 2},
    },
    {
      type: "tool.result",
      data: {tool: "bash", tool_call_id: "c3", duration_ms: 10.5, exit_code: 0},
    },
    {type: "model.usage", data: {input_tokens: 100, cache_read_tokens: 20}},
    {type: "model.usage", data: {input_tokens: true}},
    {type: "model.response", data: {refusal: true, refusal_reason: ""}},
    {type: "model.response", data: {refusal: true, refusal_reason: "policy"}},
    {type: "model.response", data: {refusal: false}},
    {type: "other", data: {}},
  ];
  const metrics = deriveRunMetrics(trace, [
    {type: "solver.hint"},
    {type: "benchmark.feedback"},
  ]);
  assert.equal(metrics["tool_calls"], 3);
  assert.equal(metrics["tool_failures"], 1);
  assert.equal(metrics["tool_time_ms"], 70);
  assert.equal(metrics["context_tokens_final"], 0);
  assert.equal(metrics["refusal_count"], 2);
  assert.equal(metrics["consecutive_refusals"], 0);
  assert.equal(metrics["last_refusal_reason"], "policy");
  assert.equal((metrics["slow_tool_calls"] as Fields[])[0]?.["tool_call_id"], "c2");
  assert.deepEqual(metrics["steer_counts"], {
    hint: 1,
    finalize: 0,
    submission: 0,
    verification: 1,
  });
  assert.equal(submissionFraction(null, 10), null);
  assert.equal(submissionFraction(10, 0), null);
  assert.equal(submissionFraction(5, 10), 0.5);
  assert.equal(submissionFraction(50, 10), 1);
  assert.equal(submissionFraction(-5, 10), 0);
});

test("results publish result.json atomically and reject conflicting content", (t) => {
  const dir = temp(t);
  assert.equal(writeResultFile(dir, '{"status":"finished"}\n'), true);
  assert.equal(readFileSync(join(dir, "result.json"), "utf8"), '{"status":"finished"}\n');
  assert.deepEqual(readdirSync(dir).filter((name) => name.startsWith(".result-")), []);
  assert.equal(writeResultFile(dir, '{"status":"finished"}\n'), false);
  assert.throws(() => writeResultFile(dir, '{"status":"error"}\n'), /different content/);
  unlinkSync(join(dir, "result.json"));
  mkdirSync(join(dir, "result.json"));
  assert.throws(() => writeResultFile(dir, "{}"), /not a regular file/);
  rmSync(join(dir, "result.json"), {recursive: true});
  symlinkSync(join(dir, "target"), join(dir, "result.json"));
  assert.throws(() => writeResultFile(dir, "{}"), /not a regular file/);
});

test("executors plan bounded sessions, shared findings and progress folding", (t) => {
  const dir = temp(t);
  assert.deepEqual(splitBudgets({wall_time: 10}, 1), {wall_time: 10});
  assert.throws(() => splitBudgets({wall_time: 10}, 0), /at least 1/);
  const shared = splitBudgets(
    {wall_time: 3600, max_tokens: 1001, max_model_calls: 10, max_tool_calls: 7, max_cost_usd: 1},
    2,
  );
  assert.equal(shared["wall_time"], 3600);
  assert.equal(shared["max_tokens"], 500);
  assert.equal(shared["max_model_calls"], 5);
  assert.equal(shared["max_tool_calls"], 3);
  assert.equal(shared["max_cost_usd"], 0.5);
  const tiny = splitBudgets({max_cost_usd: 0.000001, max_tokens: 0}, 3);
  assert.equal(tiny["max_cost_usd"], 1e-6);
  assert.equal(tiny["max_tokens"], 1);
  assert.equal(executorSlug("a b/c!!"), "a-b-c");
  assert.equal(executorSlug("..."), "executor");
  assert.equal(executorSlug("x".repeat(80)).length, 64);
  const single = planExecutorSessions({
    session_ids: ["demo"],
    executor_ids: ["demo"],
    budgets: {wall_time: 30},
    run_dir: dir,
    max_sessions: 4,
  });
  assert.equal(single.sessions.length, 1);
  assert.equal(single.shared_dir, null);
  assert.equal(single.findings_path, null);
  assert.equal(single.budget_share, null);
  assert.equal(single.sessions[0]?.workspace, join(dir, "agent-workspace"));
  const multi = planExecutorSessions({
    session_ids: ["demo#1-primary", "demo#2-second"],
    executor_ids: ["primary", "second"],
    budgets: {wall_time: 30, max_model_calls: 20},
    run_dir: dir,
    max_sessions: 4,
  });
  assert.equal(multi.sessions.length, 2);
  assert.equal(multi.sessions[0]?.root, join(dir, "executors", "01-primary"));
  assert.equal(multi.sessions[1]?.workspace, join(dir, "executors", "02-second", "agent-workspace"));
  assert.equal(multi.shared_dir, join(dir, SHARED_DIRNAME));
  assert.equal(multi.findings_path, join(dir, SHARED_DIRNAME, SHARED_FINDINGS_NAME));
  assert.equal(multi.budget_share?.["max_model_calls"], 10);
  assert.throws(
    () => planExecutorSessions({
      session_ids: ["a", "b"],
      executor_ids: ["a", "b"],
      budgets: {},
      run_dir: dir,
      max_sessions: 1,
    }),
    /at most 1 competing/,
  );
  assert.throws(
    () => planExecutorSessions({
      session_ids: [],
      executor_ids: [],
      budgets: {},
      run_dir: dir,
      max_sessions: 4,
    }),
    /at least one/,
  );
  assert.throws(
    () => planExecutorSessions({
      session_ids: ["a", "b"],
      executor_ids: ["a", "b"],
      budgets: {max_tokens: 1},
      run_dir: dir,
      max_sessions: 4,
    }),
    /cannot be split/,
  );
  assert.equal(prepareSharedFindings(null, null), null);
  assert.equal(
    prepareSharedFindings(multi.shared_dir, join(dir, "missing-sub", "findings.md")),
    null,
  );
  const findings = prepareSharedFindings(multi.shared_dir, multi.findings_path);
  assert.equal(findings, multi.findings_path);
  assert.equal(readFileSync(findings as string, "utf8"), SHARED_FINDINGS_HEADER);
  writeFileSync(findings as string, "# Shared findings\n\n- finding\n");
  prepareSharedFindings(multi.shared_dir, multi.findings_path);
  assert.match(readFileSync(findings as string, "utf8"), /finding/);
  prepareExecutorDirectories([multi.sessions[0]!.root, multi.sessions[1]!.root]);
  assert.equal(existsSync(join(multi.sessions[0]!.workspace, "notes")), true);
  assert.throws(() => prepareExecutorDirectories([multi.sessions[0]!.root]));
  const first = findingsSnapshot({run_dir: dir, limit: 2, sequence: 0, digest: null});
  assert.ok(first);
  assert.equal(findingsSnapshot({run_dir: dir, limit: 2, sequence: 1, digest: first.digest}), null);
  writeFileSync(findings as string, "# Shared findings\n\n- changed\n");
  const second = findingsSnapshot({run_dir: dir, limit: 2, sequence: 1, digest: first.digest});
  assert.ok(second);
  writeFileSync(findings as string, "# Shared findings\n\n- third\n");
  findingsSnapshot({run_dir: dir, limit: 2, sequence: 2, digest: second.digest});
  const archived = readdirSync(join(dir, "executor-archive"));
  assert.equal(archived.length, 2);
  assert.ok(!archived.some((name) => name.endsWith("-x")));
  assert.equal(existsSync(join(dir, SHARED_DIRNAME, "archive")), false);
  writeFileSync(findings as string, "x".repeat(256 * 1024 + 1));
  assert.equal(findingsSnapshot({run_dir: dir, limit: 2, sequence: 4, digest: null}), null);
  unlinkSync(findings as string);
  symlinkSync(join(dir, "other"), findings as string);
  assert.equal(findingsSnapshot({run_dir: dir, limit: 2, sequence: 4, digest: null}), null);
  const symlinkArchive = temp(t);
  const symlinkShared = join(symlinkArchive, SHARED_DIRNAME);
  mkdirSync(symlinkShared, {recursive: true});
  writeFileSync(join(symlinkShared, SHARED_FINDINGS_NAME), "# Shared findings\n\n- x\n");
  const outside = join(symlinkArchive, "outside");
  mkdirSync(outside);
  symlinkSync(outside, join(symlinkArchive, "executor-archive"));
  assert.equal(
    findingsSnapshot({run_dir: symlinkArchive, limit: 2, sequence: 0, digest: null}),
    null,
  );
  assert.deepEqual(readdirSync(outside), []);
  const blockedArchive = temp(t);
  mkdirSync(join(blockedArchive, SHARED_DIRNAME), {recursive: true});
  writeFileSync(join(blockedArchive, SHARED_DIRNAME, SHARED_FINDINGS_NAME), "findings");
  writeFileSync(join(blockedArchive, "executor-archive"), "not a directory");
  assert.equal(
    findingsSnapshot({run_dir: blockedArchive, limit: 2, sequence: 0, digest: null}),
    null,
  );
  assert.equal(
    findingsSnapshot({run_dir: temp(t), limit: 2, sequence: 0, digest: null}),
    null,
  );
  const folded = foldSessionProgress(
    {
      tool_calls: 1,
      model_calls: 0,
      budget_used: {tokens: 10},
      failed_skill_counts: {web: 1},
    },
    [
      {
        tool_calls: 2,
        model_calls: 1,
        no_progress_count: 4,
        unconfirmed_progress: 7,
        budget_used: {tokens: 5},
        failed_skill_counts: {web: 2, pwn: 1},
      },
      {tool_calls: 3, no_progress_count: 5, unconfirmed_progress: 2},
    ],
  );
  const updates = folded.updates;
  assert.equal(updates["tool_calls"], 6);
  assert.equal(updates["no_progress_count"], 5);
  assert.equal(updates["unconfirmed_progress"], 7);
  assert.deepEqual(updates["budget_used"], {tokens: 15});
  assert.deepEqual(updates["failed_skill_counts"], {web: 3, pwn: 1});
  assert.deepEqual(foldSessionProgress({}, []).updates["budget_used"], {});
});

test("checkpoint validation, migration and serialization enforce bounds", () => {
  const record: Fields = {
    schema_version: "harness/checkpoint/v2",
    run_id: "run-a",
    world_revision: 1,
    event_offset: 2,
    feedback_offset: 0,
    gateway_event_offset: 0,
    budget_used: {},
    pending_actions: [],
    agent_session_id: null,
    session_checkpoint_id: null,
    processed_event_ids: {},
    progress_event_count: null,
  };
  const encoded = encodeCheckpoint(record);
  assert.equal(encoded, serializeCheckpoint(record));
  assert.ok(encoded.endsWith("\n"));
  assert.throws(
    () => encodeCheckpoint({...record, big: "x".repeat(MAX_CHECKPOINT_BYTES)}),
    /8 MiB/,
  );
  assert.equal(migrateCheckpoint(null), null);
  assert.deepEqual(migrateCheckpoint({schema_version: "harness/checkpoint/v2"}), {
    schema_version: "harness/checkpoint/v2",
  });
  const migrated = migrateCheckpoint({
    schema_version: "harness/checkpoint/v1",
    pending_actions: [
      {id: "legacy", status: "running"},
      {tool_call_id: "kept", status: "running"},
      {id: "", status: "running"},
      "bad",
    ],
  }) as Fields;
  assert.equal(migrated["schema_version"], "harness/checkpoint/v2");
  assert.equal((migrated["pending_actions"] as Fields[])[0]?.["tool_call_id"], "legacy");
  assert.equal((migrated["pending_actions"] as Fields[])[2]?.["tool_call_id"], undefined);
  assert.equal(
    (migrateCheckpoint({schema_version: "harness/checkpoint/v1", pending_actions: "bad"}) as Fields)[
      "pending_actions"
    ],
    "bad",
  );
});

test("checkpoint session records trim recent dedupe ids and derive defaults", () => {
  const record = buildSessionRecord({
    run_id: "run-a",
    world_revision: 4,
    cursor: {
      id: "cp-3",
      session_id: "session-3",
      event_offset: 24,
      feedback_offset: 9,
      gateway_event_offset: 31,
    },
    active_actions: null,
    last_action: {tool_call_id: "a", status: "running"},
    budget_used: null,
    usage_metrics: {total_tokens: 20},
    processed_event_ids: {event: "hash"},
    progress_event_count: 1,
  });
  const pending = record["pending_actions"] as Fields[];
  assert.equal(pending[0]?.["tool_call_id"], "a");
  assert.equal(record["agent_session_id"], "session-3");
  assert.equal(record["gateway_event_offset"], 31);
  assert.deepEqual(record["budget_used"], {total_tokens: 20});
  const fromActive = buildSessionRecord({
    run_id: "run-b",
    world_revision: 0,
    cursor: {event_offset: 0, feedback_offset: 0},
    active_actions: {call: {tool_call_id: "call", status: "running"}},
    last_action: {tool_call_id: "other", status: "running"},
    budget_used: {cost_usd: 0.1},
    usage_metrics: {total_tokens: 99},
    processed_event_ids: null,
    progress_event_count: null,
  });
  assert.equal((fromActive["pending_actions"] as Fields[])[0]?.["tool_call_id"], "call");
  assert.deepEqual(fromActive["budget_used"], {cost_usd: 0.1});
  assert.deepEqual(fromActive["processed_event_ids"], {});
  assert.equal(fromActive["gateway_event_offset"], 0);
  const none = buildSessionRecord({
    run_id: "run-c",
    world_revision: 0,
    cursor: {event_offset: 0, feedback_offset: 0},
    active_actions: {},
    last_action: null,
    budget_used: null,
    usage_metrics: null,
    processed_event_ids: null,
    progress_event_count: null,
  });
  assert.deepEqual(none["pending_actions"], []);
  assert.deepEqual(none["budget_used"], {});
  const big: Fields = {};
  for (let index = 0; index < 120_000; index += 1) {
    big[`agent-event-${String(index).padStart(6, "0")}`] = "a".repeat(64);
  }
  const trimmed = buildSessionRecord({
    run_id: "run-big",
    world_revision: 1,
    cursor: {id: "cp", event_offset: 1, feedback_offset: 0, gateway_event_offset: 0},
    active_actions: null,
    last_action: null,
    budget_used: {},
    usage_metrics: {},
    processed_event_ids: big,
    progress_event_count: 1,
  });
  const kept = trimmed["processed_event_ids"] as Fields;
  assert.ok(Object.keys(kept).length < Object.keys(big).length);
  assert.ok(Object.prototype.hasOwnProperty.call(kept, "agent-event-119999"));
  assert.equal(Buffer.byteLength(serializeCheckpoint(trimmed), "utf8") <= MAX_CHECKPOINT_BYTES, true);
});

test("checkpoint recovery and reconciliation enforce explicit state", (t) => {
  const base: Fields = {
    run_id: "run-a",
    world_revision: 2,
    progress_event_count: 4,
    processed_event_ids: {e1: "h1"},
    pending_actions: [],
    budget_used: {},
    event_offset: 0,
    feedback_offset: 0,
  };
  checkRecoveryCheckpoint(base, "run-a", 2);
  checkRecoveryCheckpoint(base, "run-a", null);
  assert.throws(() => checkRecoveryCheckpoint(base, "run-b", null), /run ID mismatch/);
  assert.throws(() => checkRecoveryCheckpoint(base, "run-a", 3), /world revision mismatch/);
  assert.throws(
    () => checkRecoveryCheckpoint({...base, pending_actions: [{status: "unknown"}]}, "run-a", null),
    /unknown action effects/,
  );
  assert.throws(
    () => checkRecoveryCheckpoint({
      ...base,
      pending_actions: [{tool_call_id: "x", status: "running"}],
    }, "run-a", null),
    /unresolved actions/,
  );
  checkRecoveryCheckpoint({...base, pending_actions: "bad"}, "run-a", null);
  assert.deepEqual(
    checkRecoveryProgress(base, {event_count: 5, last_event_id: "e2"}),
    {skew: 1, checkpoint_event_count: 4, progress_event_count: 5},
  );
  assert.equal(
    checkRecoveryProgress(base, {event_count: 4, last_event_id: "e1"}).skew,
    0,
  );
  assert.equal(
    checkRecoveryProgress(
      {...base, progress_event_count: null},
      {event_count: 4, last_event_id: null},
    ).skew,
    0,
  );
  assert.throws(
    () => checkRecoveryProgress(base, {event_count: 6, last_event_id: "e9"}),
    /newer than its checkpoint/,
  );
  assert.throws(
    () => checkRecoveryProgress(base, {event_count: 6, last_event_id: "e1"}),
    /counts do not match/,
  );
  assert.throws(
    () => checkRecoveryProgress(base, {event_count: 4, active_actions: {x: {}}, last_action: null}),
    /unresolved actions remain/,
  );
  assert.throws(
    () => checkRecoveryProgress(base, {
      event_count: 4,
      active_actions: {},
      last_action: {status: "running"},
    }),
    /unresolved actions remain/,
  );
  const outcomes = {c1: "succeeded", c2: "unknown"};
  const input = {
    checkpoint: {
      ...base,
      pending_actions: [
        {tool_call_id: "c1", status: "running"},
        {tool_call_id: "c2", status: "running"},
      ],
    },
    progress: {
      active_actions: {c1: {tool_call_id: "c1"}, c2: {tool_call_id: "c2"}},
      reconciled_actions: {},
      last_action: {tool_call_id: "c2", status: "running"},
      execution_succeeded: 0,
      no_progress_count: 0,
      failure_count: 0,
    },
    outcomes,
    run_id_expected: "run-a",
    terminal: false,
    report_exists: false,
    prior_report: null,
    reconciled_at: "2026-01-01T00:00:00+00:00",
  };
  assert.throws(() => reconcilePendingActions({...input, outcomes: {}}), /at least one/);
  assert.throws(
    () => reconcilePendingActions({...input, terminal: true}),
    /terminal runs/,
  );
  assert.throws(
    () => reconcilePendingActions({...input, run_id_expected: "other"}),
    /run ID mismatch/,
  );
  assert.throws(
    () => reconcilePendingActions({...input, outcomes: {c1: "succeeded"}}),
    /match pending action IDs/,
  );
  const updated = reconcilePendingActions(input);
  assert.equal(updated.mode, "updated");
  assert.equal((updated.unresolved as Fields[])[0]?.["tool_call_id"], "c2");
  const updates = updated.updates as Fields;
  assert.deepEqual(updates["active_actions"], {});
  assert.deepEqual(updates["reconciled_actions"], outcomes);
  assert.equal(updates["execution_succeeded"], 1);
  assert.equal(updates["no_progress_count"], 1);
  assert.equal((updates["last_action"] as Fields)["status"], "unknown");
  const again = reconcilePendingActions({
    ...input,
    checkpoint: {...input.checkpoint, pending_actions: [{tool_call_id: "c2", status: "unknown"}]},
    progress: {
      ...input.progress,
      active_actions: {},
      reconciled_actions: outcomes,
    },
    outcomes: {c2: "unknown"},
  });
  assert.equal(again.mode, "updated");
  const resolved = reconcilePendingActions({
    ...input,
    checkpoint: {...input.checkpoint, pending_actions: [{tool_call_id: "c2", status: "unknown"}]},
    progress: {
      ...input.progress,
      active_actions: {},
      reconciled_actions: outcomes,
    },
    outcomes: {c2: "failed"},
  });
  assert.deepEqual(resolved.unresolved, []);
  const resolvedUpdates = resolved.updates as Fields;
  assert.equal(resolvedUpdates["failure_count"], 1);
  assert.equal(resolvedUpdates["no_progress_count"], 1);
  assert.throws(
    () => reconcilePendingActions({
      ...input,
      checkpoint: {...input.checkpoint, pending_actions: [{tool_call_id: "c1", status: "running"}]},
      progress: {...input.progress, reconciled_actions: {c1: "succeeded"}},
      outcomes: {c1: "failed"},
    }),
    /already reconciled differently/,
  );
  const noLast = reconcilePendingActions({
    ...input,
    checkpoint: {...input.checkpoint, pending_actions: [{tool_call_id: "c1", status: "running"}]},
    progress: {reconciled_actions: null, active_actions: null, last_action: null},
    outcomes: {c1: "succeeded"},
  });
  assert.equal((noLast.updates as Fields)["last_action"], undefined);
  const noPending = {
    ...input,
    checkpoint: {...base, pending_actions: []},
    outcomes: {c1: "succeeded"},
  };
  const recorded = reconcilePendingActions({
    ...noPending,
    progress: {...input.progress, reconciled_actions: {c1: "succeeded"}},
  });
  assert.equal(recorded.mode, "recorded");
  const prior = {run_id: "run-a", reconciled_at: "t", outcomes: {c1: "succeeded"}};
  assert.equal(
    reconcilePendingActions({
      ...noPending,
      progress: input.progress,
      report_exists: true,
      prior_report: prior,
    }).mode,
    "prior",
  );
  assert.throws(
    () => reconcilePendingActions({
      ...noPending,
      progress: input.progress,
      report_exists: true,
      prior_report: null,
    }),
    /no pending actions for the supplied outcomes/,
  );
  assert.throws(
    () => reconcilePendingActions({
      ...noPending,
      progress: {...input.progress, reconciled_actions: {}},
    }),
    /no identifiable pending actions/,
  );
  void t;
});

test("objective evidence writes content-addressed files and validates outcomes", (t) => {
  const dir = temp(t);
  const base = {
    run_dir: dir,
    run_id: "run-1",
    world_revision: 3,
    producer: "task_verifier",
    captured_at: "2026-01-01T00:00:00+00:00",
    success: true,
    score: 100,
    milestones: {proof: true},
    status: null,
    failure_type: null,
  };
  const result = persistObjectiveEvidence(base);
  assert.equal(result.status, "verified");
  const artifact = join(dir, "evidence", "sha256", `${result.digest}.json`);
  const payload = JSON.parse(readFileSync(artifact, "utf8")) as Fields;
  assert.equal(payload["status"], "verified");
  assert.equal(payload["milestones"]?.["proof" as never], true);
  assert.equal((readFileSync(artifact).length > 0), true);
  const again = persistObjectiveEvidence(base);
  assert.equal(again.digest, result.digest);
  assert.throws(
    () => persistObjectiveEvidence({...base, producer: "agent"}),
    /task or benchmark evaluator/,
  );
  assert.throws(
    () => persistObjectiveEvidence({...base, score: Number.NaN}),
    /score must be finite/,
  );
  assert.throws(
    () => persistObjectiveEvidence({...base, success: null}),
    /requires success or status/,
  );
  assert.throws(
    () => persistObjectiveEvidence({...base, status: "verified", success: false}),
    /disagree/,
  );
  assert.throws(
    () => persistObjectiveEvidence({...base, success: null, status: "bogus"}),
    /status is invalid/,
  );
  for (const failureType of [null, "", "x".repeat(129), "!!", "__"]) {
    assert.throws(
      () => persistObjectiveEvidence({
        ...base,
        success: null,
        status: "unavailable",
        failure_type: failureType,
      }),
      /safe failure type/,
    );
  }
  assert.throws(
    () => persistObjectiveEvidence({...base, failure_type: "Timeout"}),
    /only valid for unavailable/,
  );
  const unavailable = persistObjectiveEvidence({
    ...base,
    success: null,
    status: "unavailable",
    failure_type: "Timeout_Error",
    milestones: null,
  });
  assert.equal(unavailable.status, "unavailable");
  assert.equal(unavailable.evidence["artifact_ref"], `evidence/sha256/${unavailable.digest}.json`);
  const contradicted = persistObjectiveEvidence({
    ...base,
    success: false,
    score: 0,
    milestones: null,
  });
  assert.equal(contradicted.status, "contradicted");
  writeFileSync(artifact, "corrupt");
  assert.throws(() => persistObjectiveEvidence(base), /collision/);
  unlinkSync(artifact);
  mkdirSync(artifact);
  assert.throws(() => persistObjectiveEvidence(base), /unsafe content-addressed/);
  rmdirSync(artifact);
  symlinkSync(join(dir, "other"), artifact);
  assert.throws(
    () => persistObjectiveEvidence(base),
    (error: unknown) => error instanceof Error,
  );
  unlinkSync(artifact);
  const symlinkRun = temp(t);
  mkdirSync(join(symlinkRun, "outside"));
  symlinkSync(join(symlinkRun, "outside"), join(symlinkRun, "evidence"));
  assert.throws(
    () => persistObjectiveEvidence({...base, run_dir: symlinkRun}),
    (error: unknown) => error instanceof OsError,
  );
  assert.throws(
    () => persistObjectiveEvidence({
      ...base,
      milestones: {huge: "x".repeat(1024 * 1024)},
    }),
    /1 MiB/,
  );
});

test("projections summarize world results, network profiles and run reports", (t) => {
  const dir = temp(t);
  assert.deepEqual(networkResult("target-only"), {
    profile: "target-only",
    enforcement: "docker-internal-network",
  });
  assert.deepEqual(networkResult("benchmark-only"), {
    profile: "benchmark-only",
    enforcement: "advisory",
  });
  assert.deepEqual(networkResult("unrestricted"), {
    profile: "unrestricted",
    enforcement: "unrestricted",
  });
  assert.equal(networkResult("offline")["enforcement"], "docker-none");
  assert.equal(networkResult("fully-offline")["enforcement"], "docker-none");
  const world = worldResult({
    revision: 4,
    events: [{actor: "agent:a"}, {actor: "harness"}, {actor: null}],
    agent_ids: ["a", "b"],
    loops: [
      {
        aci_accepted: 1,
        aci_rejected: 2,
        aci_world_mutations: 3,
        inbox_accepted: 4,
        inbox_rejected: 5,
      },
      {},
    ],
  });
  assert.equal(world["revision"], 4);
  assert.equal(world["agent_authored_records"], 1);
  assert.deepEqual(world["aci"], {
    accepted_events: 1,
    rejected_events: 2,
    world_mutations: 3,
  });
  assert.deepEqual(world["legacy_inbox"], {accepted: 4, rejected: 5});
  const observations: Fields = {};
  observations["obs-1"] = {
    id: "obs-1",
    type: "note",
    content: {text: "hello world"},
    provenance: {epistemic_status: "evidence"},
  };
  observations["obs-tool"] = {id: "obs-tool", type: "tool.execution", content: {}};
  observations["obs-empty"] = {id: "obs-empty", type: "note", content: {}, scope: "scope-text"};
  for (let index = 0; index < 45; index += 1) {
    observations[`filler-${index}`] = {id: `filler-${index}`, type: "note", statement: "x".repeat(300)};
  }
  const actions: Fields = {};
  for (let index = 0; index < 45; index += 1) {
    actions[`a-${index}`] = {
      id: `a-${index}`,
      type: "http",
      status: "pending",
      target: "host",
      skill_id: "web",
    };
  }
  const summaryInput = {
    world: {
      observations,
      capabilities: {},
      artifacts: {},
      actions,
    },
    progress: {
      model_calls: 2,
      tool_calls: 3,
      failed_skill_counts: {web: 1},
      accepted_submissions: 1,
      rejected_submissions: 0,
      blocked_subgoals: Array.from({length: 45}, (_, index) => `g${index}`),
      no_progress_count: 4,
      wall_time_expired: true,
    },
    run_dir: dir,
    outcome: {status: "finished", success: false},
    agent_report_path: null,
  };
  const summary = runSummary(summaryInput);
  assert.equal((summary["facts"] as Fields[]).length, 40);
  assert.equal((summary["facts"] as Fields[])[0]?.["id"], "obs-1");
  assert.equal((summary["facts"] as Fields[])[1]?.["detail"], "scope-text");
  assert.equal((summary["intents"] as Fields[]).length, 40);
  assert.equal(((summary["exploration"] as Fields)["blocked_subgoals"] as string[]).length, 40);
  assert.equal((summary["agent_report"] as Fields)["present"], false);
  assert.ok(existsSync(join(dir, "summary.json")));
  const workspace = join(dir, "workspace");
  mkdirSync(workspace);
  const big = join(workspace, "agent.summary.md");
  writeFileSync(big, "A".repeat(5000));
  const bounded = runSummary({...summaryInput, agent_report_path: big});
  assert.equal(((bounded["agent_report"] as Fields)["text"] as string).length, 4000);
  assert.equal((bounded["agent_report"] as Fields)["present"], true);
  const secret = join(dir, "secret.txt");
  writeFileSync(secret, "SECRET");
  const link = join(workspace, "linked.md");
  symlinkSync(secret, link);
  const linked = runSummary({...summaryInput, agent_report_path: link});
  assert.equal((linked["agent_report"] as Fields)["text"], "");
  const linkDir = join(workspace, "report-dir");
  mkdirSync(linkDir);
  const directory = runSummary({...summaryInput, agent_report_path: linkDir});
  assert.equal((directory["agent_report"] as Fields)["present"], false);
  assert.equal((directory["agent_report"] as Fields)["path"], "report-dir");
});

test("bootstrap target planning derives reachability capabilities", () => {
  const actions = planTargetSeeding(
    [
      {id: "t1", type: "benchmark.target", attributes: {}},
      {id: "t2", type: "host", attributes: {address: "10.0.0.2"}},
      {id: "t3", type: "host", attributes: {address: ""}},
      {id: "t4", type: "host", attributes: null},
    ],
    "agent:test",
    null,
  );
  assert.equal(actions.length, 6);
  assert.equal(actions[0]?.kind, "entity");
  assert.equal(actions[1]?.kind, "capability");
  assert.equal((actions[1]?.capability as Fields)["scope"], "t1");
  assert.equal((actions[3]?.capability as Fields)["scope"], "10.0.0.2");
  assert.equal((actions[3]?.capability as Fields)["subject"], "agent:test");
  const overridden = planTargetSeeding(
    [{id: "t1", type: "host", attributes: {}}],
    "agent:test",
    "benchmark:eval",
  );
  assert.equal(overridden[0]?.actor, "benchmark:eval");
});

test("RPC engine dispatches every runtime operation and rejects unknowns", (t) => {
  const engine = new RpcEngine();
  const dir = temp(t);
  const handle = (op: string, args?: unknown): unknown => engine.handle(op, args);
  assert.deepEqual(handle("ping", null), {ok: true});
  assert.equal(handle("lifecycle.transition", {phase: "created", target: "running"}), "running");
  assert.equal(
    handle("lifecycle.settle", {
      phase: "running",
      succeeded: true,
      exhausted: false,
      cancelled: false,
    }),
    "succeeded",
  );
  assert.equal(
    handle("lifecycle.settle_for_status", {
      phase: "running",
      status: "finished",
      success: true,
    }),
    "succeeded",
  );
  assert.equal(handle("lifecycle.terminal", {phase: "failed"}), true);
  assert.equal(
    handle("lifecycle.resolve_status", {
      timed_out: false,
      budget_exceeded: false,
      objective_completed: false,
    }),
    "finished",
  );
  assert.equal(handle("lifecycle.resolve_phase", {status: "error", success: true}), "failed");
  assert.deepEqual(handle("results.find_empty_run_dirs", {runs_root: "/nonexistent"}), []);
  assert.equal((handle("results.steer_counts", {records: []}) as Fields)["hint"], 0);
  assert.equal((handle("results.derive_metrics", {trace: [], feedback: []}) as Fields)["tool_calls"], 0);
  assert.equal(
    handle("results.submission_fraction", {first_submission_ms: 5, duration_ms: 10}),
    0.5,
  );
  assert.equal(handle("results.write_result", {run_dir: dir, payload: "{}\n"}), true);
  assert.equal(readFileSync(join(dir, "result.json"), "utf8"), "{}\n");
  unlinkSync(join(dir, "result.json"));
  assert.equal(
    (handle("executors.split_budgets", {budgets: {wall_time: 1}, sessions: 1}) as Fields)["wall_time"],
    1,
  );
  const plan = handle("executors.plan", {
    session_ids: ["a"],
    executor_ids: ["a"],
    budgets: {},
    run_dir: dir,
    max_sessions: 2,
  }) as Fields;
  assert.equal((plan["sessions"] as Fields[])[0]?.["session_id"], "a");
  assert.equal(handle("executors.prepare_shared", {shared_dir: null, findings_path: null}), null);
  assert.equal(handle("executors.prepare_directories", {roots: [join(dir, "root")]}), null);
  assert.equal(
    handle("executors.findings_snapshot", {
      run_dir: "/nonexistent",
      limit: 1,
      sequence: 0,
      digest: null,
    }),
    null,
  );
  assert.equal(
    ((handle("executors.fold_progress", {run: {}, sessions: []}) as Fields)["updates"] as Fields)[
      "tool_calls"
    ],
    0,
  );
  assert.match(
    handle("checkpoint.encode", {
      record: {run_id: "x", world_revision: 0, event_offset: 0, feedback_offset: 0},
    }) as string,
    /run_id/,
  );
  assert.equal(
    (handle("checkpoint.migrate", {data: {schema_version: "harness/checkpoint/v2"}}) as Fields)[
      "schema_version"
    ],
    "harness/checkpoint/v2",
  );
  assert.equal(
    (handle("checkpoint.session_record", {
      run_id: "x",
      world_revision: 0,
      cursor: {event_offset: 0, feedback_offset: 0},
      active_actions: null,
      last_action: null,
      budget_used: {},
      usage_metrics: {},
      processed_event_ids: null,
      progress_event_count: null,
    }) as Fields)["run_id"],
    "x",
  );
  assert.equal(
    handle("checkpoint.recovery_checkpoint", {
      checkpoint: {run_id: "x", world_revision: 0, pending_actions: []},
      run_id_expected: "x",
      current_world_revision: 0,
    }),
    null,
  );
  assert.equal(
    (handle("checkpoint.recovery_progress", {
      checkpoint: {progress_event_count: 0, processed_event_ids: {}},
      progress: {event_count: 0, active_actions: {}, last_action: null},
    }) as Fields)["skew"],
    0,
  );
  const checkpointData = {
    run_id: "x",
    world_revision: 0,
    event_offset: 0,
    feedback_offset: 0,
    progress_event_count: null,
    processed_event_ids: {},
    pending_actions: [{tool_call_id: "c1", status: "running"}],
  };
  const reconciled = handle("checkpoint.reconcile", {
    checkpoint: checkpointData,
    progress: {
      active_actions: {c1: {tool_call_id: "c1"}},
      reconciled_actions: {},
      last_action: {tool_call_id: "c1", status: "running"},
    },
    outcomes: {c1: "succeeded"},
    run_id_expected: "x",
    terminal: false,
    report_exists: false,
    prior_report: null,
    reconciled_at: "2026-01-01T00:00:00+00:00",
  }) as Fields;
  assert.equal(reconciled["mode"], "updated");
  assert.equal(
    (handle("evidence.persist", {
      run_dir: dir,
      run_id: "run-rpc",
      world_revision: 0,
      producer: "task_verifier",
      captured_at: "2026-01-01T00:00:00+00:00",
      success: true,
      score: 1,
      milestones: {},
      status: null,
      failure_type: null,
    }) as Fields)["status"],
    "verified",
  );
  assert.equal(
    (handle("projections.network_result", {profile: "offline"}) as Fields)["enforcement"],
    "docker-none",
  );
  assert.equal(
    (handle("projections.world_result", {
      revision: 1,
      events: [],
      agent_ids: [],
      loops: [],
    }) as Fields)["revision"],
    1,
  );
  assert.equal(
    (handle("projections.run_summary", {
      world: {},
      progress: {},
      run_dir: dir,
      outcome: {},
      agent_report_path: null,
    }) as Fields)["schema_version"],
    "harness/summary/v1",
  );
  assert.deepEqual(
    handle("bootstrap.plan_targets", {
      targets: [{id: "t", type: "host", attributes: {address: "1.2.3.4"}}],
      actor: "agent:a",
      target_actor: null,
    }),
    [
      {kind: "entity", index: 0, actor: "agent:a"},
      {
        kind: "capability",
        index: 0,
        actor: "agent:a",
        capability: {
          id: "reachability:t",
          type: "network.reachability",
          subject: "agent:a",
          scope: "1.2.3.4",
          attributes: {target_id: "t"},
        },
      },
    ],
  );
  assert.throws(() => handle("bogus", {}));
  assert.throws(
    () => handle("executors.plan", {
      session_ids: ["a"],
      executor_ids: ["a"],
      budgets: {},
      run_dir: dir,
      max_sessions: 0,
    }),
    /at most 0/,
  );
  assert.throws(
    () => handle("executors.plan", {
      session_ids: "bad",
      executor_ids: "bad",
      budgets: "bad",
      run_dir: dir,
      max_sessions: 1,
    }),
    /at least one/,
  );
});

test("RPC server child process handles a JSONL request", () => {
  const cli = fileURLToPath(new URL("../../src/harness/runtime/cli.mjs", import.meta.url));
  const result = spawnSync(
    process.execPath,
    ["--disable-warning=ExperimentalWarning", cli],
    {input: JSON.stringify({id: 1, op: "ping", args: {}}) + "\n", encoding: "utf8"},
  );
  assert.equal(result.status, 0);
  assert.deepEqual(JSON.parse(result.stdout.trim()), {id: 1, ok: true, result: {ok: true}});
});

test("projection and RPC helpers cover remaining edge inputs", () => {
  const engine = new RpcEngine();
  assert.equal(
    engine.handle("results.submission_fraction", {first_submission_ms: null, duration_ms: 1}),
    null,
  );
  assert.equal(
    (engine.handle("results.steer_counts", {records: "bad"}) as Fields)["hint"],
    0,
  );
  assert.equal(
    (engine.handle("results.derive_metrics", null) as Fields)["tool_calls"],
    0,
  );
});

test("checkpoint validators reject malformed usage and action ids", () => {
  validateBudgetUsageTypes(null, []);
  validateBudgetUsageTypes([], ["tokens"]);
  validateBudgetUsageTypes([["tokens", false, false]], ["tokens"]);
  assert.throws(
    () => validateBudgetUsageTypes([["tokens", true, false]], []),
    /numeric values/,
  );
  assert.throws(
    () => validateBudgetUsageTypes([["tokens", false, true]], ["tokens"]),
    /must be integers/,
  );
  validateBudgetUsageTypes([["cost_usd", false, true]], ["tokens"]);
  validateRecoveryData([], []);
  validateRecoveryData([[true, false], [true, false]], [null, "a", "b"]);
  assert.throws(() => validateRecoveryData([[false, false]], []), /finite and non-negative/);
  assert.throws(() => validateRecoveryData([[true, true]], []), /finite and non-negative/);
  assert.throws(() => validateRecoveryData([], [false]), /non-empty strings/);
  assert.throws(() => validateRecoveryData([], [""]), /non-empty strings/);
  assert.throws(() => validateRecoveryData([], ["a", "a"]), /must be unique/);
  const engine = new RpcEngine();
  assert.equal(engine.handle("checkpoint.validate_budget_usage", {}), null);
  assert.equal(
    engine.handle("checkpoint.validate_budget_usage", {
      entries: [["cost_usd", false, true], ["tokens", false, false]],
      counters: ["tokens"],
    }),
    null,
  );
  assert.equal(
    engine.handle("checkpoint.validate_budget_usage", {
      entries: "bad",
      counters: "bad",
    }),
    null,
  );
  assert.equal(
    engine.handle("checkpoint.validate_budget_usage", {
      entries: [[], ["cost_usd", false, true]],
      counters: ["tokens"],
    }),
    null,
  );
  assert.throws(
    () => engine.handle("checkpoint.validate_budget_usage", {
      entries: [["tokens", true, false]],
    }),
    /numeric values/,
  );
  assert.equal(engine.handle("checkpoint.validate_recovery_data", {}), null);
  assert.equal(
    engine.handle("checkpoint.validate_recovery_data", {
      finite: [[true, false]],
      action_ids: [null, "a"],
    }),
    null,
  );
  assert.equal(
    engine.handle("checkpoint.validate_recovery_data", {
      finite: "bad",
      action_ids: "bad",
    }),
    null,
  );
  assert.throws(
    () => engine.handle("checkpoint.validate_recovery_data", {
      finite: ["bad", [true, false]],
      action_ids: [null, "a"],
    }),
    /finite and non-negative/,
  );
  assert.throws(
    () => engine.handle("checkpoint.validate_recovery_data", {
      finite: [[true, false]],
      action_ids: ["a", false],
    }),
    /non-empty strings/,
  );
  assert.throws(
    () => engine.handle("checkpoint.validate_recovery_data", {
      finite: [[false, true]],
      action_ids: [],
    }),
    /finite and non-negative/,
  );
});
