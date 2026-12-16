import assert from "node:assert/strict";
import {test} from "node:test";
import {
  CONTEXT_BRIEF_FACTS,
  MAX_CORRELATIONS,
  SLOW_TOOL_CALL_MS,
  aciOutcome,
  canonicalJson,
  carryForwardBrief,
  codePointLength,
  compareCodePoints,
  contextPromptTokens,
  correlateToolEvent,
  decisionPlan,
  decisionTraceData,
  dedupeCreate,
  dedupeEventPlan,
  dedupeRecord,
  dedupeRestore,
  dedupeSnapshot,
  deepEqual,
  escapeRegExp,
  duplicateEventPlan,
  eventFingerprint,
  eventObservationPlan,
  finalizePlan,
  finishIngestTraceData,
  hintPlan,
  holdStopForGrace,
  ingressPlan,
  isRecord,
  liveIngestTraceData,
  metricsSnapshot,
  missingSections,
  modelResponsePlan,
  pyRstrip,
  pythonTruthy,
  reaskFinalizePlan,
  sessionSteerPlans,
  submissionDuePlan,
  toolEventPlan,
  verificationApplyPlan,
  verificationPlan,
} from "../../src/harness/solver_loop/logic.mts";
import type {Fields} from "../../src/harness/solver_loop/logic.mts";
import {RpcEngine, encodeError} from "../../src/harness/solver_loop/rpc.mts";

test("low-level helpers cover Python-compatible serialization and truthiness", () => {
  assert.equal(isRecord({}), true);
  assert.equal(isRecord(null), false);
  assert.equal(isRecord([]), false);
  assert.equal(codePointLength("😀a"), 2);
  assert.equal(compareCodePoints("a", "b") < 0, true);
  assert.equal(compareCodePoints("b", "a") > 0, true);
  assert.equal(compareCodePoints("ab", "a") > 0, true);
  assert.equal(compareCodePoints("a", "a"), 0);
  assert.equal(compareCodePoints("😀", "\uffff") > 0, true);

  assert.equal(pythonTruthy(null), false);
  assert.equal(pythonTruthy(undefined), false);
  assert.equal(pythonTruthy(false), false);
  assert.equal(pythonTruthy(0), false);
  assert.equal(pythonTruthy(1), true);
  assert.equal(pythonTruthy(""), false);
  assert.equal(pythonTruthy("x"), true);
  assert.equal(pythonTruthy([]), false);
  assert.equal(pythonTruthy([1]), true);
  assert.equal(pythonTruthy({}), false);
  assert.equal(pythonTruthy({a: 1}), true);
  assert.equal(pythonTruthy(true), true);

  assert.equal(canonicalJson(null), "null");
  assert.equal(canonicalJson(undefined), "null");
  assert.equal(canonicalJson(true), "true");
  assert.equal(canonicalJson(false), "false");
  assert.equal(canonicalJson(2), "2");
  assert.equal(canonicalJson(Number.NaN), "null");
  assert.equal(canonicalJson("é"), '"é"');
  assert.equal(canonicalJson([1, "x"]), '[1,"x"]');
  assert.equal(
    canonicalJson({b: 1, a: {z: true, y: null}}),
    '{"a":{"y":null,"z":true},"b":1}',
  );
  assert.equal(canonicalJson(Symbol("s")), '"Symbol(s)"');

  assert.equal(pyRstrip("abc"), "abc");
  assert.equal(pyRstrip("abc \t\n"), "abc");
  for (const space of ["\t", "\x1c", "\u0085", "\u00a0", "\u1680", "\u2000", "\u2028",
    "\u2029", "\u202f", "\u205f", "\u3000"]) {
    assert.equal(pyRstrip(`x${space}`), "x", JSON.stringify(space));
  }
  assert.equal(pyRstrip("😀 "), "😀");

  assert.equal(deepEqual(1, 1), true);
  assert.equal(deepEqual(1, 2), false);
  assert.equal(deepEqual([1, [2]], [1, [2]]), true);
  assert.equal(deepEqual([1], [1, 2]), false);
  assert.equal(deepEqual([1], [2]), false);
  assert.equal(deepEqual(null, []), false);
  assert.equal(escapeRegExp("a.b*c"), "a\\.b\\*c");
});

test("missing summary sections match whole-word markers and fail closed on None", () => {
  const all = ["confirmed", "unconfirmed", "ruled out", "unfinished"];
  assert.deepEqual(missingSections(null), all);
  assert.deepEqual(missingSections(undefined), all);
  assert.deepEqual(missingSections(""), all);
  assert.deepEqual(missingSections("xconfirmed yunconfirmed zruled out"), all);
  assert.deepEqual(
    missingSections("已确认事实 未确认假设 已尝试并排除 未完成意图"),
    [],
  );
  assert.deepEqual(
    missingSections("CONFIRMED FACTS; unconfirmed; hypotheses; ruled out; tried and; unfinished; open intent"),
    [],
  );
  assert.deepEqual(missingSections("## Confirmed facts\nflag{ok}\n"), [
    "unconfirmed",
    "ruled out",
    "unfinished",
  ]);
});

test("event fingerprints follow Python canonical JSON ordering and UTF-8 hashing", () => {
  const data = {b: 1, a: "é", nested: {z: true, y: null}, arr: [1, "x"]};
  assert.equal(
    eventFingerprint("tool.result", data),
    "43c0da224dbba86d7f8dc15c648141825c50b491427847a994531b2ed8d9e494",
  );
  assert.equal(
    eventFingerprint("x", undefined),
    eventFingerprint("x", null),
  );
});

test("legacy tool event correlation covers ids, fallbacks and bounded history", () => {
  const explicit = correlateToolEvent({
    event_type: "tool.call",
    data: {tool_call_id: "call-1"},
    event_id: "evt-1",
    correlations: [],
    active_actions: [],
  });
  assert.equal(explicit.correlated, true);
  assert.equal(explicit.tool_call_id, "call-1");
  assert.deepEqual(explicit.correlations, [["evt-1", "call-1"]]);

  const lookedUp = correlateToolEvent({
    event_type: "tool.result",
    data: {},
    event_id: "evt-1",
    correlations: [["evt-1", "call-1"]],
    active_actions: [],
  });
  assert.equal(lookedUp.tool_call_id, "call-1");

  const invalidLookup = correlateToolEvent({
    event_type: "tool.call",
    data: {tool_call_id: "x".repeat(257)},
    event_id: "legacy-call-1",
    correlations: [["legacy-call-1", ""]],
    active_actions: [],
  });
  assert.equal(invalidLookup.correlated, true);
  assert.equal(invalidLookup.tool_call_id, "legacy_341da8066ae8cde4e4ac008b3b1de5c8");
  assert.deepEqual(invalidLookup.correlations, [["legacy-call-1", invalidLookup.tool_call_id]]);

  const boundary = correlateToolEvent({
    event_type: "tool.call",
    data: {tool_call_id: "x".repeat(256)},
    event_id: null,
    correlations: [],
    active_actions: [],
  });
  assert.equal(boundary.correlated, true);
  assert.equal(boundary.tool_call_id, "x".repeat(256));
  assert.deepEqual(boundary.correlations, []);

  const generated = correlateToolEvent({
    event_type: "tool.call",
    data: {tool_call_id: ""},
    event_id: null,
    correlations: [],
    active_actions: [],
  });
  assert.match(generated.tool_call_id ?? "", /^legacy_[0-9a-f]{32}$/);
  const emptyEventId = correlateToolEvent({
    event_type: "tool.call",
    data: {tool_call_id: 7},
    event_id: "",
    correlations: [],
    active_actions: [],
  });
  assert.match(emptyEventId.tool_call_id ?? "", /^legacy_[0-9a-f]{32}$/);
  assert.deepEqual(emptyEventId.correlations, []);

  const single = correlateToolEvent({
    event_type: "tool.result",
    data: {tool: "bash"},
    event_id: "evt-3",
    correlations: [],
    active_actions: [
      {tool: "other", tool_call_id: "wrong"},
      {tool: "bash", tool_call_id: "call-bash"},
    ],
  });
  assert.equal(single.tool_call_id, "call-bash");

  const unscoped = correlateToolEvent({
    event_type: "tool.result",
    data: {},
    event_id: null,
    correlations: [],
    active_actions: [{tool: "bash", tool_call_id: "only"}],
  });
  assert.equal(unscoped.tool_call_id, "only");

  const ambiguous = correlateToolEvent({
    event_type: "tool.result",
    data: {},
    event_id: null,
    correlations: [],
    active_actions: [
      {tool: "a", tool_call_id: "1"},
      {tool: "b", tool_call_id: "2"},
    ],
  });
  assert.equal(ambiguous.correlated, false);
  assert.equal(ambiguous.tool_call_id, null);

  const missingCandidate = correlateToolEvent({
    event_type: "tool.result",
    data: {tool: "bash"},
    event_id: null,
    correlations: [],
    active_actions: [{tool: "bash", tool_call_id: ""}],
  });
  assert.equal(missingCandidate.correlated, false);

  const noMatch = correlateToolEvent({
    event_type: "other",
    data: {},
    event_id: null,
    correlations: [],
    active_actions: [{tool: "bash", tool_call_id: "x"}],
  });
  assert.equal(noMatch.correlated, false);

  const full: [string, string][] = [];
  for (let index = 0; index < MAX_CORRELATIONS; index += 1) {
    full.push([`old-${index}`, `call-${index}`]);
  }
  const evicted = correlateToolEvent({
    event_type: "tool.call",
    data: {tool_call_id: "new-call"},
    event_id: "fresh",
    correlations: full,
    active_actions: [],
  });
  assert.equal(evicted.correlations.length, MAX_CORRELATIONS);
  assert.equal(evicted.correlations[0]?.[0], "old-1");
  assert.equal(evicted.correlations.at(-1)?.[0], "fresh");
});

