import assert from "node:assert/strict";
import {test} from "node:test";
import {
  planAciEvent,
} from "../../src/harness/aci/logic.mts";
import {RpcEngine as AciRpc, encodeError as aciEncodeError} from "../../src/harness/aci/rpc.mts";
import {
  controlRecord,
  feedbackRecord,
  validateTransition,
} from "../../src/harness/session/logic.mts";
import {RpcEngine as SessionRpc, encodeError as sessionEncodeError} from "../../src/harness/session/rpc.mts";
import {
  MAX_TRACE_EVENT_BYTES,
  buildEvent,
  headTailClip,
  redactString,
  sanitizeObservabilityData,
  serializeEvent,
} from "../../src/harness/trace/logic.mts";
import {RpcEngine as TraceRpc, encodeError as traceEncodeError} from "../../src/harness/trace/rpc.mts";
import {parseSeenCallIds} from "../../src/harness/tool_adapter/logic.mts";
import {
  RpcEngine as ToolRpc,
  encodeError as toolEncodeError,
} from "../../src/harness/tool_adapter/rpc.mts";

test("ACI plans world mutations, tool events and facts", () => {
  assert.deepEqual(planAciEvent({event: {type: "unrelated", data: {}}}), {
    ok: true,
    mutations: [],
    progress: null,
  });
  assert.deepEqual(planAciEvent({event: {type: "world.observe"}}), {
    ok: false,
    mutations: [],
    progress: null,
    message: "typed payload is missing",
  });
  assert.equal(planAciEvent({event: null}).ok, true);

  const observed = planAciEvent({
    event: {type: "world.observe"},
    payload: {
      id: "obs-1",
      type: "web.endpoint",
      content: {path: "/admin"},
      confidence: 1.0,
      summary: "admin exists",
      source: "tool",
    },
    actor: "agent:test",
  });
  assert.deepEqual(observed, {
    ok: true,
    mutations: [{
      kind: "observation",
      actor: "agent:test",
      object: {
        id: "obs-1",
        type: "web.endpoint",
        content: {path: "/admin"},
        confidence: 1.0,
        source: "tool",
      },
    }],
    progress: {actual_observation: "admin exists"},
  });
  const generated = planAciEvent({
    event: {type: "world.observe"},
    payload: {id: null, type: "note", content: {}, confidence: null, summary: "", source: null},
  });
  assert.match(String(generated.mutations[0]?.object["id"]), /^obs_[0-9a-f]{32}$/);
  assert.equal(generated.progress, null);

  assert.deepEqual(planAciEvent({
    event: {type: "world.hypothesis"},
    payload: {
      id: "h1",
      statement: "claim",
      confidence: 0.5,
      status: "open",
      blocked_by: ["missing_credential"],
      attributes: {},
    },
    actor: "a",
  }).mutations[0], {
    kind: "hypothesis",
    actor: "a",
    object: {
      id: "h1",
      statement: "claim",
      confidence: 0.5,
      status: "open",
      blocked_by: ["missing_credential"],
      attributes: {},
    },
  });
  assert.match(
    String(planAciEvent({
      event: {type: "world.hypothesis"},
      payload: {id: "", statement: "x", confidence: 1, status: "open", blocked_by: [], attributes: {}},
    }).mutations[0]?.object["id"]),
    /^hyp_[0-9a-f]{32}$/,
  );
  assert.match(
    String(planAciEvent({
      event: {type: "world.capability"},
      payload: {id: "", type: "shell", subject: "h", scope: "r", attributes: {}},
    }).mutations[0]?.object["id"]),
    /^cap_/,
  );
  assert.equal(planAciEvent({
    event: {type: "world.capability"},
    payload: {id: "c1", type: "shell", subject: null, scope: null, attributes: {}},
  }).mutations[0]?.object["type"], "shell");
  assert.match(
    String(planAciEvent({
      event: {type: "world.artifact"},
      payload: {id: null, type: "file", uri: "file://x", attributes: {}},
    }).mutations[0]?.object["id"]),
    /^artifact_/,
  );
  assert.equal(planAciEvent({
    event: {type: "world.artifact"},
    payload: {id: "a1", type: "file", uri: null, attributes: {}},
  }).mutations[0]?.object["uri"], null);
  assert.match(
    String(planAciEvent({
      event: {type: "world.failure"},
      payload: {id: null, type: "timeout", message: "slow", action_id: null, recoverable: null, attributes: {}},
    }).mutations[0]?.object["id"]),
    /^failure_/,
  );
  assert.equal(planAciEvent({
    event: {type: "world.failure"},
    payload: {id: "f1", type: "timeout", message: "slow", action_id: "a", recoverable: true, attributes: {}},
  }).mutations[0]?.object["recoverable"], true);

  assert.deepEqual(planAciEvent({
    event: {type: "tool.call", data: {tool: "bash", tool_call_id: "c1"}},
    actor: "agent:test",
    action_intent: {action_id: "a1", skill_id: "recon"},
  }), {
    ok: true,
    mutations: [{
      kind: "action",
      actor: "agent:test",
      object: {
        id: "action:c1",
        type: "bash",
        status: "running",
        attributes: {tool_call_id: "c1", intent_action_id: "a1", skill_id: "recon"},
      },
    }],
    progress: null,
  });
  const generatedTool = planAciEvent({
    event: {type: "tool.call", data: {tool: null}},
    action_intent: null,
  });
  assert.match(
    String(generatedTool.mutations[0]?.object["id"]),
    /^action:tool_[0-9a-f]{32}$/,
  );
  assert.equal(generatedTool.mutations[0]?.object["type"], "tool");
  assert.deepEqual(
    (generatedTool.mutations[0]?.object["attributes"] as Record<string, unknown>)["intent_action_id"],
    null,
  );

  const quoted = planAciEvent({
    event: {type: "tool.call", data: {tool: true, tool_call_id: false}},
  });
  assert.equal(quoted.mutations[0]?.object["type"], "True");
  assert.match(String(quoted.mutations[0]?.object["id"]), /^action:tool_/);
  const arrayTool = planAciEvent({
    event: {type: "tool.call", data: {tool: [1], tool_call_id: 2n}},
  });
  assert.equal(arrayTool.mutations[0]?.object["type"], "1");
  assert.equal(arrayTool.mutations[0]?.object["id"], "action:2");
  const recordTool = planAciEvent({
    event: {type: "tool.call", data: {tool: {a: 1}, tool_call_id: []}},
  });
  assert.ok(String(recordTool.mutations[0]?.object["id"]).startsWith("action:tool_"));
  assert.equal(recordTool.mutations[0]?.object["type"], "[object Object]");

  const resultEvent = {
    type: "tool.result",
    data: {
      tool: "bash",
      tool_call_id: "c1",
      is_error: false,
      duration_ms: 12,
      failure_class: "timeout",
      output_excerpt: "80/tcp open http\n",
    },
  };
  const result = planAciEvent({
    event: resultEvent,
    actor: "agent:test",
    action_intent: {skill_id: "recon"},
  });
  assert.equal(result.ok, true);
  assert.equal(result.mutations.length, 3);
  assert.deepEqual(result.mutations[0], {
    kind: "action",
    actor: "agent:test",
    object: {
      id: "action:c1",
      type: "bash",
      status: "succeeded",
      attributes: {
        tool_call_id: "c1",
        duration_ms: 12,
        failure_class: "timeout",
        skill_id: "recon",
      },
    },
  });
  const toolObservation = result.mutations[1]?.object;
  assert.equal(toolObservation?.["id"], "obs:tool:c1");
  assert.deepEqual(toolObservation?.["provenance"], {
    source: "harness.tool",
    epistemic_status: "evidence",
  });
  assert.deepEqual(toolObservation?.["content"], {
    tool: "bash",
    tool_call_id: "c1",
    status: "succeeded",
    duration_ms: 12,
    failure_class: "timeout",
  });
  const factObservation = result.mutations[2]?.object;
  assert.equal(factObservation?.["type"], "network.service");
  assert.equal(factObservation?.["source"], "harness.extract");
  assert.deepEqual(factObservation?.["provenance"], {
    source: "harness.extract",
    epistemic_status: "evidence",
  });

  const failed = planAciEvent({
    event: {
      type: "tool.result",
      data: {is_error: true, tool: "", tool_call_id: 7},
    },
    action_intent: null,
  });
  assert.equal(failed.mutations.length, 2);
  assert.equal(failed.mutations[0]?.object["status"], "failed");
  assert.equal(failed.mutations[0]?.object["type"], "tool");
  assert.equal(
    (failed.mutations[0]?.object["attributes"] as Record<string, unknown>)["skill_id"],
    null,
  );
  assert.match(String(failed.mutations[0]?.object["id"]), /^action:7$/);
  assert.equal(
    (failed.mutations[1]?.object["provenance"] as Record<string, unknown>)["epistemic_status"],
    "evidence",
  );
});

