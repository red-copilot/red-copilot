import assert from "node:assert/strict";
import {test} from "node:test";
import {newActionId, normalizeTypedEvent} from "../../src/harness/agent_events/logic.mts";
import {RpcEngine, encodeError} from "../../src/harness/agent_events/rpc.mts";

function valid(type: string, data: unknown): Record<string, unknown> {
  const result = normalizeTypedEvent(type, data);
  if (!result.ok) throw new Error(result.message);
  return result.data;
}

function invalid(type: string, data: unknown, message?: RegExp): void {
  const result = normalizeTypedEvent(type, data);
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.kind, "validation_error");
  if (message) assert.match(result.message, message);
}

test("action ids match uuid4 hex shape and are unique", () => {
  const first = newActionId();
  const second = newActionId();
  assert.match(first, /^action_[0-9a-f]{32}$/);
  assert.equal(first[19], "4");
  assert.ok(["8", "9", "a", "b"].includes(first[23] ?? ""));
  assert.notEqual(first, second);
});

test("action.intent normalizes defaults and validates fields", () => {
  const defaults = valid("action.intent", {});
  assert.equal(defaults["schema_version"], "harness/action-intent/v1");
  assert.match(String(defaults["action_id"]), /^action_[0-9a-f]{32}$/);
  assert.equal(defaults["subgoal_id"], null);
  assert.equal(defaults["skill_id"], null);
  assert.equal(defaults["tool"], null);
  assert.equal(defaults["description"], "");
  assert.deepEqual(defaults["expected_observations"], []);
  assert.deepEqual(defaults["success_conditions"], []);
  assert.deepEqual(defaults["replan_conditions"], []);

  const full = valid("action.intent", {
    schema_version: "harness/action-intent/v1",
    action_id: "action_fixed",
    subgoal_id: "sub",
    skill_id: "skill",
    tool: "bash",
    description: "run",
    expected_observations: ["a"],
    success_conditions: ["b"],
    replan_conditions: ["c"],
    ignored: "value",
  });
  assert.deepEqual(full, {
    schema_version: "harness/action-intent/v1",
    action_id: "action_fixed",
    subgoal_id: "sub",
    skill_id: "skill",
    tool: "bash",
    description: "run",
    expected_observations: ["a"],
    success_conditions: ["b"],
    replan_conditions: ["c"],
  });

  invalid("action.intent", {schema_version: "harness/other/v1"}, /allowed values/);
  invalid("action.intent", {action_id: null}, /valid string/);
  invalid("action.intent", {subgoal_id: 1});
  invalid("action.intent", {description: 1});
  invalid("action.intent", {expected_observations: "a"});
  invalid("action.intent", {success_conditions: [1]});
  invalid("action.intent", {replan_conditions: null});
});

test("world.observe normalizes and rejects malformed fields", () => {
  const defaults = valid("world.observe", {type: "😀"});
  assert.deepEqual(defaults, {
    id: null,
    type: "😀",
    content: {},
    confidence: null,
    summary: null,
    source: null,
  });
  const full = valid("world.observe", {
    id: "obs",
    type: "host",
    content: {a: 1},
    confidence: 1,
    summary: "s",
    source: "tool",
    extra: true,
  });
  assert.deepEqual(full, {
    id: "obs",
    type: "host",
    content: {a: 1},
    confidence: 1,
    summary: "s",
    source: "tool",
  });
  assert.equal(valid("world.observe", {type: "x", confidence: 0})["confidence"], 0);

  invalid("world.observe", {}, /type: Field required/);
  invalid("world.observe", {type: ""}, /at least 1/);
  invalid("world.observe", {type: 1});
  invalid("world.observe", {type: "x", id: 2});
  invalid("world.observe", {type: "x", content: []});
  invalid("world.observe", {type: "x", confidence: Number.NaN});
  invalid("world.observe", {type: "x", confidence: -0.1});
  invalid("world.observe", {type: "x", confidence: 1.1});
  invalid("world.observe", {type: "x", confidence: "0.5"});
  invalid("world.observe", {type: "x", summary: 3});
  invalid("world.observe", {type: "x", source: 4});
});