test("tool event planning builds trace fields and bounded metrics", () => {
  const baseStats = {
    tool_calls: 2,
    tool_failures: 1,
    tool_time_ms: 500,
    slow_tool_calls: [
      {tool: "old", tool_call_id: "old", duration_ms: 50, is_error: false},
      {tool: "old2", tool_call_id: "old2", duration_ms: 20, is_error: false},
    ],
  };
  assert.deepEqual(toolEventPlan({
    event_type: "tool.call",
    data: {},
    event_id: null,
    last_action: {},
    stats: baseStats,
  }), {trace: null, metrics: null});

  const call = toolEventPlan({
    event_type: "tool.call",
    data: {tool: "bash", tool_call_id: "call-1"},
    event_id: "e".repeat(257),
    last_action: {skill_id: "recon"},
    stats: baseStats,
  });
  assert.deepEqual(call, {
    trace: {
      action_id: "call-1",
      data: {
        tool: "bash",
        tool_call_id: "call-1",
        skill_id: "recon",
        source_event_id: null,
      },
    },
    metrics: null,
  });

  const callEmpty = toolEventPlan({
    event_type: "tool.call",
    data: {tool_call_id: "call-2"},
    event_id: "",
    last_action: {},
    stats: baseStats,
  });
  assert.deepEqual(callEmpty.trace?.data, {
    tool: null,
    tool_call_id: "call-2",
    skill_id: null,
    source_event_id: "",
  });

  const result = toolEventPlan({
    event_type: "tool.result",
    data: {
      tool: "bash",
      tool_call_id: "call-1",
      duration_ms: 90000,
      is_error: false,
      exit_code: 0,
    },
    event_id: "evt-1",
    last_action: {skill_id: "recon", status: "succeeded"},
    stats: baseStats,
  });
  assert.equal(result.metrics?.tool_calls, 3);
  assert.equal(result.metrics?.tool_failures, 1);
  assert.equal(result.metrics?.tool_time_ms, 90500);
  assert.equal(result.metrics?.slow_tool_calls.length, 3);
  assert.equal(result.metrics?.slow_event, null);
  assert.equal(result.trace?.data["execution_status"], "succeeded");
  assert.equal(result.trace?.data["is_error"], false);
  assert.equal(result.trace?.data["source_event_id"], "evt-1");

  const slow = toolEventPlan({
    event_type: "tool.result",
    data: {
      tool: "bash",
      tool_call_id: "call-slow",
      duration_ms: SLOW_TOOL_CALL_MS,
      is_error: true,
      exit_code: 1,
    },
    event_id: null,
    last_action: {},
    stats: {
      tool_calls: 4,
      tool_failures: 2,
      tool_time_ms: 100,
      slow_tool_calls: [
        {tool: "a", tool_call_id: "a", duration_ms: 1, is_error: false},
        {tool: "b", tool_call_id: "b", duration_ms: 2, is_error: false},
        {tool: "c", tool_call_id: "c", duration_ms: 3, is_error: false},
        {tool: "d", tool_call_id: "d", duration_ms: 4, is_error: false},
        {tool: "e", tool_call_id: "e", duration_ms: 5, is_error: false},
      ],
    },
  });
  assert.equal(slow.metrics?.tool_failures, 3);
  assert.equal(slow.metrics?.slow_tool_calls.length, 5);
  assert.equal(slow.metrics?.slow_tool_calls[0]?.["tool"], "bash");
  assert.deepEqual(slow.metrics?.slow_event, {
    tool: "bash",
    tool_call_id: "call-slow",
    duration_ms: SLOW_TOOL_CALL_MS,
    threshold_ms: SLOW_TOOL_CALL_MS,
  });
  assert.equal(slow.trace?.data["is_error"], true);

  const negative = toolEventPlan({
    event_type: "tool.result",
    data: {
      tool_call_id: "call-neg",
      duration_ms: -5,
      is_error: 0,
      exit_code: true,
    },
    event_id: null,
    last_action: {},
    stats: baseStats,
  });
  assert.equal(negative.metrics?.tool_time_ms, 500);
  assert.equal(negative.metrics?.tool_failures, 1);
  assert.equal(negative.trace?.data["is_error"], false);

  const floatDuration = toolEventPlan({
    event_type: "tool.result",
    data: {tool_call_id: "call-float", duration_ms: 1.5, is_error: [], exit_code: 2},
    event_id: null,
    last_action: {},
    stats: baseStats,
  });
  assert.equal(floatDuration.metrics?.tool_time_ms, 500);
  assert.equal(floatDuration.metrics?.tool_failures, 2);

  const other = toolEventPlan({
    event_type: "other",
    data: {tool_call_id: "call-other"},
    event_id: null,
    last_action: {},
    stats: baseStats,
  });
  assert.equal(other.metrics, null);
  assert.equal(other.trace?.action_id, "call-other");
});

test("model response, context token and decision/ingest planners keep exact shapes", () => {
  assert.deepEqual(modelResponsePlan({}), {
    response: {
      provider: null,
      model: null,
      stop_reason: null,
      refusal: false,
      refusal_reason: null,
    },
    refusal: null,
  });
  assert.deepEqual(modelResponsePlan({
    provider: "p",
    model: "m",
    stop_reason: "stop",
    refusal: true,
    refusal_reason: "content_filter",
  }), {
    response: {
      provider: "p",
      model: "m",
      stop_reason: "stop",
      refusal: true,
      refusal_reason: "content_filter",
    },
    refusal: {provider: "p", model: "m", reason: "content_filter"},
  });
  assert.equal(modelResponsePlan({refusal: "true"}).response["refusal"], false);

  assert.equal(contextPromptTokens({}), 0);
  assert.equal(contextPromptTokens({input_tokens: 3000, cache_read_tokens: 10000}), 13000);
  assert.equal(contextPromptTokens({
    input_tokens: true,
    cache_read_tokens: 1.5,
  }), 0);
  assert.equal(contextPromptTokens({input_tokens: -3, cache_read_tokens: "5"}), 0);
  assert.equal(contextPromptTokens({input_tokens: 0}), 0);

  assert.deepEqual(decisionTraceData({
    action: "continue",
    reason: "no_control_action_required",
    event_type: "tool.result",
    event_id: null,
    world_revision: 2,
    no_progress_count: 1,
    remaining_budget_fraction: 0.5,
  }), {
    action: "continue",
    reason: "no_control_action_required",
    event_type: "tool.result",
    event_id: null,
    world_revision: 2,
    no_progress_count: 1,
    remaining_budget_fraction: 0.5,
  });
  assert.deepEqual(liveIngestTraceData({
    accepted: 1,
    rejected: 2,
    errors: [{line: 1}],
    revision_before: 3,
    revision_after: 4,
  }), {
    accepted: 1,
    rejected: 2,
    errors: [{line: 1}],
    revision_before: 3,
    revision_after: 4,
    live: true,
  });
  assert.deepEqual(finishIngestTraceData({
    accepted: 1,
    rejected: 0,
    errors: [],
  }), {accepted: 1, rejected: 0, errors: []});
});

