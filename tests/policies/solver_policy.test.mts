import assert from "node:assert/strict";
import {test} from "node:test";
import {
  ValueError,
  decideSolverAction,
} from "../../src/harness/solver_policy/logic.mts";
import {
  RpcEngine,
  decodeSpecial,
  encodeError,
} from "../../src/harness/solver_policy/rpc.mts";

test("solver policy decisions map the core reason alias and external bounds", () => {
  assert.deepEqual(decideSolverAction(), {
    action: "continue",
    reason: "no_control_action_required",
  });
  assert.deepEqual(decideSolverAction({remaining_budget_fraction: 0.5}), {
    action: "continue",
    reason: "no_control_action_required",
  });
  assert.deepEqual(decideSolverAction({remaining_budget_fraction: 0}), {
    action: "stop",
    reason: "budget_exhausted",
  });
  assert.deepEqual(decideSolverAction({remaining_budget_fraction: -1}), {
    action: "stop",
    reason: "budget_exhausted",
  });
  assert.deepEqual(
    decideSolverAction({
      remaining_budget_fraction: 0.5,
      consecutive_refusals: 2,
      max_consecutive_refusals: 2,
    }),
    {action: "stop", reason: "provider_refusal"},
  );
  assert.deepEqual(
    decideSolverAction({
      remaining_budget_fraction: 0.5,
      consecutive_refusals: 20,
      max_consecutive_refusals: 0,
    }),
    {action: "continue", reason: "no_control_action_required"},
  );
  // Explicit nulls follow the historical ``??`` defaults.
  assert.deepEqual(
    decideSolverAction({remaining_budget_fraction: null, consecutive_refusals: null}),
    {action: "continue", reason: "no_control_action_required"},
  );
});

test("solver policy rejects malformed inputs with ValueError", () => {
  for (const value of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    assert.throws(
      () => decideSolverAction({remaining_budget_fraction: value}),
      (error: unknown) => error instanceof ValueError &&
        error.message === "remaining budget fraction must be finite",
    );
  }
  assert.throws(
    () => decideSolverAction({remaining_budget_fraction: "0.5"}),
    /remaining budget fraction must be finite/,
  );
  assert.throws(
    () => decideSolverAction({remaining_budget_fraction: true}),
    /remaining budget fraction must be finite/,
  );
  for (const value of [true, -1, 1.5, "1", null]) {
    if (value === null) continue;
    assert.throws(
      () => decideSolverAction({consecutive_refusals: value}),
      /consecutive_refusals must be a non-negative integer/,
    );
  }
  assert.throws(
    () => decideSolverAction({max_consecutive_refusals: -1}),
    /max_consecutive_refusals must be a non-negative integer/,
  );
  assert.throws(
    () => decideSolverAction({remaining_budget_fraction: 0, consecutive_refusals: -1}),
    /consecutive_refusals/,
  );
});

test("solver policy RPC handles special floats, errors and malformed args", () => {
  const engine = new RpcEngine();
  assert.deepEqual(engine.handle("ping", null), {ok: true});
  assert.deepEqual(engine.handle("decide", null), {
    action: "continue",
    reason: "no_control_action_required",
  });
  for (const tag of ["nan", "inf", "-inf"]) {
    assert.throws(
      () => engine.handle("decide", {remaining_budget_fraction: {$float: tag}}),
      (error: unknown) => error instanceof Error && error.name === "ValueError" &&
        error.message === "remaining budget fraction must be finite",
    );
  }
  assert.throws(() => engine.handle("bogus", {}), /unknown operation/);
  assert.deepEqual(engine.handle("decide", "not-a-record"), {
    action: "continue",
    reason: "no_control_action_required",
  });
  assert.deepEqual(encodeError(new Error("")), {name: "Error", message: ""});
  assert.deepEqual(encodeError("plain"), {name: "Error", message: "plain"});
  assert.deepEqual(decodeSpecial([{$float: "inf"}]), [Number.POSITIVE_INFINITY]);
  assert.deepEqual(decodeSpecial({a: 1, b: [{$float: "-inf"}]}), {
    a: 1,
    b: [Number.NEGATIVE_INFINITY],
  });
  assert.equal(Number.isNaN(decodeSpecial({$float: "nan"})), true);
  assert.deepEqual(decodeSpecial({$float: "other", x: 1}), {$float: "other", x: 1});
});
