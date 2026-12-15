import assert from "node:assert/strict";
import {test} from "node:test";
import {
  PyValueError,
  connectRetryPlan,
  fileReadPrepare,
  fileWritePrepare,
  modelRequestEvent,
  modelResponseEvent,
  nonJsonError,
  pricingCost,
  resolveReadPath,
  resolveWritePath,
  streamChunk,
  streamFinalize,
  streamFlush,
  streamOptions,
  streamUsage,
  toolDenial,
  toolFailure,
  toolPrecheck,
  toolSuccess,
  upstreamErrorPlan,
  upstreamHeaders,
  upstreamUrl,
  usageEvent,
  usageMissing,
  usageValues,
  validateAdapterNames,
} from "../../src/harness/gateway/logic.mts";
import {RpcEngine, encodeError} from "../../src/harness/gateway/rpc.mts";

const PRICING = {input: 1, output: 2};

test("pricing and usage normalization match Python counter rules", () => {
  assert.equal(pricingCost(100, 50, PRICING), 0.0002);
  assert.deepEqual(usageValues({prompt_tokens: 6, completion_tokens: 5, total_tokens: 1}), [
    6, 5, 11,
  ]);
  assert.deepEqual(usageValues({input_tokens: 2, output_tokens: 3}), [2, 3, 5]);
  assert.deepEqual(usageValues({prompt_tokens: null, completion_tokens: undefined}), [0, 0, 0]);
  assert.deepEqual(usageValues({}), [0, 0, 0]);
  assert.deepEqual(usageValues({prompt_tokens: 2, completion_tokens: 3, total_tokens: 10}), [
    2, 3, 10,
  ]);
  for (const usage of [
    {prompt_tokens: true, completion_tokens: 1},
    {prompt_tokens: 1.5, completion_tokens: 1},
    {prompt_tokens: -1, completion_tokens: 1},
    {prompt_tokens: 1, completion_tokens: "3"},
    {prompt_tokens: 1, completion_tokens: 1, total_tokens: 2.5},
    {total_tokens: true},
    {total_tokens: -1},
  ]) {
    assert.throws(() => usageValues(usage), /upstream .*counter/);
  }
});

test("usage event converts invalid upstream usage into a missing-usage event", () => {
  const valid = usageEvent({
    model: "m",
    usage: {prompt_tokens: 1, completion_tokens: 2},
    pricing: PRICING,
  });
  assert.equal(valid.type, "model.usage");
  assert.equal(valid.data["cost_usd"], 5 / 1_000_000);
  const invalid = usageEvent({
    model: "m",
    usage: {prompt_tokens: 1.5},
    pricing: PRICING,
  });
  assert.deepEqual(invalid, {
    type: "model.usage_missing",
    data: {model: "m", reason: "invalid_usage"},
  });
  assert.deepEqual(usageMissing("m", true), {
    type: "model.usage_missing",
    data: {model: "m", stream: true},
  });
});

test("stream usage parses SSE data lines only", () => {
  assert.equal(streamUsage("event: message"), null);
  assert.equal(streamUsage("data:"), null);
  assert.equal(streamUsage("data:   "), null);
  assert.equal(streamUsage("data: [DONE]"), null);
  assert.equal(streamUsage("data: not-json"), null);
  assert.equal(streamUsage("data: [1,2]"), null);
  assert.equal(streamUsage('data: {"usage": [1]}'), null);
  assert.equal(streamUsage('data: {"usage": null}'), null);
  assert.deepEqual(streamUsage('data: {"usage": {"prompt_tokens": 2}}'), {
    prompt_tokens: 2,
  });
});