test("ACI outcome planning orders traces and observations like the Python loop", () => {
  assert.deepEqual(aciOutcome({
    event_type: "world.observe",
    ok: false,
    error_type: "ValidationError",
    message: "bad",
    mutations: 3,
    revision_before: 1,
    revision_after: 2,
  }), {
    accepted: 0,
    rejected: 1,
    world_mutations: 0,
    actions: [
      {
        kind: "trace",
        type: "aci.rejected",
        actor: "harness",
        data: {event_type: "world.observe", error_type: "ValidationError", message: "bad"},
      },
      {
        kind: "observe",
        type: "aci.feedback",
        data: {accepted: false, event_type: "world.observe", message: "bad"},
      },
    ],
  });

  assert.deepEqual(aciOutcome({
    event_type: "action.intent",
    ok: true,
    error_type: null,
    message: null,
    mutations: 2,
    revision_before: 1,
    revision_after: 3,
  }), {
    accepted: 1,
    rejected: 0,
    world_mutations: 2,
    actions: [
      {
        kind: "observe",
        type: "aci.feedback",
        data: {accepted: true, event_type: "action.intent", world_mutations: 2},
      },
      {
        kind: "trace",
        type: "aci.applied",
        actor: "harness",
        data: {
          event_type: "action.intent",
          mutations: 2,
          revision_before: 1,
          revision_after: 3,
        },
      },
    ],
  });

  assert.deepEqual(aciOutcome({
    event_type: "world.observe",
    ok: true,
    error_type: null,
    message: null,
    mutations: 0,
    revision_before: 1,
    revision_after: 1,
  }), {
    accepted: 1,
    rejected: 0,
    world_mutations: 0,
    actions: [{
      kind: "observe",
      type: "aci.feedback",
      data: {accepted: true, event_type: "world.observe", world_mutations: 0},
    }],
  });

  assert.deepEqual(aciOutcome({
    event_type: "tool.result",
    ok: true,
    error_type: null,
    message: null,
    mutations: 1,
    revision_before: 4,
    revision_after: 5,
  }), {
    accepted: 0,
    rejected: 0,
    world_mutations: 1,
    actions: [{
      kind: "trace",
      type: "aci.applied",
      actor: "harness",
      data: {
        event_type: "tool.result",
        mutations: 1,
        revision_before: 4,
        revision_after: 5,
      },
    }],
  });
});

test("verification planning keys, verified observations and steering decisions", () => {
  const verdict: Fields = {
    status: "verified",
    expected_observation: "expected",
    actual_observation: "actual",
    replan_reasons: ["reason"],
    evidence: [{evidence_id: "e1"}],
  };
  const first = verificationPlan({
    verification: verdict,
    last_action: {tool_call_id: "call-1", status: "succeeded"},
    last_verification_key: null,
  });
  assert.equal(first.changed, true);
  assert.equal(first.steer, true);
  assert.deepEqual(first.key, [
    "verified",
    "expected",
    "actual",
    ["reason"],
    "call-1",
    "succeeded",
  ]);
  assert.deepEqual(first.verified, {
    observation: {
      id: "verified-action:call-1",
      type: "action.verified",
      content: {
        action_id: "call-1",
        expected_observation: "expected",
        actual_observation: "actual",
        evidence: [{evidence_id: "e1"}],
      },
      confidence: 1.0,
      source: "harness.action_verifier",
      provenance: {epistemic_status: "verified"},
    },
  });

  const second = verificationPlan({
    verification: verdict,
    last_action: {tool_call_id: "call-1", status: "succeeded"},
    last_verification_key: first.key,
  });
  assert.equal(second.changed, false);
  assert.equal(second.steer, false);
  assert.equal(second.verified, null);

  const contradicted = verificationPlan({
    verification: {status: "contradicted", replan_reasons: "bad", evidence: "bad"},
    last_action: {},
    last_verification_key: undefined,
  });
  assert.equal(contradicted.changed, true);
  assert.equal(contradicted.steer, true);
  assert.equal(contradicted.verified, null);
  assert.deepEqual(contradicted.key, [
    "contradicted",
    null,
    null,
    [],
    null,
    null,
  ]);

  const pending = verificationPlan({
    verification: {status: "pending"},
    last_action: {tool_call_id: "call-2", status: "running"},
    last_verification_key: null,
  });
  assert.equal(pending.steer, false);
  assert.equal(pending.verified, null);

  const noAction = verificationPlan({
    verification: {status: "verified", evidence: "not-list"},
    last_action: {},
    last_verification_key: null,
  });
  assert.equal(noAction.verified, null);
  assert.equal(noAction.steer, true);

  const emptyAction = verificationPlan({
    verification: {status: "verified"},
    last_action: {tool_call_id: "", status: "failed"},
    last_verification_key: null,
  });
  assert.equal(emptyAction.verified, null);
  assert.equal(emptyAction.steer, true);

  const pendingEvidence = verificationPlan({
    verification: {status: "verified", evidence: undefined},
    last_action: {tool_call_id: "call-3", status: "succeeded"},
    last_verification_key: null,
  });
  assert.deepEqual(
    (pendingEvidence.verified?.observation["content"] as Fields)["evidence"],
    [],
  );

  const differentStatus = verificationPlan({
    verification: {status: "unavailable"},
    last_action: {tool_call_id: "call-1", status: "succeeded"},
    last_verification_key: ["verified", "expected", "actual", ["reason"], "call-1", "succeeded"],
  });
  assert.equal(differentStatus.changed, true);
  assert.equal(differentStatus.steer, false);
});

test("hint planning returns World observation plus trace and Agent payloads", () => {
  const normal = hintPlan({hint_id: "hint_0001", text: "look here", late: false});
  assert.deepEqual(normal, {
    observation: {
      id: "human.hint:hint_0001",
      type: "human.hint",
      content: {text: "look here"},
      confidence: 1.0,
      source: "harness.hint",
      provenance: {epistemic_status: "evidence"},
    },
    trace_data: {source: "operator", hint_id: "hint_0001", text: "look here"},
    observation_data: {
      source: "operator",
      id: "hint_0001",
      text: "look here",
      message: "Operator hint (hint_0001): look here",
    },
  });
  const late = hintPlan({hint_id: "hint_0002", text: "later", late: true});
  assert.equal(late.trace_data["late"], true);
  assert.equal(late.observation_data["message"], "Operator hint (hint_0002): later");
});

