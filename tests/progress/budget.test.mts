import assert from "node:assert/strict";
import {test} from "node:test";
import {
  KeyError,
  USAGE_DIMENSIONS,
  ceilingObserve,
  chargeUsageEvent,
  enforcedBudgetLimits,
  exceededUsageDimension,
  newToken,
  usageBudgetExceeded,
  usageValue,
} from "../../src/harness/budget/logic.mts";
import {RpcEngine, encodeError} from "../../src/harness/budget/rpc.mts";

const blankMetrics = {
  input_tokens: 0,
  output_tokens: 0,
  total_tokens: 0,
  model_calls: 0,
  tool_calls: 0,
  cost_usd: 0.0,
};

test("budget limits and scans follow the shared dimension table", () => {
  assert.deepEqual([...USAGE_DIMENSIONS], [
    "max_tokens",
    "max_model_calls",
    "max_tool_calls",
    "max_cost_usd",
  ]);
  assert.deepEqual(
    enforcedBudgetLimits({
      wall_time: 60,
      max_tokens: 100,
      max_model_calls: null,
      max_cost_usd: 0.5,
    }),
    {wall_time: 60, max_tokens: 100, max_cost_usd: 0.5},
  );
  assert.deepEqual(enforcedBudgetLimits({}), {wall_time: 0});

  assert.equal(usageValue({total_tokens: 12}, "max_tokens"), 12);
  assert.equal(usageValue({model_calls: true}, "max_model_calls"), 1);
  assert.equal(usageValue({}, "max_tool_calls"), 0);
  assert.throws(() => usageValue({}, "bogus"), (error: unknown) => {
    assert.ok(error instanceof KeyError);
    assert.equal(error.message, "bogus");
    return true;
  });

  assert.equal(usageBudgetExceeded({total_tokens: 120}, {max_tokens: 100}), "max_tokens");
  assert.equal(usageBudgetExceeded({total_tokens: 99}, {max_tokens: 100}), null);
  assert.equal(usageBudgetExceeded({}, {max_tokens: null}), null);
  assert.equal(usageBudgetExceeded({model_calls: 5}, {max_model_calls: 5}), "max_model_calls");
  assert.equal(usageBudgetExceeded({cost_usd: 0.5}, {max_cost_usd: 0.5}), "max_cost_usd");
  assert.equal(usageBudgetExceeded({}, {wall_time: 1}), null);

  assert.equal(
    exceededUsageDimension({tokens: 120}, {max_tokens: 100, max_model_calls: 1}),
    "max_tokens",
  );
  assert.equal(exceededUsageDimension({tokens: 99}, {max_tokens: 100}), null);
  assert.equal(exceededUsageDimension({}, {max_tokens: 100}), null);
  assert.equal(exceededUsageDimension({model_calls: 1}, {max_model_calls: 1}), "max_model_calls");
  assert.equal(exceededUsageDimension({}, {max_model_calls: 0}), "max_model_calls");
  assert.equal(exceededUsageDimension({}, {bogus: 1}), null);
  assert.equal(exceededUsageDimension({tokens: 5}, {max_tokens: null}), null);
});