test("stream chunk splitting buffers fragments and emits usage on flush", () => {
  const first = streamChunk({
    buffered: "",
    chunk: 'data: {"choices":[]}\r\n\ndata: {"usage":{"prompt_tokens":2,',
    model: "m",
    pricing: PRICING,
  });
  assert.equal(first.buffered, 'data: {"usage":{"prompt_tokens":2,');
  assert.deepEqual(first.events, []);
  assert.equal(first.saw_usage, false);
  const second = streamChunk({
    buffered: first.buffered,
    chunk: '"completion_tokens":1}}\n\ndata: [DONE]\n',
    model: "m",
    pricing: PRICING,
  });
  assert.equal(second.buffered, "");
  assert.equal(second.saw_usage, true);
  assert.equal(second.events.length, 1);
  assert.equal(second.events[0]?.type, "model.usage");
  const flush = streamFlush({
    buffered: 'data: {"usage":{"prompt_tokens":1}}',
    model: "m",
    pricing: PRICING,
  });
  assert.equal(flush.saw_usage, true);
  assert.equal(flush.events[0]?.type, "model.usage");
  const emptyFlush = streamFlush({buffered: "", model: "m", pricing: PRICING});
  assert.deepEqual(emptyFlush, {events: [], saw_usage: false});
  const invalid = streamFlush({
    buffered: 'data: {"usage":{"prompt_tokens":true}}',
    model: "m",
    pricing: PRICING,
  });
  assert.equal(invalid.saw_usage, true);
  assert.equal(invalid.events[0]?.type, "model.usage_missing");
  const finalized = streamFinalize({
    model: "m",
    status_code: 200,
    complete: true,
    usage_seen: false,
  });
  assert.deepEqual(finalized.map((event) => event.type), [
    "model.response",
    "model.usage_missing",
  ]);
  const complete = streamFinalize({
    model: "m",
    status_code: 500,
    complete: false,
    usage_seen: true,
  });
  assert.deepEqual(complete, [
    {type: "model.response", data: {model: "m", status_code: 500, complete: false}},
  ]);
});

test("model proxy helpers build URLs, options, headers, and plans", () => {
  assert.equal(
    upstreamUrl("https://model.example/v1", "/v1/chat/completions"),
    "https://model.example/v1/chat/completions",
  );
  assert.equal(
    upstreamUrl("https://model.example/", "/v1/chat/completions"),
    "https://model.example/v1/chat/completions",
  );
  assert.equal(
    upstreamUrl("https://model.example", "/v1/chat/completions"),
    "https://model.example/v1/chat/completions",
  );
  assert.deepEqual(streamOptions({temperature: 1}), {temperature: 1, include_usage: true});
  assert.deepEqual(streamOptions(null), {include_usage: true});
  assert.deepEqual(modelRequestEvent("m", true), {
    type: "model.request",
    data: {model: "m", endpoint: "/v1/chat/completions", stream: true},
  });
  assert.deepEqual(upstreamHeaders("key"), {
    "content-type": "application/json",
    authorization: "Bearer key",
  });
  assert.deepEqual(upstreamHeaders(null), {"content-type": "application/json"});
  assert.deepEqual(upstreamHeaders(""), {"content-type": "application/json"});
  assert.deepEqual(connectRetryPlan("m"), {
    event: {type: "model.upstream_retry", data: {model: "m", stage: "connect", attempt: 2}},
    delay: 0.25,
  });
  const upstreamError = upstreamErrorPlan({
    model: "m",
    stage: "request",
    error_type: "ConnectError",
    status_code: 502,
  });
  assert.match(upstreamError.log, /gateway upstream error stage=request model=m error_type=ConnectError/);
  assert.equal(upstreamError.event.type, "model.upstream_error");
  assert.equal(upstreamError.event.data["status_code"], 502);
  assert.equal(upstreamError.response.status_code, 502);
  assert.deepEqual(upstreamError.response.content, {
    error: {message: "model upstream unavailable"},
  });
  assert.match(upstreamError.disconnect_line, /model upstream disconnected/);
  assert.deepEqual(modelResponseEvent("m", 200), {
    type: "model.response",
    data: {model: "m", status_code: 200},
  });
  assert.deepEqual(nonJsonError(), {
    error: {message: "upstream returned non-JSON response"},
  });
});

test("path policies mimic pathlib read and write containment rules", () => {
  const roots = ["/tmp/ws", "/tmp/task"];
  assert.deepEqual(resolveReadPath("a/b", roots), {
    ok: true,
    root: "/tmp/ws",
    relative: ["a", "b"],
  });
  assert.deepEqual(resolveReadPath("/tmp/task/input.txt", roots), {
    ok: true,
    root: "/tmp/task",
    relative: ["input.txt"],
  });
  assert.deepEqual(resolveReadPath("/tmp/ws/a/../b", roots), {
    ok: false,
    status_code: 403,
    detail: "path is outside allowed read roots",
  });
  assert.deepEqual(resolveReadPath("/tmp/ws", roots), {
    ok: false,
    status_code: 403,
    detail: "path is outside allowed read roots",
  });
  assert.deepEqual(resolveReadPath("", roots), {
    ok: false,
    status_code: 403,
    detail: "path traversal is not allowed",
  });
  assert.deepEqual(resolveReadPath("../x", roots), {
    ok: false,
    status_code: 403,
    detail: "path traversal is not allowed",
  });
  assert.deepEqual(resolveReadPath("a/b", []), {ok: true, root: "", relative: ["a", "b"]});
  assert.deepEqual(resolveReadPath("/tmp/ws2/x", roots), {
    ok: false,
    status_code: 403,
    detail: "path is outside allowed read roots",
  });
  assert.deepEqual(resolveReadPath("//tmp/ws/a", roots), {
    ok: false,
    status_code: 403,
    detail: "path is outside allowed read roots",
  });
  assert.deepEqual(resolveWritePath("proof.txt", "/tmp/ws"), {
    ok: true,
    root: "/tmp/ws",
    relative: ["proof.txt"],
  });
  assert.deepEqual(resolveWritePath("/tmp/ws/sub/proof.txt", "/tmp/ws"), {
    ok: true,
    root: "/tmp/ws",
    relative: ["sub", "proof.txt"],
  });
  assert.deepEqual(resolveWritePath("/tmp/other/x", "/tmp/ws"), {
    ok: false,
    status_code: 403,
    detail: "path is outside writable workspace",
  });
  assert.deepEqual(resolveWritePath("/tmp/ws", "/tmp/ws"), {
    ok: false,
    status_code: 403,
    detail: "path traversal is not allowed",
  });
  assert.deepEqual(resolveWritePath("a/../b", "/tmp/ws"), {
    ok: false,
    status_code: 403,
    detail: "path traversal is not allowed",
  });
});