test("finalize steering plans cover soft limits, wall time and request options", () => {
  const empty = finalizePlan({
    finalize_steered: true,
    objective_completed: false,
    exceeded_dimension: "max_tokens",
    budget_exceeded_at: false,
    finalize_requests_submission: false,
  });
  assert.equal(empty.trace, null);
  assert.equal(empty.stamp_budget_exceeded, false);

  assert.equal(finalizePlan({
    finalize_steered: false,
    objective_completed: true,
    exceeded_dimension: "max_tokens",
    budget_exceeded_at: false,
    finalize_requests_submission: false,
  }).trace, null);
  assert.equal(finalizePlan({
    finalize_steered: false,
    objective_completed: false,
    exceeded_dimension: null,
    budget_exceeded_at: false,
    finalize_requests_submission: false,
  }).trace, null);

  const budget = finalizePlan({
    finalize_steered: false,
    objective_completed: false,
    exceeded_dimension: "max_tokens",
    budget_exceeded_at: false,
    finalize_requests_submission: true,
  });
  assert.equal(budget.stamp_budget_exceeded, true);
  assert.equal(budget.set_finalize_steered, true);
  assert.equal(budget.steer_bucket, "finalize");
  assert.deepEqual(budget.trace, {
    type: "solver.finalize",
    actor: "harness",
    data: {reason: "soft_budget_limit", budget: "max_tokens"},
  });
  const budgetMessage = String(budget.observation?.data["message"]);
  assert.match(budgetMessage, /^A run budget is exhausted,/);
  assert.match(budgetMessage, /HARNESS_SUBMISSION_INBOX/);
  assert.match(budgetMessage, /HARNESS_SUMMARY_FILE/);
  assert.equal(budget.observation?.data["summary_file"], "agent.summary.md");

  const stamped = finalizePlan({
    finalize_steered: false,
    objective_completed: false,
    exceeded_dimension: "max_cost_usd",
    budget_exceeded_at: true,
    finalize_requests_submission: false,
  });
  assert.equal(stamped.stamp_budget_exceeded, false);
  assert.match(String(stamped.observation?.data["message"]), /write a short report to/);
  assert.doesNotMatch(String(stamped.observation?.data["message"]), /HARNESS_SUBMISSION_INBOX/);

  const wall = finalizePlan({
    finalize_steered: false,
    objective_completed: false,
    exceeded_dimension: "wall_time",
    budget_exceeded_at: false,
    finalize_requests_submission: false,
  });
  assert.equal(wall.stamp_budget_exceeded, false);
  assert.deepEqual(wall.trace?.data, {reason: "soft_time_limit"});
  assert.match(String(wall.observation?.data["message"]), /^Time is up,/);
});

test("submission-due steering plans evaluate fractions and threshold boundaries", () => {
  const base = {
    submission_due_steered: false,
    objective_completed: false,
    submission_due_fraction: 0.5,
    submissions_attempted: 0,
    fractions: {wall_time: 0.5, max_tokens: 0.25},
  };
  const fired = submissionDuePlan(base);
  assert.equal(fired.set_submission_due_steered, true);
  assert.equal(fired.steer_bucket, "submission");
  assert.deepEqual(fired.trace?.data, {
    elapsed_fraction: 0.75,
    threshold: 0.5,
    remaining_budget_fraction: 0.25,
  });
  assert.match(String(fired.observation?.data["message"]), /No candidate flag/);
  assert.equal(fired.observation?.data["elapsed_fraction"], 0.75);

  const equal = submissionDuePlan({...base, fractions: {wall_time: 0.5}});
  assert.equal(equal.steer_bucket, "submission");

  const boundary = submissionDuePlan({
    ...base,
    submissions_attempted: 1,
  });
  assert.equal(boundary.trace, null);
  assert.equal(submissionDuePlan({...base, submission_due_steered: true}).trace, null);
  assert.equal(submissionDuePlan({...base, objective_completed: true}).trace, null);
  assert.equal(submissionDuePlan({...base, submission_due_fraction: null}).trace, null);
  assert.equal(submissionDuePlan({...base, fractions: {}}).trace, null);
  assert.equal(submissionDuePlan({...base, fractions: {wall: "x"}}).trace, null);
  assert.equal(submissionDuePlan({...base, fractions: {wall: 0.75}}).trace, null);
  assert.equal(
    submissionDuePlan({...base, fractions: {wall: 0.25, other: "x"}}).trace?.type,
    "solver.submission_due",
  );
});

test("finalize re-ask plans depend on settled events and missing summaries", () => {
  const base = {
    finalize_steered: true,
    finalize_prompted: false,
    objective_completed: false,
    event_type: "pi.agent_settled",
    summary_exists: false,
    finalize_requests_submission: false,
  };
  const fired = reaskFinalizePlan(base);
  assert.equal(fired.set_finalize_prompted, true);
  assert.equal(fired.steer_bucket, "finalize");
  assert.deepEqual(fired.trace, {
    type: "solver.finalize",
    actor: "harness",
    data: {reason: "summary_missing"},
  });
  assert.equal(fired.observation?.data["summary_file"], "agent.summary.md");
  assert.match(String(fired.observation?.data["message"]), /Your round ended/);
  assert.doesNotMatch(String(fired.observation?.data["message"]), /HARNESS_SUBMISSION_INBOX/);

  const requested = reaskFinalizePlan({...base, finalize_requests_submission: true});
  assert.match(
    String(requested.observation?.data["message"]),
    /HARNESS_SUBMISSION_INBOX/,
  );

  for (const patch of [
    {finalize_steered: false},
    {finalize_prompted: true},
    {objective_completed: true},
    {event_type: "tool.result"},
    {summary_exists: true},
  ]) {
    assert.equal(reaskFinalizePlan({...base, ...patch}).trace, null);
  }
});

test("budget grace hold only rewrites the exhausted stop inside the window", () => {
  assert.deepEqual(holdStopForGrace({
    action: "stop",
    reason: "budget_exhausted",
    budget_exceeded_at: true,
    budget_grace_elapsed: false,
  }), {action: "continue", reason: "budget_grace_window"});
  assert.equal(holdStopForGrace({
    action: "continue",
    reason: "budget_exhausted",
    budget_exceeded_at: true,
    budget_grace_elapsed: false,
  }), null);
  assert.equal(holdStopForGrace({
    action: "stop",
    reason: "provider_refusal",
    budget_exceeded_at: true,
    budget_grace_elapsed: false,
  }), null);
  assert.equal(holdStopForGrace({
    action: "stop",
    reason: "budget_exhausted",
    budget_exceeded_at: false,
    budget_grace_elapsed: false,
  }), null);
  assert.equal(holdStopForGrace({
    action: "stop",
    reason: "budget_exhausted",
    budget_exceeded_at: true,
    budget_grace_elapsed: true,
  }), null);
});