test("usage charging fails closed and accounts every dimension", () => {
  assert.equal(chargeUsageEvent(blankMetrics, "model.usage_missing", {}).accepted, false);
  assert.equal(chargeUsageEvent(blankMetrics, "model.usage", {}).accepted, true);

  const valid = chargeUsageEvent(blankMetrics, "model.usage", {
    input_tokens: 8,
    output_tokens: 4,
    total_tokens: 12,
    model_calls: 1,
    cost_usd: 0.2,
  });
  assert.equal(valid.accepted, true);
  assert.deepEqual(valid.metrics, {
    input_tokens: 8,
    output_tokens: 4,
    total_tokens: 12,
    model_calls: 1,
    tool_calls: 0,
    cost_usd: 0.2,
  });

  const defaultTotal = chargeUsageEvent(blankMetrics, "model.usage", {
    input_tokens: 3,
    output_tokens: 2,
  });
  assert.equal(defaultTotal.accepted, true);
  assert.equal(defaultTotal.metrics?.total_tokens, 5);
  assert.equal(defaultTotal.metrics?.model_calls, 0);

  const booleanCost = chargeUsageEvent(blankMetrics, "model.usage", {
    input_tokens: 1,
    output_tokens: 1,
    cost_usd: true,
  });
  assert.equal(booleanCost.accepted, false);

  const invalidCases = [
    {"input_tokens": -1, "output_tokens": 1, "total_tokens": 0, "model_calls": 1},
    {"input_tokens": 6, "output_tokens": 5, "total_tokens": 1, "model_calls": 1},
    {"input_tokens": "8", "output_tokens": 4, "total_tokens": 12, "model_calls": 1},
    {"input_tokens": true, "output_tokens": 1, "total_tokens": 2, "model_calls": 1},
    {"input_tokens": 1, "output_tokens": 1, "total_tokens": 2, "model_calls": 1, "cost_usd": -0.5},
    {"input_tokens": 1, "output_tokens": 1, "total_tokens": 2, "model_calls": 1, "cost_usd": "x"},
    {"input_tokens": 1, "output_tokens": 1, "total_tokens": 2, "model_calls": 1, "cost_usd": true},
  ];
  for (const data of invalidCases) {
    assert.equal(chargeUsageEvent(blankMetrics, "model.usage", data).accepted, false);
  }
  assert.equal(chargeUsageEvent(blankMetrics, "model.usage", null).accepted, true);

  const request = chargeUsageEvent(blankMetrics, "model.request", {count: 2});
  assert.equal(request.metrics?.model_calls, 2);
  assert.equal(chargeUsageEvent(blankMetrics, "model.request", {}).metrics?.model_calls, 1);
  assert.equal(chargeUsageEvent(blankMetrics, "model.request", {count: true}).accepted, false);
  assert.equal(chargeUsageEvent(blankMetrics, "model.request", {count: false}).accepted, false);
  assert.equal(chargeUsageEvent(blankMetrics, "model.request", {count: -1}).accepted, false);
  assert.equal(chargeUsageEvent(blankMetrics, "model.request", {count: "many"}).accepted, false);
  assert.equal(chargeUsageEvent(blankMetrics, "model.request", {count: 0}).metrics?.model_calls, 0);
  assert.equal(chargeUsageEvent(blankMetrics, "model.request", {count: 1.5}).accepted, false);

  const tool = chargeUsageEvent(blankMetrics, "tool.call", {});
  assert.equal(tool.metrics?.tool_calls, 1);
  assert.equal(chargeUsageEvent(blankMetrics, "tool.denied", {count: 3}).metrics?.tool_calls, 3);
  assert.equal(chargeUsageEvent(blankMetrics, "tool.call", {count: -1}).accepted, false);
  assert.equal(chargeUsageEvent(blankMetrics, "tool.call", {count: 1.5}).accepted, false);
  assert.equal(chargeUsageEvent(blankMetrics, "other.event", {x: 1}).metrics?.tool_calls, 0);
});

test("soft ceiling observation reports the crossing once", () => {
  assert.deepEqual(ceilingObserve({total_tokens: 9}, {max_tokens: 10}, 180), {
    dimension: null,
    trace: null,
  });
  assert.deepEqual(ceilingObserve({total_tokens: 12}, {max_tokens: 10}, 5), {
    dimension: "max_tokens",
    trace: {budget: "max_tokens", limit: 10, observed: 12, grace_seconds: 5},
  });
  assert.deepEqual(
    ceilingObserve({model_calls: 3}, {max_model_calls: 2}, 180).dimension,
    "max_model_calls",
  );
});

test("budget RPC dispatches operations and encodes errors", () => {
  const engine = new RpcEngine();
  assert.deepEqual(engine.handle("ping", {}), {ok: true});
  assert.deepEqual(engine.handle("enforced_budget_limits", {
    spec: {wall_time: 10, max_tokens: 5},
  }), {wall_time: 10, max_tokens: 5});
  assert.deepEqual(engine.handle("enforced_budget_limits", null), {wall_time: 0});
  assert.equal(engine.handle("usage_value", {metrics: {total_tokens: 4}, dimension: "max_tokens"}), 4);
  assert.throws(() => engine.handle("usage_value", null), /bogus|$/);
  assert.equal(engine.handle("usage_budget_exceeded", {
    metrics: {total_tokens: 4},
    spec: {max_tokens: 4},
  }), "max_tokens");
  assert.equal(engine.handle("usage_budget_exceeded", null), null);
  assert.equal(engine.handle("exceeded_usage_dimension", {
    usage: {tokens: 4},
    limits: {max_tokens: 4},
  }), "max_tokens");
  assert.equal(engine.handle("exceeded_usage_dimension", null), null);
  assert.deepEqual(engine.handle("charge_usage_event", {
    metrics: blankMetrics,
    event_type: "model.request",
    data: {count: 1},
  }), chargeUsageEvent(blankMetrics, "model.request", {count: 1}));
  assert.equal((engine.handle("charge_usage_event", null) as {accepted: boolean}).accepted, true);
  assert.deepEqual(engine.handle("ceiling_observe", {
    metrics: {total_tokens: 5},
    spec: {max_tokens: 5},
    grace_seconds: 1,
  }), {
    dimension: "max_tokens",
    trace: {budget: "max_tokens", limit: 5, observed: 5, grace_seconds: 1},
  });
  assert.deepEqual(engine.handle("ceiling_observe", null), {dimension: null, trace: null});
  assert.throws(() => engine.handle("bogus", {}), /unknown operation/);
  assert.deepEqual(encodeError(new Error("bad")), {name: "Error", message: "bad"});
  assert.deepEqual(encodeError(123), {name: "Error", message: "123"});
  const token = newToken();
  assert.match(token, /^[0-9a-f]{32}$/);
});