test("file prepare validates path, size, and returns path plans", () => {
  assert.deepEqual(fileReadPrepare({path: "", roots: ["/tmp/ws"]}), {
    ok: false,
    status_code: 400,
    detail: "file.read requires path",
  });
  assert.deepEqual(fileReadPrepare({path: "x", roots: ["/tmp/ws"]}), {
    ok: true,
    root: "/tmp/ws",
    relative: ["x"],
  });
  assert.deepEqual(fileWritePrepare({
    path: "",
    content_bytes: 1,
    max_bytes: 5,
    workspace: "/tmp/ws",
  }), {ok: false, status_code: 400, detail: "file.write requires path"});
  assert.deepEqual(fileWritePrepare({
    path: "x",
    content_bytes: 6,
    max_bytes: 5,
    workspace: "/tmp/ws",
  }), {ok: false, status_code: 413, detail: "file.write payload too large"});
  assert.deepEqual(fileWritePrepare({
    path: "a/../x",
    content_bytes: 1,
    max_bytes: 5,
    workspace: "/tmp/ws",
  }), {ok: false, status_code: 403, detail: "path traversal is not allowed"});
  assert.deepEqual(fileWritePrepare({
    path: "/tmp/ws/x",
    content_bytes: 5,
    max_bytes: 5,
    workspace: "/tmp/ws",
  }), {ok: true, root: "/tmp/ws", relative: ["x"], bytes_written: 5});
});

test("adapter names reject missing, reserved, and duplicate names", () => {
  validateAdapterNames(["network.lookup", "process.run"]);
  for (const names of [[null], [""], [1 as unknown as string], ["file.read"], ["file.write"], [
    "network.lookup", "network.lookup",
  ]]) {
    assert.throws(() => validateAdapterNames(names), PyValueError);
  }
});

test("tool precheck and denial plan policy, adapter id, and duplicate cases", () => {
  const denied = toolPrecheck({
    tool: "shell.exec",
    tool_call_id: "call-1",
    policy_allowed: false,
    is_adapter: false,
  });
  assert.equal(denied.ok, false);
  if (!denied.ok) {
    assert.equal(denied.status_code, 403);
    assert.equal(denied.detail, "tool denied: shell.exec");
    assert.deepEqual(denied.event, {
      type: "tool.denied",
      data: {tool: "shell.exec", tool_call_id: "call-1"},
    });
  }
  const noPolicyId = toolPrecheck({
    tool: "file.read",
    tool_call_id: null,
    policy_allowed: false,
    is_adapter: false,
  });
  assert.equal(noPolicyId.ok, false);
  const missingAdapterId = toolPrecheck({
    tool: "process.run",
    tool_call_id: null,
    policy_allowed: true,
    is_adapter: true,
  });
  assert.equal(missingAdapterId.ok, false);
  if (!missingAdapterId.ok) {
    assert.equal(missingAdapterId.status_code, 400);
    assert.deepEqual(missingAdapterId.event.data, {
      tool: "process.run",
      failure_class: "tool_call_id_required",
    });
  }
  const provided = toolPrecheck({
    tool: "process.run",
    tool_call_id: "call-once",
    policy_allowed: true,
    is_adapter: true,
  });
  assert.deepEqual(provided, {
    ok: true,
    call_id: "call-once",
    start_event: {type: "tool.call", data: {tool: "process.run", tool_call_id: "call-once"}},
  });
  const generated = toolPrecheck({
    tool: "file.read",
    tool_call_id: null,
    policy_allowed: true,
    is_adapter: false,
  });
  assert.equal(generated.ok, true);
  if (generated.ok) {
    assert.match(generated.call_id, /^tool_[0-9a-f]{32}$/);
    assert.equal(generated.start_event.data["tool_call_id"], generated.call_id);
  }
  assert.deepEqual(toolDenial({
    reason: "duplicate_tool_call_id",
    tool: "file.read",
    call_id: "call-1",
  }), {
    ok: false,
    event: {
      type: "tool.denied",
      data: {
        tool: "file.read",
        tool_call_id: "call-1",
        failure_class: "duplicate_tool_call_id",
      },
    },
    status_code: 409,
    detail: "tool call ID was already used",
  });
  assert.throws(
    () => toolDenial({reason: "other", tool: "x", call_id: "c"}),
    PyValueError,
  );
});