test("hypothesis, capability, artifact and failure schemas normalize", () => {
  const hypothesis = valid("world.hypothesis", {statement: "claim"});
  assert.deepEqual(hypothesis, {
    id: null,
    statement: "claim",
    confidence: 0.5,
    status: "open",
    blocked_by: [],
    attributes: {},
  });
  const fullHypothesis = valid("world.hypothesis", {
    id: "h",
    statement: "claim",
    confidence: 1,
    status: "supported",
    blocked_by: ["a"],
    attributes: {x: 1},
  });
  assert.equal(fullHypothesis["status"], "supported");
  invalid("world.hypothesis", {}, /statement: Field required/);
  invalid("world.hypothesis", {statement: ""});
  invalid("world.hypothesis", {statement: 1});
  invalid("world.hypothesis", {statement: "x", confidence: 2});
  invalid("world.hypothesis", {statement: "x", confidence: -1});
  invalid("world.hypothesis", {statement: "x", confidence: "0.5"});
  invalid("world.hypothesis", {statement: "x", status: "done"});
  invalid("world.hypothesis", {statement: "x", blocked_by: "a"});
  invalid("world.hypothesis", {statement: "x", attributes: []});

  const capability = valid("world.capability", {type: "shell"});
  assert.deepEqual(capability, {
    id: null,
    type: "shell",
    subject: null,
    scope: null,
    attributes: {},
  });
  assert.equal(
    valid("world.capability", {
      id: "c",
      type: "shell",
      subject: "host",
      scope: "read",
      attributes: {a: 1},
    })["scope"],
    "read",
  );
  invalid("world.capability", {}, /type: Field required/);
  invalid("world.capability", {type: ""});
  invalid("world.capability", {type: "x", id: 1});
  invalid("world.capability", {type: "x", subject: 1});
  invalid("world.capability", {type: "x", scope: 1});
  invalid("world.capability", {type: "x", attributes: []});

  const artifact = valid("world.artifact", {type: "file"});
  assert.deepEqual(artifact, {
    id: null,
    type: "file",
    uri: null,
    attributes: {},
  });
  assert.equal(
    valid("world.artifact", {
      id: "a",
      type: "file",
      uri: "file://x",
      attributes: {size: 1},
    })["uri"],
    "file://x",
  );
  invalid("world.artifact", {}, /type: Field required/);
  invalid("world.artifact", {type: ""});
  invalid("world.artifact", {type: "x", id: 1});
  invalid("world.artifact", {type: "x", uri: 1});
  invalid("world.artifact", {type: "x", attributes: null});

  const failure = valid("world.failure", {type: "timeout", message: "slow"});
  assert.deepEqual(failure, {
    id: null,
    type: "timeout",
    message: "slow",
    action_id: null,
    recoverable: null,
    attributes: {},
  });
  assert.equal(
    valid("world.failure", {
      id: "f",
      type: "timeout",
      message: "slow",
      action_id: "a",
      recoverable: true,
      attributes: {k: "v"},
    })["recoverable"],
    true,
  );
  assert.equal(
    valid("world.failure", {type: "t", message: "m", recoverable: false})["recoverable"],
    false,
  );
  invalid("world.failure", {}, /type: Field required/);
  invalid("world.failure", {type: "t"}, /message: Field required/);
  invalid("world.failure", {type: "", message: "m"});
  invalid("world.failure", {type: "t", message: ""});
  invalid("world.failure", {type: "t", message: 1});
  invalid("world.failure", {type: "t", message: "m", action_id: 1});
  invalid("world.failure", {type: "t", message: "m", recoverable: "yes"});
  invalid("world.failure", {type: "t", message: "m", attributes: []});
});

test("unknown events and non-object payloads fail closed", () => {
  const unknown = normalizeTypedEvent("bogus", {});
  assert.equal(unknown.ok, false);
  if (!unknown.ok) {
    assert.equal(unknown.kind, "unknown_event");
    assert.equal(unknown.message, "no schema registered for typed event: bogus");
  }
  for (const data of [null, [], "x", 1]) {
    invalid("world.observe", data, /valid dictionary/);
  }
});

test("agent events RPC dispatches and encodes errors", () => {
  const engine = new RpcEngine();
  assert.deepEqual(engine.handle("ping", {}), {ok: true});
  assert.match(String(engine.handle("new_action_id", null)), /^action_[0-9a-f]{32}$/);
  assert.deepEqual(
    engine.handle("validate_typed_event", {
      event_type: "world.artifact",
      data: {type: "file"},
    }),
    {
      ok: true,
      data: {
        id: null,
        type: "file",
        uri: null,
        attributes: {},
      },
    },
  );
  assert.deepEqual(engine.handle("validate_typed_event", null), {
    ok: false,
    kind: "unknown_event",
    message: "no schema registered for typed event: ",
  });
  assert.deepEqual(
    engine.handle("validate_typed_event", {event_type: "world.observe", data: null}),
    {ok: false, kind: "validation_error", message: "Input should be a valid dictionary"},
  );
  assert.throws(() => engine.handle("bogus", {}), /unknown operation/);
  assert.deepEqual(encodeError(new Error("boom")), {name: "Error", message: "boom"});
  assert.deepEqual(encodeError("x"), {name: "Error", message: "x"});
});
