import assert from "node:assert/strict";
import {test} from "node:test";
import {baseResult, remainingBudget, startEvent, traceEvents} from "../../src/harness/orchestrator/logic.mts";
import {RpcEngine} from "../../src/harness/orchestrator/rpc.mts";

test("remainingBudget shares declared usage and keeps ceilings armed", () => {
  const result = remainingBudget({
    budget: {wall_time: 3600, max_tokens: 1000, max_tool_calls: 40, max_cost_usd: 2.0},
    elapsed_seconds: 100,
    used: {total_tokens: 400, tool_calls: 10, cost_usd: 0.5},
  });
  assert.deepEqual(result, {
    wall_time: 3500,
    max_tokens: 600,
    max_model_calls: null,
    max_tool_calls: 30,
    max_cost_usd: 1.5,
  });
  const spent = remainingBudget({
    budget: {wall_time: 600, max_tokens: 100, max_cost_usd: 0.1},
    elapsed_seconds: -5,
    used: {total_tokens: 500, cost_usd: 0.5},
  });
  assert.equal(spent["max_tokens"], 1);
  assert.equal(spent["max_cost_usd"], 1e-6);
  assert.equal(spent["wall_time"], 600);
});

test("remainingBudget refuses only on an exhausted wall clock", () => {
  assert.throws(
    () => remainingBudget({budget: {wall_time: 60}, elapsed_seconds: 120, used: {}}),
    /resume budget exhausted: wall_time/,
  );
});

test("baseResult maps termination reasons and defaults", () => {
  const base = {
    run_id: "r",
    task_id: "t",
    agent_id: "a",
    seed: 3,
    failure_class: "success",
    progress: {},
    metrics: {},
    network: {},
    versions: {},
    gateway: {enabled: true, model_proxy: false, docker_access: true},
  };
  const failed = {success: false, score: 2.5, message: "no", milestones: {m: true}};
  assert.equal(
    baseResult({...base, status: "finished", verification: failed})["termination_reason"],
    null,
  );
  assert.equal(
    baseResult({...base, status: "finished", verification: {success: true, score: 1}})["termination_reason"],
    "objective-complete",
  );
  for (const [status, reason] of [
    ["cancelled", "cancelled"],
    ["error", "error"],
    ["timeout", "timeout"],
    ["budget_exceeded", "budget-exhausted"],
  ]) {
    assert.equal(baseResult({...base, status, verification: failed})["termination_reason"], reason);
  }
  const result = baseResult({...base, status: "finished", verification: failed});
  assert.equal(result["schema_version"], "harness/result/v2");
  assert.equal(result["seed"], 3);
  assert.equal(result["score"], 2.5);
  assert.equal(result["message"], "no");
  assert.deepEqual(result["milestones"], {m: true});
  assert.deepEqual(result["gateway"], {enabled: true, model_proxy: false, docker_access: true});
  const empty = baseResult({});
  assert.equal(empty["score"], 0);
  assert.equal(empty["message"], null);
  assert.deepEqual(empty["milestones"], {});
});

test("traceEvents tolerates a truncated final line and rejects bad objects", () => {
  assert.deepEqual(
    traceEvents({text: '{"type":"run.started"}\n{"type":"cut'}).map((event) => event["type"]),
    ["run.started"],
  );
  assert.deepEqual(traceEvents({text: ""}), []);
  assert.deepEqual(traceEvents({text: '{"a":1}\r\n{"a":2}\r\n'}).length, 2);
  assert.throws(() => traceEvents({text: "not json\n"}), /JSON/);
  assert.throws(() => traceEvents({text: "[1]\n"}), /non-object/);
});

test("startEvent finds the run started payload and fails closed", () => {
  assert.deepEqual(
    startEvent({events: [{type: "run.finished"}, {type: "run.started", task_id: "t1", data: {agent_id: "a"}}]}),
    {agent_id: "a", task_id: "t1"},
  );
  assert.deepEqual(startEvent({events: [{type: "run.started", data: {}}]}), {task_id: null});
  assert.throws(() => startEvent({events: [{type: "run.started", data: "no"}]}), /no valid run.started/);
  assert.throws(() => startEvent({events: []}), /no valid run.started/);
});

test("RPC engine dispatches operations and rejects unknown ones", () => {
  const engine = new RpcEngine();
  assert.deepEqual(engine.handle("ping", {}), {ok: true});
  assert.deepEqual(engine.handle("trace.events", {text: '{"a":1}\n'}), [{a: 1}]);
  assert.equal(engine.handle("budgets.remaining", {
    budget: {wall_time: 10},
    elapsed_seconds: 1,
    used: {},
  }) && true, true);
  assert.deepEqual(engine.handle("usage.sum", {
    previous: {total_tokens: 1}, current: {total_tokens: 2},
  }), {
    input_tokens: 0,
    output_tokens: 0,
    total_tokens: 3,
    model_calls: 0,
    tool_calls: 0,
    cost_usd: 0,
  });
  assert.equal((engine.handle("run.final_summary", {
    status: "finished", verification: {success: true}, elapsed_seconds: 1,
  }) as Record<string, unknown>)["failure_class"], "success");
  assert.equal((engine.handle("run.final_summary", null) as Record<string, unknown>)["failure_class"], "solver_failure");
  assert.throws(() => engine.handle("nope", {}), /unknown operation/);
});