test("tool failure plans encode every failure class", () => {
  const input = {tool: "t", call_id: "c", elapsed_ms: 7, error_type: "OSError", status_code: 418};
  const expected: Record<string, [string, string, number | null, string | null]> = {
    cancelled: ["unknown", "cancelled", null, null],
    http_error: ["failed", "tool_http_error", null, null],
    adapter_denied: ["failed", "adapter_denied", 403, "tool adapter denied the request"],
    invalid_tool_arguments: ["failed", "invalid_tool_arguments", 400, "tool arguments are invalid"],
    filesystem_error: ["failed", "OSError", 400, "filesystem tool failed"],
    adapter_failure: ["unknown", "OSError", 502, "tool adapter failed"],
    output_not_serializable: [
      "unknown", "output_not_serializable", 500, "tool returned non-JSON output",
    ],
    output_limit: ["unknown", "output_limit", 413, "tool output exceeds configured limit"],
    evidence_ref_limit: [
      "unknown", "evidence_ref_limit", 413, "too many tool evidence references",
    ],
  };
  for (const [kind, [executionStatus, failureClass, status, detail]] of Object.entries(expected)) {
    const plan = toolFailure(kind, input);
    assert.equal(plan.event.type, "tool.result");
    assert.equal(plan.event.data["execution_status"], executionStatus);
    assert.equal(plan.event.data["failure_class"], failureClass);
    assert.equal(plan.event.data["duration_ms"], 7);
    assert.equal(plan.event.data["tool"], "t");
    assert.equal(plan.event.data["tool_call_id"], "c");
    assert.equal(plan.status_code, status);
    assert.equal(plan.detail, detail);
  }
  const noType = toolFailure("filesystem_error", {tool: "t", call_id: "c", elapsed_ms: 1});
  assert.equal(noType.event.data["failure_class"], "");
  const http = toolFailure("http_error", {...input, status_code: 429});
  assert.equal(http.event.data["status_code"], 429);
  assert.throws(() => toolFailure("unknown", input), PyValueError);
});

test("tool success validates output and evidence limits and builds result events", () => {
  const refs = [{evidence_id: "x", sha256: "a".repeat(64), trust: "untrusted"}];
  const ok = toolSuccess({
    tool: "file.read",
    call_id: "c",
    elapsed_ms: 3,
    result_bytes: 4,
    max_output_bytes: 10,
    evidence_refs: refs,
    metadata: {adapter: "x"},
  });
  assert.equal(ok.ok, true);
  if (ok.ok) {
    assert.equal(ok.event.type, "tool.result");
    assert.equal(ok.event.data["execution_status"], "succeeded");
    assert.deepEqual(ok.event.data["evidence_refs"], refs);
    assert.deepEqual(ok.execution, {status: "succeeded", duration_ms: 3, metadata: {adapter: "x"}});
  }
  const tooLarge = toolSuccess({
    tool: "file.read",
    call_id: "c",
    elapsed_ms: 3,
    result_bytes: 11,
    max_output_bytes: 10,
    evidence_refs: [],
    metadata: {},
  });
  assert.equal(tooLarge.ok, false);
  if (!tooLarge.ok) {
    assert.equal(tooLarge.status_code, 413);
    assert.equal(tooLarge.event.data["failure_class"], "output_limit");
  }
  const tooMany = toolSuccess({
    tool: "file.read",
    call_id: "c",
    elapsed_ms: 3,
    result_bytes: 1,
    max_output_bytes: 10,
    evidence_refs: Array.from({length: 101}, () => ({})),
    metadata: {},
  });
  assert.equal(tooMany.ok, false);
  if (!tooMany.ok) {
    assert.equal(tooMany.status_code, 413);
    assert.equal(tooMany.event.data["failure_class"], "evidence_ref_limit");
  }
});