test("ACI RPC dispatches plans and encodes errors", () => {
  const engine = new AciRpc();
  assert.deepEqual(engine.handle("ping", {}), {ok: true});
  assert.deepEqual((engine.handle("plan", {event: {type: "other"}}) as {ok: boolean}).ok, true);
  assert.deepEqual((engine.handle("plan", null) as {ok: boolean}).ok, true);
  assert.throws(() => engine.handle("bogus", {}), /unknown operation/);
  assert.deepEqual(aciEncodeError(new Error("bad")), {name: "Error", message: "bad"});
  assert.deepEqual(aciEncodeError(1), {name: "Error", message: "1"});
});

test("session transitions and record serialization", () => {
  assert.equal(validateTransition("created", "started"), null);
  assert.equal(validateTransition("settled", "prompting"), null);
  assert.equal(validateTransition("crashed", "closed"), null);
  assert.throws(
    () => validateTransition("created", "settled"),
    /invalid session phase transition: created -> settled/,
  );
  assert.throws(
    () => validateTransition("bogus", "closed"),
    /invalid session phase transition: bogus -> closed/,
  );
  const feedback = feedbackRecord("solver.hint", {text: "try harder"});
  assert.ok(feedback.endsWith("\n"));
  const parsedFeedback = JSON.parse(feedback) as Record<string, unknown>;
  assert.match(String(parsedFeedback["id"]), /^feedback_[0-9a-f]{32}$/);
  assert.equal(parsedFeedback["type"], "solver.hint");
  assert.deepEqual(parsedFeedback["data"], {text: "try harder"});
  const emptyFeedback = JSON.parse(feedbackRecord(null, null)) as Record<string, unknown>;
  assert.match(String(emptyFeedback["id"]), /^feedback_[0-9a-f]{32}$/);
  assert.equal(emptyFeedback["type"], "");
  assert.deepEqual(emptyFeedback["data"], {});
  const control = controlRecord("objective-complete");
  assert.deepEqual(JSON.parse(control), {
    type: "session.close_requested",
    data: {reason: "objective-complete"},
  });
  assert.deepEqual(JSON.parse(controlRecord(null)), {
    type: "session.close_requested",
    data: {reason: ""},
  });

  const rpc = new SessionRpc();
  assert.deepEqual(rpc.handle("ping", {}), {ok: true});
  assert.equal(rpc.handle("transition", {from: "created", to: "started"}), null);
  assert.throws(() => rpc.handle("transition", null), /invalid session phase transition/);
  assert.ok(String(rpc.handle("feedback_record", {type: "t", data: {a: 1}})).includes('"a":1'));
  assert.ok(String(rpc.handle("control_record", {reason: "r"})).includes("r"));
  assert.ok(String(rpc.handle("feedback_record", null)).includes('"type":""'));
  assert.throws(() => rpc.handle("bogus", {}), /unknown operation/);
  assert.deepEqual(sessionEncodeError(new Error("bad")), {name: "Error", message: "bad"});
  assert.deepEqual(sessionEncodeError(1), {name: "Error", message: "1"});
});