test("carry-forward brief renders minimal and populated state deterministically", () => {
  const minimal = carryForwardBrief({
    reason: "tool_calls",
    revision: 3,
    tool_calls: 5,
    confirmed_facts: [],
    snapshot: {},
    current_subgoal: null,
    intent_description: null,
    notes_dir: null,
  });
  assert.equal(minimal, [
    "# Carry-forward brief",
    "reason: tool_calls",
    "world revision: 3",
    "tool calls so far: 5",
    "",
    "## Established facts",
    "- none recorded",
    "",
    "## Ruled out",
    "- none recorded",
    "",
    "## Open intents",
    "- none recorded",
    "",
    "## Pointers",
    "- notes: notes directory",
    "- durable state: world.context.txt (Harness-rendered fact view)",
    "- write your final report to the summary file before you stop",
    "",
    "Continue from this state: do not re-derive what is listed above, and do " +
      "not re-walk a ruled-out path unless you have new evidence.",
    "",
  ].join("\n"));

  const observations: Fields = {
    "obs-b": {id: "obs-b", content: {summary: "fact-b"}, provenance: {epistemic_status: "verified"}},
    "obs-a": {id: "obs-a", content: {summary: "fact-a"}, provenance: {epistemic_status: "evidence"}},
    "obs-c": {id: "obs-c", content: "no-map", provenance: "claim"},
    "obs-d": {id: "obs-d", content: {}, provenance: {epistemic_status: "evidence"}},
    "obs-e": {id: "obs-e", content: {summary: 42}, provenance: {epistemic_status: "claim"}},
  };
  const hypotheses: Fields = {
    "hyp-1": {
      id: "hyp-1", status: "refuted", statement: "ruled-evidence",
      provenance: {epistemic_status: "evidence"},
    },
    "hyp-2": {
      id: "hyp-2", status: "superseded", statement: "ruled-claim",
      provenance: {epistemic_status: "claim"},
    },
    "hyp-3": {
      id: "hyp-3", status: "superseded", statement: "ruled-verified",
      provenance: {epistemic_status: "verified"},
    },
    "hyp-4": {
      id: "hyp-4", status: "open", statement: "open-hyp",
      provenance: {epistemic_status: "claim"},
    },
    "hyp-5": {
      id: "hyp-5", status: "supported", statement: "supported-hyp",
      provenance: {epistemic_status: "evidence"},
    },
  };
  const failures: Fields = {};
  for (let index = 0; index < 7; index += 1) {
    failures[`fail-${index}`] = {id: `fail-${index}`, message: `failure-${index}`};
  }
  const rich = carryForwardBrief({
    reason: "context_pressure",
    revision: 9,
    tool_calls: 44,
    confirmed_facts: ["fact-a"],
    snapshot: {observations, hypotheses, failures},
    current_subgoal: "subgoal-x",
    intent_description: "probe admin",
    notes_dir: "/tmp/notes",
  });
  assert.match(rich, /- fact-a\n- fact-b\n- obs-d\n/);
  assert.match(rich, /## Ruled out\n- \[refuted\] ruled-evidence\n- \[superseded\] ruled-verified/);
  assert.match(rich, /## Unconfirmed negatives \(re-open if coverage was thin\)\n- \[superseded\] ruled-claim/);
  assert.match(rich, /- \[failure\] failure-2\n- \[failure\] failure-3\n- \[failure\] failure-4\n- \[failure\] failure-5\n- \[failure\] failure-6/);
  assert.match(rich, /## Open intents\n- subgoal: subgoal-x\n- last declared intent: probe admin\n- \[open\] open-hyp\n- \[supported\] supported-hyp/);
  assert.match(rich, /- notes: \/tmp\/notes/);

  const manyFacts = Array.from({length: CONTEXT_BRIEF_FACTS + 2}, (_, index) => `f-${index}`);
  const manyObservations: Fields = {};
  const manyHypotheses: Fields = {};
  for (let index = 0; index < 10; index += 1) {
    manyObservations[`obs-${String(index).padStart(2, "0")}`] = {
      id: `obs-${String(index).padStart(2, "0")}`,
      content: {summary: `obs-${index}`},
      provenance: {epistemic_status: "evidence"},
    };
    manyHypotheses[`hyp-${String(index).padStart(2, "0")}`] = {
      id: `hyp-${String(index).padStart(2, "0")}`,
      status: "refuted",
      statement: `negative-${index}`,
      provenance: {epistemic_status: "claim"},
    };
  }
  const truncated = carryForwardBrief({
    reason: "tool_calls",
    revision: 1,
    tool_calls: 2,
    confirmed_facts: manyFacts,
    snapshot: {observations: manyObservations, hypotheses: manyHypotheses},
    current_subgoal: "sub",
    intent_description: 17,
    notes_dir: "",
  });
  const factsSection = truncated.split("## Established facts\n")[1]?.split("\n\n")[0] ?? "";
  assert.equal(factsSection.split("\n").length, CONTEXT_BRIEF_FACTS);
  assert.match(truncated, /- notes: \n/);
  assert.match(truncated, /negative-7/);
  assert.doesNotMatch(truncated, /negative-8/);

  const long = carryForwardBrief({
    reason: "tool_calls",
    revision: 1,
    tool_calls: 2,
    confirmed_facts: ["x".repeat(9000)],
    snapshot: {},
    current_subgoal: null,
    intent_description: "",
    notes_dir: null,
  });
  assert.match(long, /\n\[brief truncated\]\n$/);
  assert.equal(long.length <= 8000 + "\n[brief truncated]\n".length, true);
});

test("metrics snapshot copies stats and falls back on malformed inputs", () => {
  const stats: Fields = {
    steer_counts: {hint: 1, finalize: 0, submission: 0, verification: 2},
    tool_calls: 4,
    tool_failures: 1,
    tool_time_ms: 200,
    slow_tool_calls: [{tool: "bash", tool_call_id: "c", duration_ms: 200, is_error: false}],
    context_tokens_final: 13000,
  };
  const snapshot = metricsSnapshot({
    stats,
    progress: {refusal_count: 2, consecutive_refusals: 1, last_refusal_reason: "stop"},
  });
  assert.deepEqual(snapshot, {
    steer_counts: {hint: 1, finalize: 0, submission: 0, verification: 2},
    tool_calls: 4,
    tool_failures: 1,
    tool_time_ms: 200,
    slow_tool_calls: [{tool: "bash", tool_call_id: "c", duration_ms: 200, is_error: false}],
    context_tokens_final: 13000,
    refusal_count: 2,
    consecutive_refusals: 1,
    last_refusal_reason: "stop",
  });
  (snapshot["steer_counts"] as Fields)["hint"] = 99;
  assert.equal((stats["steer_counts"] as Fields)["hint"], 1);
  ((snapshot["slow_tool_calls"] as Fields[])[0] as Fields)["tool"] = "changed";
  assert.equal((stats["slow_tool_calls"] as Fields[])[0]?.["tool"], "bash");

  const defaults = metricsSnapshot({
    stats: {steer_counts: "bad", slow_tool_calls: "bad"},
    progress: {},
  });
  assert.deepEqual(defaults, {
    steer_counts: {},
    tool_calls: 0,
    tool_failures: 0,
    tool_time_ms: 0,
    slow_tool_calls: [],
    context_tokens_final: 0,
    refusal_count: 0,
    consecutive_refusals: 0,
    last_refusal_reason: null,
  });
});

test("RPC engine routes every operation and tolerates malformed arguments", () => {
  const engine = new RpcEngine();
  assert.deepEqual(engine.handle("ping", null), {ok: true});
  assert.deepEqual(engine.handle("missing_sections", {text: "confirmed"}), [
    "unconfirmed",
    "ruled out",
    "unfinished",
  ]);
  assert.equal(
    typeof engine.handle("event_fingerprint", {
      event_type: "model.response", data: {provider: "p"},
    }),
    "string",
  );
  assert.deepEqual(engine.handle("correlate_tool_event", {
    event_type: "tool.call",
    data: {tool_call_id: "c"},
    event_id: "e",
    correlations: ["bad", ["k", 1], [1, "v"], ["old", "call"]],
    active_actions: [{tool: "bash", tool_call_id: "c"}, "bad"],
  }), {
    correlated: true,
    tool_call_id: "c",
    correlations: [["old", "call"], ["e", "c"]],
  });
  assert.deepEqual(engine.handle("tool_event_plan", {
    event_type: "tool.result",
    data: {tool: "bash", tool_call_id: "c", duration_ms: 10, exit_code: 0},
    event_id: "e",
    last_action: {status: "succeeded"},
    stats: {
      tool_calls: 1, tool_failures: 0, tool_time_ms: 5, slow_tool_calls: [],
    },
  }), {
    trace: {
      data: {
        tool: "bash",
        tool_call_id: "c",
        skill_id: null,
        source_event_id: "e",
        is_error: false,
        execution_status: "succeeded",
      },
      action_id: "c",
    },
    metrics: {
      tool_calls: 2,
      tool_failures: 0,
      tool_time_ms: 15,
      slow_tool_calls: [
        {tool: "bash", tool_call_id: "c", duration_ms: 10, is_error: false},
      ],
      slow_event: null,
    },
  });
  assert.deepEqual(engine.handle("model_response_plan", {data: {refusal: true}}), {
    response: {
      provider: null,
      model: null,
      stop_reason: null,
      refusal: true,
      refusal_reason: null,
    },
    refusal: {provider: null, model: null, reason: null},
  });
  assert.equal(engine.handle("context_prompt_tokens", {data: {input_tokens: 3}}), 3);
  assert.equal((engine.handle("aci_outcome", {
    event_type: "world.observe",
    ok: false,
    error_type: "ValueError",
    message: "no",
    mutations: 1,
    revision_before: 0,
    revision_after: 0,
  }) as Fields)["rejected"], 1);
  assert.deepEqual(engine.handle("verification_plan", {
    verification: {status: "pending"},
    last_action: {},
    last_verification_key: null,
  }), {
    changed: true,
    key: ["pending", null, null, [], null, null],
    verified: null,
    steer: false,
  });
  assert.equal(
    ((engine.handle("hint_plan", {hint_id: "h1", text: "t", late: true}) as Fields)[
      "trace_data"
    ] as Fields)["late"],
    true,
  );
  assert.equal((engine.handle("finalize_plan", {
    finalize_steered: false,
    objective_completed: false,
    exceeded_dimension: "max_tokens",
    budget_exceeded_at: false,
    finalize_requests_submission: false,
  }) as Fields)["steer_bucket"], "finalize");
  assert.equal((engine.handle("submission_due_plan", {
    submission_due_steered: false,
    objective_completed: false,
    submission_due_fraction: 0.5,
    submissions_attempted: 0,
    fractions: {wall_time: 0.25},
  }) as Fields)["steer_bucket"], "submission");
  assert.equal((engine.handle("reask_finalize_plan", {
    finalize_steered: true,
    finalize_prompted: false,
    objective_completed: false,
    event_type: "pi.agent_settled",
    summary_exists: false,
    finalize_requests_submission: false,
  }) as Fields)["steer_bucket"], "finalize");
  assert.deepEqual(engine.handle("hold_stop_plan", {
    action: "stop",
    reason: "budget_exhausted",
    budget_exceeded_at: true,
    budget_grace_elapsed: false,
  }), {action: "continue", reason: "budget_grace_window"});
  assert.equal(typeof engine.handle("carry_forward_brief", {
    reason: "r",
    revision: 1,
    tool_calls: 2,
    confirmed_facts: ["a"],
    snapshot: {observations: {}},
    current_subgoal: null,
    intent_description: null,
    notes_dir: null,
  }), "string");
  assert.deepEqual(engine.handle("decision_trace_data", {
    action: "continue",
    reason: "no_control_action_required",
    event_type: "x",
    event_id: "e",
    world_revision: 1,
    no_progress_count: 2,
    remaining_budget_fraction: 1,
  }), {
    action: "continue",
    reason: "no_control_action_required",
    event_type: "x",
    event_id: "e",
    world_revision: 1,
    no_progress_count: 2,
    remaining_budget_fraction: 1,
  });
  assert.deepEqual(engine.handle("live_ingest_trace_data", {
    accepted: 1, rejected: 0, errors: [], revision_before: 0, revision_after: 1,
  }), {
    accepted: 1,
    rejected: 0,
    errors: [],
    revision_before: 0,
    revision_after: 1,
    live: true,
  });
  assert.deepEqual(engine.handle("finish_ingest_trace_data", {
    accepted: 0, rejected: 0, errors: [],
  }), {accepted: 0, rejected: 0, errors: []});

  // Malformed args exercise helper fallbacks and null paths.
  assert.equal(typeof engine.handle("event_fingerprint", null), "string");
  for (const op of [
    "missing_sections", "event_fingerprint", "correlate_tool_event", "tool_event_plan",
    "model_response_plan", "context_prompt_tokens", "aci_outcome", "verification_plan",
    "hint_plan", "finalize_plan", "submission_due_plan", "reask_finalize_plan",
    "hold_stop_plan", "carry_forward_brief", "decision_trace_data",
    "live_ingest_trace_data", "finish_ingest_trace_data", "metrics_snapshot",
  ]) {
    assert.notEqual(engine.handle(op, null), undefined, op);
  }
  const malformed = engine.handle("submission_due_plan", {
    submission_due_fraction: Number.NaN,
    fractions: "bad",
  }) as Fields;
  assert.equal(malformed["trace"], null);
  assert.equal(engine.handle("hold_stop_plan", {
    action: "stop",
    reason: "budget_exhausted",
    budget_exceeded_at: true,
    budget_grace_elapsed: false,
  }) !== null, true);
  assert.throws(() => engine.handle("unknown_operation", {}), /unknown operation/);
});

test("RPC error encoding covers engine, native and plain failures", () => {
  const engine = new RpcEngine();
  assert.throws(
    () => engine.handle("bogus", {}),
    (error: unknown) =>
      error instanceof Error && error.name === "ValueError" &&
      error.message === "unknown operation: bogus",
  );
  assert.deepEqual(encodeError(new Error("")), {name: "Error", message: ""});
  assert.deepEqual(encodeError(new Error("boom")), {name: "Error", message: "boom"});
  assert.deepEqual(encodeError("plain"), {name: "Error", message: "plain"});
});


test("dedupe store tracks new, duplicate and conflicting event identities under its cap", () => {
  const id = dedupeCreate({entries: [["old", "fp-old"], ["keep", "fp-keep"]]});
  assert.deepEqual(dedupeSnapshot({dedupe_id: id}), [["old", "fp-old"], ["keep", "fp-keep"]]);
  assert.equal(dedupeRecord({dedupe_id: id, event_id: "new", fingerprint: "fp-new"}), "new");
  assert.equal(dedupeRecord({dedupe_id: id, event_id: "new", fingerprint: "fp-new"}), "duplicate");
  assert.equal(dedupeRecord({dedupe_id: id, event_id: "new", fingerprint: "other"}), "conflict");
  assert.deepEqual(dedupeSnapshot({dedupe_id: id}), [
    ["old", "fp-old"],
    ["keep", "fp-keep"],
    ["new", "fp-new"],
  ]);
  assert.equal(dedupeRestore({dedupe_id: id, entries: [["restored", "fp-r"]]}), null);
  assert.equal(dedupeSnapshot({dedupe_id: id}).length, 4);
  const capped = dedupeCreate({entries: []});
  const entries: [string, string][] = [];
  for (let index = 0; index < 50_005; index += 1) {
    entries.push([`evt-${String(index).padStart(6, "0")}`, `fp-${index}`]);
  }
  dedupeRestore({dedupe_id: capped, entries});
  const snapshot = dedupeSnapshot({dedupe_id: capped});
  assert.equal(snapshot.length, 50_000);
  assert.equal(snapshot[0]?.[0], "evt-000005");
  assert.throws(
    () => dedupeSnapshot({dedupe_id: "missing"}),
    (error: unknown) => error instanceof Error && error.name === "ValueError" &&
      /unknown solver dedupe state/.test(error.message),
  );
});

test("event observation planning orders trace emissions and stat patches", () => {
  const call = eventObservationPlan({
    actor: "agent:test",
    event_type: "tool.call",
    data: {tool: "bash", tool_call_id: "call-1"},
    event_id: "evt-1",
    last_action: {skill_id: "recon"},
    stats: {tool_calls: 0, tool_failures: 0, tool_time_ms: 0, slow_tool_calls: []},
  });
  assert.deepEqual(call.stats, {});
  assert.deepEqual(call.actions, [{
    kind: "trace",
    type: "tool.call",
    actor: "agent:test",
    data: {
      tool: "bash",
      tool_call_id: "call-1",
      skill_id: "recon",
      source_event_id: "evt-1",
    },
    options: {parent_event_id: "evt-1", action_id: "call-1"},
  }]);

  const result = eventObservationPlan({
    actor: "agent:test",
    event_type: "tool.result",
    data: {
      tool: "bash",
      tool_call_id: "call-1",
      duration_ms: 200_000,
      is_error: true,
      exit_code: 1,
    },
    event_id: "evt-2",
    last_action: {status: "failed"},
    stats: {tool_calls: 1, tool_failures: 0, tool_time_ms: 10, slow_tool_calls: []},
  });
  assert.equal(result.actions.length, 2);
  assert.equal((result.actions[1] as Fields)["type"], "tool.slow");
  assert.equal(result.stats["tool_calls"], 2);
  assert.equal(result.stats["tool_failures"], 1);
  assert.equal(result.stats["tool_time_ms"], 200_010);
  assert.equal((result.stats["slow_tool_calls"] as Fields[]).length, 1);

  const invalidTool = eventObservationPlan({
    actor: "agent:test",
    event_type: "tool.result",
    data: {tool_call_id: "x".repeat(257)},
    event_id: null,
    last_action: {},
    stats: {tool_calls: 0, tool_failures: 0, tool_time_ms: 0, slow_tool_calls: []},
  });
  assert.deepEqual(invalidTool, {actions: [], stats: {}});

  const compacted = eventObservationPlan({
    actor: "agent:test",
    event_type: "context.compacted",
    data: {tokens_before: 100},
    event_id: "c1",
    last_action: {},
    stats: {tool_calls: 0, tool_failures: 0, tool_time_ms: 0, slow_tool_calls: []},
  });
  assert.deepEqual(compacted.actions[0], {
    kind: "trace",
    type: "context.compacted",
    actor: "agent:test",
    data: {tokens_before: 100},
  });

  const refusal = eventObservationPlan({
    actor: "agent:test",
    event_type: "model.response",
    data: {refusal: true, refusal_reason: "content_filter"},
    event_id: null,
    last_action: {},
    stats: {tool_calls: 0, tool_failures: 0, tool_time_ms: 0, slow_tool_calls: []},
  });
  assert.deepEqual(refusal.actions.map((item) => (item as Fields)["type"]), [
    "model.response",
    "model.refusal",
  ]);
  const normal = eventObservationPlan({
    actor: "agent:test",
    event_type: "model.response",
    data: {refusal: false},
    event_id: null,
    last_action: {},
    stats: {tool_calls: 0, tool_failures: 0, tool_time_ms: 0, slow_tool_calls: []},
  });
  assert.equal(normal.actions.length, 1);

  const usage = eventObservationPlan({
    actor: "agent:test",
    event_type: "model.usage",
    data: {input_tokens: 3, cache_read_tokens: 4},
    event_id: null,
    last_action: {},
    stats: {tool_calls: 0, tool_failures: 0, tool_time_ms: 0, slow_tool_calls: []},
  });
  assert.deepEqual(usage, {actions: [], stats: {context_tokens_final: 7}});
  const zeroUsage = eventObservationPlan({
    actor: "agent:test",
    event_type: "model.usage",
    data: {input_tokens: 0},
    event_id: null,
    last_action: {},
    stats: {tool_calls: 0, tool_failures: 0, tool_time_ms: 0, slow_tool_calls: []},
  });
  assert.deepEqual(zeroUsage.stats, {});
  assert.deepEqual(eventObservationPlan({
    actor: "agent:test",
    event_type: "other",
    data: {},
    event_id: null,
    last_action: {},
    stats: {tool_calls: 0, tool_failures: 0, tool_time_ms: 0, slow_tool_calls: []},
  }), {actions: [], stats: {}});
});

test("batched steer plans preserve the sequential finalize/re-ask interactions", () => {
  const base = {
    submission_due_steered: false,
    finalize_steered: false,
    finalize_prompted: false,
    objective_completed: false,
    exceeded_dimension: "max_tokens" as string | null,
    budget_exceeded_at: false,
    submission_due_fraction: 0.5,
    submissions_attempted: 0,
    fractions: {wall_time: 0.25},
    event_type: "pi.agent_settled",
    summary_exists: false,
    finalize_requests_submission: false,
  };
  const fired = sessionSteerPlans(base);
  assert.equal(fired.length, 3);
  assert.equal(fired[0]?.["steer_bucket"], "submission");
  assert.deepEqual(fired[0]?.["flag_attrs"], ["_submission_due_steered"]);
  assert.equal(fired[1]?.["steer_bucket"], "finalize");
  assert.deepEqual(fired[1]?.["flag_attrs"], ["_finalize_steered"]);
  // The re-ask sees the finalize flag set earlier in the same batch.
  assert.deepEqual(fired[2]?.["flag_attrs"], ["_finalize_prompted"]);
  assert.equal(fired[2]?.["steer_bucket"], "finalize");

  const quiet = sessionSteerPlans({
    ...base,
    submission_due_steered: true,
    finalize_steered: true,
    finalize_prompted: true,
    objective_completed: true,
    exceeded_dimension: null,
    submission_due_fraction: null,
  });
  assert.deepEqual(quiet.map((plan) => plan["flag_attrs"]), [[], [], []]);
  assert.deepEqual(quiet.map((plan) => plan["trace"]), [null, null, null]);
});

test("verification apply plans emit world observations, traces and steer actions", () => {
  const verification: Fields = {
    status: "verified",
    expected_observation: "expected",
    actual_observation: "actual",
    replan_reasons: ["r"],
    evidence: [{evidence_id: "e1"}],
  };
  const first = verificationApplyPlan({
    verification,
    last_action: {tool_call_id: "call-1", status: "succeeded"},
    last_verification_key: null,
    world_revision: 4,
    event_id: "evt",
  });
  assert.equal(first.changed, true);
  assert.equal(first.steer_bucket, "verification");
  assert.equal(first.actions.length, 3);
  assert.equal(first.actions[0]?.["kind"], "world_upsert");
  assert.deepEqual(first.actions[1], {
    kind: "trace",
    type: "action.verified",
    actor: "harness",
    data: verification,
  });
  assert.equal(first.actions[2]?.["kind"], "observe");

  const unchanged = verificationApplyPlan({
    verification,
    last_action: {tool_call_id: "call-1", status: "succeeded"},
    last_verification_key: first.key,
    world_revision: 4,
    event_id: "evt",
  });
  assert.deepEqual(unchanged, {
    changed: false,
    key: first.key,
    actions: [],
    steer_bucket: null,
  });

  const contradicted = verificationApplyPlan({
    verification: {status: "contradicted"},
    last_action: {tool_call_id: "call-2", status: "failed"},
    last_verification_key: null,
    world_revision: 4,
    event_id: null,
  });
  assert.equal(contradicted.changed, true);
  assert.equal(contradicted.actions.length, 2);
  assert.equal(contradicted.actions[0]?.["kind"], "trace");
  assert.equal(contradicted.steer_bucket, "verification");

  const verifiedWithoutId = verificationApplyPlan({
    verification: {status: "verified"},
    last_action: {},
    last_verification_key: null,
    world_revision: 4,
    event_id: null,
  });
  assert.equal(verifiedWithoutId.actions.length, 2);
  assert.equal(verifiedWithoutId.actions[0]?.["kind"], "trace");

  const pending = verificationApplyPlan({
    verification: {status: "pending"},
    last_action: {},
    last_verification_key: null,
    world_revision: 4,
    event_id: null,
  });
  assert.equal(pending.steer_bucket, null);
  assert.equal(pending.actions.length, 1);
});

test("decision and duplicate plans fold grace holds, observations and decision traces", () => {
  const held = decisionPlan({
    action: "stop",
    reason: "budget_exhausted",
    budget_exceeded_at: true,
    budget_grace_elapsed: false,
    event_type: "tool.result",
    event_id: "evt",
    world_revision: 3,
    no_progress_count: 2,
    remaining_budget_fraction: 0,
  });
  assert.deepEqual([held.action, held.reason], ["continue", "budget_grace_window"]);
  assert.equal(held.actions.length, 1);
  assert.equal((held.actions[0] as Fields)["type"], "solver.decision");

  const stopped = decisionPlan({
    action: "stop",
    reason: "provider_refusal",
    budget_exceeded_at: false,
    budget_grace_elapsed: true,
    event_type: "model.response",
    event_id: null,
    world_revision: 5,
    no_progress_count: 4,
    remaining_budget_fraction: 0.5,
  });
  assert.deepEqual([stopped.action, stopped.reason], ["stop", "provider_refusal"]);
  assert.deepEqual(stopped.actions[0], {
    kind: "observe",
    type: "solver.stop",
    data: {reason: "provider_refusal"},
  });
  assert.equal(stopped.actions[1]?.["kind"], "trace");
  assert.deepEqual((stopped.actions[1]?.["data"] as Fields)["action"], "stop");

  const duplicate = duplicateEventPlan({
    duplicate: true,
    reason: "duplicate_event",
    event_type: "tool.call",
    event_id: "evt",
    world_revision: 1,
    no_progress_count: 0,
    remaining_budget_fraction: 1,
  });
  assert.equal(duplicate.stats_field, "duplicate_events");
  assert.equal(duplicate.actions.length, 1);
  assert.equal((duplicate.actions[0] as Fields)["type"], "solver.decision");

  const conflict = duplicateEventPlan({
    duplicate: false,
    reason: "conflicting_event_id",
    event_type: "tool.call",
    event_id: "evt",
    world_revision: 1,
    no_progress_count: 0,
    remaining_budget_fraction: 1,
  });
  assert.equal(conflict.stats_field, "conflicting_event_ids");
  assert.deepEqual(conflict.actions.map((item) => (item as Fields)["kind"]), [
    "trace",
    "observe",
    "trace",
  ]);
  assert.equal((conflict.actions[0] as Fields)["type"], "event.id_conflict");
  assert.equal((conflict.actions[2] as Fields)["type"], "solver.decision");
});

test("RPC dispatch covers new planning and dedupe operations with defensive defaults", () => {
  const engine = new RpcEngine();
  const observation = engine.handle("event_observation_plan", {
    actor: "agent:test",
    event_type: "model.usage",
    data: {input_tokens: 2},
    event_id: null,
    last_action: null,
    stats: null,
  }) as Fields;
  assert.deepEqual(observation["stats"], {context_tokens_final: 2});
  assert.deepEqual(
    (engine.handle("event_observation_plan", null) as Fields)["actions"],
    [],
  );
  const steers = engine.handle("session_steer_plans", {
    finalize_steered: true,
    event_type: "pi.agent_settled",
    summary_exists: false,
  }) as Fields[];
  assert.equal(steers.length, 3);
  assert.equal(engine.handle("session_steer_plans", null) instanceof Array, true);
  const verify = engine.handle("verification_apply_plan", {
    verification: {status: "pending"},
    last_action: {},
    last_verification_key: null,
    world_revision: 0,
    event_id: null,
  }) as Fields;
  assert.equal(verify["changed"], true);
  assert.equal((engine.handle("verification_apply_plan", null) as Fields)["changed"], true);
  const decision = engine.handle("decision_plan", {
    action: "continue",
    reason: "ok",
    event_type: "x",
    event_id: "e",
    world_revision: 1,
    no_progress_count: 0,
    remaining_budget_fraction: 1,
  }) as Fields;
  assert.equal(decision["action"], "continue");
  assert.equal((engine.handle("decision_plan", null) as Fields)["action"], "");
  const duplicate = engine.handle("duplicate_event_plan", {
    duplicate: true,
    reason: "duplicate_event",
    event_type: "x",
    event_id: "e",
    world_revision: 1,
    no_progress_count: 0,
    remaining_budget_fraction: 1,
  }) as Fields;
  assert.equal(duplicate["stats_field"], "duplicate_events");
  assert.equal((engine.handle("duplicate_event_plan", null) as Fields)["stats_field"],
    "conflicting_event_ids");

  const dedupeId = engine.handle("dedupe.create", {
    entries: [["a", "1"], ["bad"], ["b", 2]],
  }) as string;
  assert.deepEqual(engine.handle("dedupe.snapshot", {dedupe_id: dedupeId}), [["a", "1"]]);
  assert.equal(engine.handle("dedupe.record", {
    dedupe_id: dedupeId, event_id: "a", fingerprint: "1",
  }), "duplicate");
  assert.equal(engine.handle("dedupe.record", {
    dedupe_id: dedupeId, event_id: "a", fingerprint: "other",
  }), "conflict");
  assert.equal(engine.handle("dedupe.record", {
    dedupe_id: dedupeId, event_id: "b", fingerprint: "2",
  }), "new");
  engine.handle("dedupe.restore", {dedupe_id: dedupeId, entries: [["c", "3"], "bad"]});
  assert.deepEqual(engine.handle("dedupe.snapshot", {dedupe_id: dedupeId}), [
    ["a", "1"], ["b", "2"], ["c", "3"],
  ]);
  assert.equal(typeof engine.handle("dedupe.create", null), "string");
  assert.throws(() => engine.handle("dedupe.snapshot", {dedupe_id: "missing"}), /unknown solver dedupe/);
  const eventDedupe = engine.handle("dedupe.create", {entries: []}) as string;
  const common = {
    dedupe_id: eventDedupe,
    event_type: "tool.call",
    data: {tool_call_id: "c"},
    event_id: "e1",
    world_revision: 1,
    no_progress_count: 0,
    remaining_budget_fraction: 1,
  };
  assert.equal(engine.handle("dedupe.event_plan", common), null);
  const duplicateEvent = engine.handle("dedupe.event_plan", common) as Fields;
  assert.equal(duplicateEvent["stats_field"], "duplicate_events");
  assert.equal(duplicateEvent["reason"], "duplicate_event");
  const conflictEvent = engine.handle("dedupe.event_plan", {
    ...common, data: {tool_call_id: "other"},
  }) as Fields;
  assert.equal(conflictEvent["stats_field"], "conflicting_event_ids");
  assert.equal(conflictEvent["reason"], "conflicting_event_id");
  assert.equal(dedupeEventPlan({
    dedupe_id: dedupeCreate({entries: []}),
    event_type: "tool.call",
    data: {tool_call_id: "c"},
    event_id: "e2",
    world_revision: 1,
    no_progress_count: 0,
    remaining_budget_fraction: 1,
  }), null);
  assert.throws(() => engine.handle("dedupe.event_plan", null), /unknown solver dedupe/);
});

test("event ingress combines legacy tool correlation with dedupe planning", () => {
  const dedupeId = dedupeCreate({entries: []});
  const plain = ingressPlan({
    event_type: "model.usage",
    data: {total_tokens: 1},
    event_id: null,
    correlations: [],
    active_actions: [],
    dedupe_id: dedupeId,
    world_revision: 1,
    no_progress_count: 0,
    remaining_budget_fraction: 1,
  });
  assert.deepEqual(plain, {data: {total_tokens: 1}, correlations: null, duplicate: null});

  const uncorrelated = ingressPlan({
    event_type: "tool.result",
    data: {tool: "bash"},
    event_id: null,
    correlations: [],
    active_actions: [{tool: "bash", tool_call_id: "a"}, {tool: "bash", tool_call_id: "b"}],
    dedupe_id: dedupeId,
    world_revision: 1,
    no_progress_count: 0,
    remaining_budget_fraction: 1,
  });
  assert.deepEqual(uncorrelated, {data: {tool: "bash"}, correlations: null, duplicate: null});

  const call = ingressPlan({
    event_type: "tool.call",
    data: {tool: "bash"},
    event_id: "evt-1",
    correlations: [],
    active_actions: [],
    dedupe_id: dedupeId,
    world_revision: 1,
    no_progress_count: 0,
    remaining_budget_fraction: 1,
  });
  assert.equal(call.duplicate, null);
  assert.match(call.data["tool_call_id"] as string, /^legacy_/);
  assert.deepEqual(call.correlations, [["evt-1", call.data["tool_call_id"]]]);

  const duplicate = ingressPlan({
    event_type: "tool.call",
    data: {tool: "bash"},
    event_id: "evt-1",
    correlations: [],
    active_actions: [],
    dedupe_id: dedupeId,
    world_revision: 1,
    no_progress_count: 0,
    remaining_budget_fraction: 1,
  });
  assert.deepEqual(duplicate.correlations, [["evt-1", duplicate.data["tool_call_id"]]]);
  assert.equal(duplicate.duplicate?.["stats_field"], "duplicate_events");

  const blankId = ingressPlan({
    event_type: "tool.call",
    data: {},
    event_id: "",
    correlations: [],
    active_actions: [],
    dedupe_id: dedupeId,
    world_revision: 1,
    no_progress_count: 0,
    remaining_budget_fraction: 1,
  });
  assert.equal(blankId.duplicate, null);
  assert.match(blankId.data["tool_call_id"] as string, /^legacy_/);

  const engine = new RpcEngine();
  const viaRpc = engine.handle("event_ingress_plan", {
    event_type: "tool.call",
    data: {tool: "bash"},
    event_id: "evt-2",
    correlations: [["evt-0", "call-0"]],
    active_actions: [],
    dedupe_id: dedupeId,
    world_revision: 3,
    no_progress_count: 1,
    remaining_budget_fraction: 0.5,
  }) as Fields;
  assert.equal(viaRpc["duplicate"], null);
  assert.deepEqual(engine.handle("event_ingress_plan", null), {
    data: {},
    correlations: null,
    duplicate: null,
  });
});