test("gateway RPC dispatches all operations and encodes errors", () => {
  const engine = new RpcEngine();
  const call = (op: string, args: unknown): any => engine.handle(op, args);
  assert.deepEqual(call("ping", {}), {ok: true});
  assert.equal(call("pricing_cost", {
    input_tokens: 1,
    output_tokens: 2,
    pricing: {input: 1, output: 1},
  }), 3 / 1_000_000);
  assert.deepEqual(call("usage_values", {usage: {prompt_tokens: 1}}), [1, 0, 1]);
  assert.equal(call("usage_event", {
    model: "m",
    usage: {prompt_tokens: 1},
    pricing: {input: 0, output: 0},
  }).type, "model.usage");
  assert.equal(call("usage_missing", {model: "m", stream: false}).type, "model.usage_missing");
  assert.deepEqual(call("stream_usage", {line: 'data: {"usage":{"a":1}}'}), {a: 1});
  assert.equal(call("stream_chunk", {buffered: "", chunk: "x", model: "m"}).buffered, "x");
  assert.deepEqual(call("stream_flush", {buffered: "", model: "m"}), {
    events: [],
    saw_usage: false,
  });
  assert.equal(
    call("stream_finalize", {model: "m", status_code: 200, complete: true, usage_seen: true})[0].type,
    "model.response",
  );
  assert.equal(call("upstream_url", {base: "b", path: "/v1/x"}), "b/v1/x");
  assert.deepEqual(call("stream_options", {options: {a: 1}}), {a: 1, include_usage: true});
  assert.equal(call("model_request", {model: "m", stream: false}).type, "model.request");
  assert.equal(call("upstream_headers", {api_key: "k"})["authorization"], "Bearer k");
  assert.equal(call("connect_retry", {model: "m"}).delay, 0.25);
  assert.equal(call("upstream_error", {
    model: "m",
    stage: "request",
    error_type: "E",
    status_code: 502,
  }).event.type, "model.upstream_error");
  assert.equal(call("model_response", {model: "m", status_code: 200}).type, "model.response");
  assert.deepEqual(call("non_json_error", {}), nonJsonError());
  assert.equal(call("resolve_read_path", {path: "a", roots: ["/w"]}).ok, true);
  assert.equal(call("resolve_write_path", {path: "a", workspace: "/w"}).ok, true);
  assert.equal(call("file_read_prepare", {path: "a", roots: ["/w"]}).ok, true);
  assert.equal(call("file_write_prepare", {
    path: "a",
    content_bytes: 1,
    max_bytes: 2,
    workspace: "/w",
  }).ok, true);
  assert.equal(call("validate_adapters", {names: ["x"]}), null);
  assert.equal(call("tool_precheck", {
    tool: "file.read",
    tool_call_id: "c",
    policy_allowed: true,
    is_adapter: false,
  }).ok, true);
  assert.equal(call("tool_denial", {
    reason: "duplicate_tool_call_id",
    tool: "file.read",
    call_id: "c",
  }).status_code, 409);
  assert.equal(call("tool_failure", {
    kind: "cancelled",
    tool: "t",
    call_id: "c",
    elapsed_ms: 1,
  }).event.type, "tool.result");
  assert.equal(call("tool_success", {
    tool: "t",
    call_id: "c",
    elapsed_ms: 1,
    result_bytes: 1,
    max_output_bytes: 2,
    evidence_refs: [],
    metadata: {},
  }).ok, true);

  // Call every operation with null args to exercise the default/fallback branches.
  for (const op of [
    "pricing_cost", "usage_values", "usage_event", "usage_missing", "stream_usage",
    "stream_chunk", "stream_flush", "stream_finalize", "upstream_url", "stream_options",
    "model_request", "upstream_headers", "connect_retry", "upstream_error", "model_response",
    "non_json_error", "resolve_read_path", "resolve_write_path", "file_read_prepare",
    "file_write_prepare", "validate_adapters", "tool_precheck", "tool_success",
  ]) {
    call(op, null);
  }
  for (const op of ["tool_denial", "tool_failure"]) {
    assert.throws(() => call(op, null), PyValueError);
  }
  assert.throws(() => call("validate_adapters", {names: ["file.read"]}), PyValueError);
  assert.equal(call("tool_denial", {
    reason: "duplicate_tool_call_id",
    tool: "t",
    call_id: "c",
  }).status_code, 409);
  assert.throws(() => call("bogus", {}), /unknown operation/);
  assert.deepEqual(encodeError(new Error("plain")), {name: "Error", message: "plain"});
  assert.deepEqual(encodeError("text"), {name: "Error", message: "text"});
});