test("trace clipping, redaction, sanitization and event building", () => {
  assert.equal(headTailClip("abc", 0), "");
  assert.equal(headTailClip("abc", 5), "abc");
  const longLine = "x".repeat(100);
  const clippedSingle = headTailClip(longLine, 29);
  assert.ok(Array.from(clippedSingle).length <= 29);
  assert.ok(clippedSingle.includes("[truncated"));
  const multiline = "head-1\nhead-2\n" + "z".repeat(100) + "\ntail-1\ntail-2\n";
  const clipped = headTailClip(multiline, 60);
  assert.ok(Array.from(clipped).length <= 60);
  assert.ok(clipped.startsWith("head-1\n"));
  assert.ok(clipped.endsWith("tail-2\n"));
  assert.ok(clipped.includes("[truncated"));
  const tiny = headTailClip("y".repeat(100), 5);
  assert.ok(Array.from(tiny).length <= 5);

  assert.equal(redactString("api_key=secret", 1000), "[REDACTED]");
  assert.equal(redactString("Bearer abc.def", 1000), "Bearer [REDACTED]");
  assert.equal(redactString("user@example.com", 1000), "[REDACTED_EMAIL]");
  assert.equal(redactString("abcdef", 3), "abc\u2026[TRUNCATED]");

  const sanitized = sanitizeObservabilityData({
    authorization: "secret",
    token: null,
    nested: {api_key: "x", safe: "Bearer tok"},
    list: [1, true, null, "a@b.co", {secret: "y"}],
    longString: "a".repeat(60),
  }, 50);
  assert.deepEqual(sanitized, {
    authorization: "[REDACTED]",
    token: "[REDACTED]",
    nested: {api_key: "[REDACTED]", safe: "Bearer [REDACTED]"},
    list: [1, true, null, "[REDACTED_EMAIL]", {secret: "[REDACTED]"}],
    longString: "a".repeat(50) + "\u2026[TRUNCATED]",
  });
  assert.deepEqual(sanitizeObservabilityData(null, 10), {});
  assert.deepEqual(sanitizeObservabilityData(["x"], 10), {});
  const manyKeys: Record<string, unknown> = {};
  for (let index = 0; index < 105; index += 1) manyKeys[`k${index}`] = index;
  const sanitizedKeys = sanitizeObservabilityData(manyKeys, 10);
  assert.equal(sanitizedKeys["_truncated_fields"], 5);
  const manyItems = sanitizeObservabilityData({items: Array.from({length: 102}, (_, index) => index)}, 10);
  assert.equal((manyItems["items"] as unknown[])[100], "[TRUNCATED 2 ITEMS]");
  let deep: unknown = "leaf";
  for (let depth = 0; depth < 10; depth += 1) deep = [deep];
  const sanitizedDeep = sanitizeObservabilityData({deep}, 10);
  assert.ok(JSON.stringify(sanitizedDeep).includes("[MAX_DEPTH]"));
  const dictDeep = sanitizeObservabilityData({a: {b: {c: {d: {e: {f: {g: {h: {i: 1}}}}}}}}}, 10);
  assert.ok(JSON.stringify(dictDeep).includes("[MAX_DEPTH]"));
  assert.deepEqual(sanitizeObservabilityData({value: 10n}, 10), {value: "10"});

  const built = buildEvent({
    event_type: "action.started",
    actor: "agent:test",
    data: {tool: "bash"},
    event_id: "evt-1",
    parent_event_id: "parent",
    plan_id: "",
    subgoal_id: "sub",
    action_id: "act",
    hypothesis_id: "hyp",
    run_id: "run-1",
    task_id: "task-1",
    ts: "2026-01-01T00:00:00+00:00",
    max_string_chars: 1000,
  });
  assert.deepEqual(built, {
    event_id: "evt-1",
    parent_event_id: "parent",
    plan_id: null,
    subgoal_id: "sub",
    action_id: "act",
    hypothesis_id: "hyp",
    ts: "2026-01-01T00:00:00+00:00",
    run_id: "run-1",
    task_id: "task-1",
    type: "action.started",
    actor: "agent:test",
    data: {tool: "bash"},
  });
  const minimal = buildEvent({});
  assert.match(String(minimal["event_id"]), /^evt_[0-9a-f]{32}$/);
  assert.equal(minimal["actor"], "harness");
  assert.deepEqual(minimal["data"], {});
  assert.equal(minimal["type"], "");
  assert.equal(minimal["ts"], "");
  const truncatedId = buildEvent({event_id: "abcdef", max_string_chars: 2, actor: "abc"});
  assert.equal(truncatedId["event_id"], "ab\u2026[TRUNCATED]");
  assert.equal(truncatedId["actor"], "ab\u2026[TRUNCATED]");
  assert.deepEqual(buildEvent({data: null})["data"], {});
  assert.equal(buildEvent({event_type: 1})["type"], "");

  const rpc = new TraceRpc();
  assert.deepEqual(rpc.handle("ping", {}), {ok: true});
  assert.equal(rpc.handle("head_tail_clip", {value: "abc", limit: 5}), "abc");
  assert.equal(rpc.handle("head_tail_clip", null), "");
  assert.equal(rpc.handle("redact", {value: "api_key=x"}), "[REDACTED]");
  assert.equal(rpc.handle("redact", null), "");
  assert.deepEqual(rpc.handle("sanitize", {data: {api_key: "x"}, max_string_chars: 10}), {
    api_key: "[REDACTED]",
  });
  assert.deepEqual(rpc.handle("sanitize", null), {});
  const rpcEvent = rpc.handle("build_event", {event_id: "e", data: {a: 1}}) as Record<string, unknown>;
  assert.equal(rpcEvent["event_id"], "e");
  assert.equal(rpcEvent["actor"], "harness");
  assert.equal(rpcEvent["run_id"], "");

  const serialized = serializeEvent({
    event_type: "action.done",
    event_id: "evt-serial",
    actor: "agent",
    data: {z: 1, a: ["x", null, true, 2.5]},
    run_id: "run",
    task_id: "task",
    ts: "2026-01-01T00:00:00+00:00",
  });
  assert.equal(serialized.event_id, "evt-serial");
  assert.equal(serialized.line.endsWith("\n"), true);
  const parsed = JSON.parse(serialized.line) as Record<string, unknown>;
  assert.equal(parsed["type"], "action.done");
  assert.deepEqual(parsed["data"], {z: 1, a: ["x", null, true, 2.5]});
  const nonFinite = serializeEvent({
    event_type: "nonfinite",
    event_id: "evt-nonfinite",
    data: {nan: Number.NaN, inf: Number.POSITIVE_INFINITY, neg: Number.NEGATIVE_INFINITY},
  });
  assert.ok(nonFinite.line.includes("NaN"));
  assert.ok(nonFinite.line.includes("Infinity"));
  const huge = serializeEvent({
    event_type: "big",
    event_id: "evt-big",
    data: {
      items: Array.from({length: 20}, (_, index) => "x".repeat(15000) + index),
      alpha: 1,
      zed: 2,
    },
  });
  const hugeParsed = JSON.parse(huge.line) as Record<string, unknown>;
  const hugeData = hugeParsed["data"] as Record<string, unknown>;
  assert.equal(hugeData["truncated"], true);
  assert.match(String(hugeData["sanitized_data_sha256"]), /^[0-9a-f]{64}$/);
  assert.ok(huge.line.length > 0);
  const rpcSerialized = rpc.handle("serialize_event", {
    event_id: "evt-rpc",
    data: {b: 2, a: {d: 4, c: -1}},
  }) as {event_id: string; line: string};
  assert.equal(rpcSerialized.event_id, "evt-rpc");
  assert.equal(rpcSerialized.line.endsWith("\n"), true);
  assert.ok(MAX_TRACE_EVENT_BYTES > 0);
  assert.throws(() => rpc.handle("bogus", {}), /unknown operation/);
  assert.deepEqual(traceEncodeError(new Error("bad")), {name: "Error", message: "bad"});
  assert.deepEqual(traceEncodeError(1), {name: "Error", message: "1"});
});

test("tool adapter parses dedupe ids and rejects malformed logs", () => {
  const lines = [
    "",
    "   ",
    JSON.stringify({type: "tool.call", data: {tool_call_id: "c1"}}),
    JSON.stringify({type: "tool.call", data: {tool_call_id: "c1"}}),
    JSON.stringify({type: "tool.call", data: {tool_call_id: ""}}),
    JSON.stringify({type: "tool.call", data: {tool_call_id: 3}}),
    JSON.stringify({type: "tool.call", data: {tool_call_id: "c2"}}),
    JSON.stringify({type: "tool.result", data: {tool_call_id: "c3"}}),
    JSON.stringify({type: "tool.call", data: null}),
    JSON.stringify({data: {tool_call_id: "c4"}}),
    JSON.stringify(["not", "record"]),
  ];
  assert.deepEqual(parseSeenCallIds(lines.join("\r\n")), ["c1", "c2"]);
  assert.deepEqual(parseSeenCallIds(""), []);
  assert.throws(
    () => parseSeenCallIds("not-json\n"),
    (error: unknown) => {
      assert.ok(error instanceof Error);
      assert.equal(error.name, "ValueError");
      assert.match(error.message, /malformed event log/);
      return true;
    },
  );
  const rpc = new ToolRpc();
  assert.deepEqual(rpc.handle("ping", {}), {ok: true});
  assert.deepEqual(rpc.handle("parse_event_log", {
    text: JSON.stringify({type: "tool.call", data: {tool_call_id: "c1"}}),
  }), ["c1"]);
  assert.deepEqual(rpc.handle("parse_event_log", null), []);
  assert.throws(() => rpc.handle("bogus", {}), /unknown operation/);
  assert.deepEqual(toolEncodeError(new Error("bad")), {name: "Error", message: "bad"});
  assert.deepEqual(toolEncodeError(1), {name: "Error", message: "1"});
});
