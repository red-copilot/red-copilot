import assert from "node:assert/strict";
import {test} from "node:test";
import {
  adapterContainerPlan,
  agentEventError,
  assembleInitialPrompt,
  checkpointPlan,
  classifyRpcLine,
  containerName,
  crashEvent,
  deadlineDecision,
  finishPlan,
  formatObservation,
  gatewayLineResult,
  initialCommands,
  inspectDecision,
  lineEvents,
  logCapturePlan,
  observePlan,
  parseGatewayLine,
  processAgentEvents,
  pySplitlinesKeepEnds,
  RESUME_PROMPT_PREFIX,
  resultTraceData,
  sessionIdentity,
  sha256Hex,
  startPlan,
  telemetryErrorReason,
  uuidHex,
  validateAdapterSpec,
} from "../../src/harness/pi_container/logic.mts";
import type {StartPlanInput} from "../../src/harness/pi_container/logic.mts";
import {AgentError} from "../../src/harness/pi_container/util.mts";

function throwsAgent(message: RegExp, action: () => unknown): void {
  assert.throws(action, (error: unknown) => {
    assert.ok(error instanceof AgentError);
    assert.match(error.message, message);
    return true;
  });
}

function startInput(overrides: Partial<StartPlanInput> = {}): StartPlanInput {
  return {
    container_name: "harness_pi_test",
    network_profile: "unrestricted",
    network: "environment",
    environment_network: "task-network",
    gateway_enabled: false,
    gateway_url: null,
    gateway_token: null,
    enforced_primary: null,
    agent_id: "agent-1",
    image: "image:tag",
    runtime: "runc",
    model: "model-1",
    provider: "provider-1",
    thinking: "medium",
    tools: ["bash"],
    environment_project: "project-1",
    seed: 7,
    resume_session_id: null,
    shared_findings_dir: null,
    resume_timeout: 15,
    fresh_timeout: 1,
    ...overrides,
  };
}

test("container names and hashes are stable", () => {
  const name = containerName("/tmp/run-one");
  assert.match(name, /^harness_pi_[0-9a-f]{24}$/);
  assert.equal(name, containerName("/tmp/run-one"));
  assert.notEqual(name, containerName("/tmp/run-two"));
  assert.equal(
    sha256Hex("hello"),
    "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824",
  );
  assert.match(uuidHex(), /^[0-9a-f]{32}$/);
});

test("prompt and observation formatting match the Python contract", () => {
  assert.equal(
    formatObservation("solver.hint", {z: 1, a: "é", ok: true}),
    'Harness feedback (solver.hint): {"a": "é", "ok": true, "z": 1}',
  );
  assert.equal(assembleInitialPrompt({prompt: "BASE", resume: false, pending: []}), "BASE");
  assert.equal(
    assembleInitialPrompt({
      prompt: "BASE",
      resume: true,
      pending: [{type: "solver.hint", data: {b: 1, a: 2}}],
    }),
    `${RESUME_PROMPT_PREFIX}BASE\n\nHarness state before the first model turn:\n` +
      'Harness feedback (solver.hint): {"a": 2, "b": 1}',
  );
  assert.equal(
    assembleInitialPrompt({
      prompt: "BASE",
      resume: false,
      pending: [
        {type: "solver.hint", data: {a: 1}},
        {type: "benchmark.feedback", data: {accepted: false}},
      ],
    }),
    "BASE\n\nHarness state before the first model turn:\n" +
      'Harness feedback (solver.hint): {"a": 1}\n' +
      "Harness feedback (benchmark.feedback): {\"accepted\": false}",
  );
});

test("inspect decisions classify absent, running, stopped and malformed containers", () => {
  assert.equal(
    inspectDecision({mode: "resume", returncode: 1, stdout: "", stderr: "No such object: x"}),
    "absent",
  );
  assert.equal(
    inspectDecision({mode: "clear", returncode: 1, stdout: "", stderr: "No such container"}),
    "absent",
  );
  throwsAgent(
    /cannot inspect prior Pi container: boom/,
    () => inspectDecision({mode: "resume", returncode: 1, stdout: "", stderr: " boom \n"}),
  );
  throwsAgent(
    /still running/,
    () => inspectDecision({mode: "resume", returncode: 0, stdout: " True \n", stderr: ""}),
  );
  assert.equal(
    inspectDecision({mode: "resume", returncode: 0, stdout: "false", stderr: ""}),
    "remove",
  );
  assert.equal(
    inspectDecision({mode: "clear", returncode: 0, stdout: "true", stderr: ""}),
    "remove",
  );
  assert.equal(
    inspectDecision({mode: "clear", returncode: 0, stdout: "maybe", stderr: ""}),
    "keep",
  );
  throwsAgent(
    /unknown container inspect mode/,
    () => inspectDecision({mode: "other", returncode: 0, stdout: "false", stderr: ""}),
  );
});

test("start plan derives networks, gateways, trace data and command inputs", () => {
  const base = startPlan(startInput());
  assert.equal(base.primary_network, "task-network");
  assert.equal(base.host_gateway, false);
  assert.equal(base.gateway_url, null);
  assert.deepEqual(base.start_argv, ["docker", "start", "-ai", "harness_pi_test"]);
  assert.deepEqual(base.workspace_files, [
    ["events.jsonl", "wb"],
    ["agent.stdout.log", "wb"],
    ["agent.stderr.log", "wb"],
    ["agent.feedback.jsonl", "ab"],
    ["agent.control.jsonl", "ab"],
  ]);
  assert.deepEqual(base.directories, ["pi-sessions", "home"]);
  assert.deepEqual(base.handshake, {timeout: 1, required: false});
  assert.deepEqual(base.container_command, {
    container_name: "harness_pi_test",
    network: "task-network",
    environment_project: "project-1",
    seed: 7,
    gateway_url: null,
    gateway_token: null,
    host_gateway: false,
    agent_session_id: null,
    shared_findings_dir: null,
  });
  assert.deepEqual(base.trace_data, {
    agent_id: "agent-1",
    type: "pi",
    execution: "docker",
    image: "image:tag",
    network: "task-network",
    target_network: "task-network",
    runtime: "runc",
    model: "model-1",
    provider: "provider-1",
    thinking: "medium",
    tools: ["bash"],
    pi_protocol: "rpc",
  });

  const gateway = startPlan(startInput({
    network: "host",
    gateway_enabled: true,
    gateway_url: "http://host.docker.internal:8765",
    gateway_token: "token",
    resume_session_id: "session-1",
    shared_findings_dir: "/shared",
    resume_timeout: 30,
  }));
  assert.equal(gateway.primary_network, "host");
  assert.equal(gateway.gateway_url, "http://127.0.0.1:8765");
  assert.equal(gateway.host_gateway, false);
  assert.equal(gateway.trace_data["provider"], "harness");
  assert.deepEqual(gateway.handshake, {timeout: 30, required: true});
  assert.equal(gateway.container_command["gateway_token"], "token");
  assert.equal(gateway.container_command["agent_session_id"], "session-1");
  assert.equal(gateway.container_command["shared_findings_dir"], "/shared");

  const gatewayHostNullUrl = startPlan(startInput({
    network: "host",
    gateway_enabled: true,
    gateway_url: null,
  }));
  assert.equal(gatewayHostNullUrl.gateway_url, null);

  const hostNoGateway = startPlan(startInput({network: "host"}));
  assert.equal(hostNoGateway.primary_network, "host");
  assert.equal(hostNoGateway.host_gateway, false);

  const enforced = startPlan(startInput({
    enforced_primary: "abcdef",
    gateway_enabled: true,
    gateway_url: "http://host.docker.internal:8765",
  }));
  assert.equal(enforced.primary_network, "abcdef");
  assert.equal(enforced.host_gateway, true);
  assert.equal(enforced.gateway_url, "http://host.docker.internal:8765");

  const offline = startPlan(startInput({network_profile: "offline"}));
  assert.equal(offline.primary_network, "none");

  const environmentFallback = startPlan(startInput({environment_network: ""}));
  assert.equal(environmentFallback.primary_network, "bridge");
  assert.equal(startPlan(startInput({environment_network: null})).primary_network, "bridge");

  const noneNetwork = startPlan(startInput({network: "none"}));
  assert.equal(noneNetwork.primary_network, "none");

  throwsAgent(
    /offline networking is incompatible/,
    () => startPlan(startInput({network: "none", gateway_enabled: true})),
  );
  throwsAgent(
    /offline networking is incompatible/,
    () => startPlan(startInput({network_profile: "offline", gateway_enabled: true})),
  );
});

test("session identity validates JSON, ids and requested resumes", () => {
  assert.equal(sessionIdentity({line: "not json", requested_id: null}), null);
  assert.equal(sessionIdentity({line: "[]", requested_id: null}), null);
  assert.equal(sessionIdentity({line: '{"type":"other"}', requested_id: null}), null);
  assert.equal(
    sessionIdentity({line: '{"type":"session","id":"abc-1"}', requested_id: null}),
    "abc-1",
  );
  assert.equal(
    sessionIdentity({line: '{"type":"session","id":"abc-1"}', requested_id: "abc-1"}),
    "abc-1",
  );
  throwsAgent(
    /did not restore/,
    () => sessionIdentity({line: '{"type":"session","id":"new"}', requested_id: "old"}),
  );
  for (const line of [
    '{"type":"session"}',
    '{"type":"session","id":7}',
    '{"type":"session","id":"../unsafe"}',
    '{"type":"session","id":""}',
    `{"type":"session","id":"${"a".repeat(129)}"}`,
    '{"type":"session","id":"abc\\n"}',
  ]) {
    throwsAgent(/invalid session ID/, () => sessionIdentity({line, requested_id: null}));
  }
});

test("RPC line classification covers responses, sessions and error types", () => {
  assert.deepEqual(classifyRpcLine("not json"), {
    kind: "other", error: null, session_id: null,
  });
  assert.deepEqual(classifyRpcLine("[]"), {
    kind: "other", error: null, session_id: null,
  });
  assert.deepEqual(classifyRpcLine('{"type":"other"}'), {
    kind: "other", error: null, session_id: null,
  });
  assert.deepEqual(classifyRpcLine('{"type":"response","success":true}'), {
    kind: "response", error: null, session_id: null,
  });
  assert.deepEqual(classifyRpcLine('{"type":"response"}'), {
    kind: "response", error: null, session_id: null,
  });
  const error = classifyRpcLine(
    '{"type":"response","success":false,"id":"command-1","error":"boom"}',
  );
  assert.equal(error.kind, "response");
  assert.equal(error.session_id, null);
  assert.deepEqual(error.error, {
    source: "pi.rpc",
    command_id_sha256: sha256Hex("command-1"),
    error_type: "str",
    message: "Pi RPC command failed",
  });
  for (const [value, expected] of [
    ["null", "NoneType"],
    ["true", "bool"],
    ["3", "int"],
    ["1.5", "float"],
    ['"x"', "str"],
    ["[]", "list"],
    ["{}", "dict"],
  ] as const) {
    const classified = classifyRpcLine(
      `{"type":"response","success":false,"id":7,"error":${value}}`,
    );
    assert.equal(classified.error?.["command_id_sha256"], null);
    assert.equal(classified.error?.["error_type"], expected);
  }
  const missingError = classifyRpcLine('{"type":"response","success":false}');
  assert.equal(missingError.error?.["error_type"], "NoneType");

  assert.deepEqual(classifyRpcLine('{"type":"session","id":"s1"}'), {
    kind: "session", error: null, session_id: "s1",
  });
  assert.deepEqual(classifyRpcLine('{"type":"session","id":""}'), {
    kind: "session", error: null, session_id: null,
  });
  assert.deepEqual(classifyRpcLine(`{"type":"session","id":"${"a".repeat(257)}"}`), {
    kind: "session", error: null, session_id: null,
  });
  assert.deepEqual(classifyRpcLine('{"type":"session","id":5}'), {
    kind: "session", error: null, session_id: null,
  });
  assert.deepEqual(classifyRpcLine(`{"type":"session","id":"${"a".repeat(256)}"}`), {
    kind: "session", error: null, session_id: "a".repeat(256),
  });
});

test("line events wrap responses and normalized events with ids", () => {
  assert.deepEqual(lineEvents({
    line: '{"type":"response","success":true}',
    normalized: [["ignored", {}]],
    rpc_epoch: "e",
    rpc_line: 2,
  }), {session_id: null, events: []});
  const failed = lineEvents({
    line: '{"type":"response","success":false,"id":"c","error":"x"}',
    normalized: [["ignored", {}]],
    rpc_epoch: "e",
    rpc_line: 3,
  });
  assert.equal(failed.session_id, null);
  assert.equal(failed.events.length, 1);
  assert.deepEqual(failed.events[0], {
    type: "agent.telemetry_error",
    data: {
      source: "pi.rpc",
      command_id_sha256: sha256Hex("c"),
      error_type: "str",
      message: "Pi RPC command failed",
    },
    event_id: "pi-rpc:e:3:0",
  });
  const session = lineEvents({
    line: '{"type":"session","id":"s1"}',
    normalized: [["pi.session", {session_id: "s1"}], ["tool.call", {tool: "bash"}]],
    rpc_epoch: "e",
    rpc_line: 4,
  });
  assert.equal(session.session_id, "s1");
  assert.deepEqual(session.events, [
    {type: "pi.session", data: {session_id: "s1"}, event_id: "pi-rpc:e:4:0"},
    {type: "tool.call", data: {tool: "bash"}, event_id: "pi-rpc:e:4:1"},
  ]);
  const other = lineEvents({
    line: '{"type":"message_start"}',
    normalized: [["model.request", {}]],
    rpc_epoch: "e",
    rpc_line: 5,
  });
  assert.equal(other.session_id, null);
  assert.match(crashEvent({returncode: -9, rpc_epoch: "e", rpc_line: 6})["event_id"] as string, /crash$/);
  assert.deepEqual(crashEvent({returncode: null, rpc_epoch: "e", rpc_line: 6})["data"], {
    returncode: null,
  });
});

test("deadline decisions distinguish wall and usage stops", () => {
  assert.deepEqual(
    deadlineDecision({
      wall_time: 100, grace_seconds: 10, started: 0, now: 1,
      usage_remaining: null, usage_dimension: null,
    }),
    {remaining: 109, stop: null},
  );
  assert.deepEqual(
    deadlineDecision({
      wall_time: 100, grace_seconds: 10, started: 0, now: 1,
      usage_remaining: 4, usage_dimension: "max_tokens",
    }),
    {remaining: 4, stop: null},
  );
  assert.deepEqual(
    deadlineDecision({
      wall_time: 100, grace_seconds: 10, started: 0, now: 200,
      usage_remaining: null, usage_dimension: null,
    }),
    {
      remaining: -90,
      stop: {kind: "wall", trace_data: {budget: "wall_time", limit: 100, grace_seconds: 10}},
    },
  );
  assert.deepEqual(
    deadlineDecision({
      wall_time: 100, grace_seconds: 10, started: 0, now: 105,
      usage_remaining: -2, usage_dimension: "max_tokens",
    }),
    {remaining: -2, stop: {kind: "usage", dimension: "max_tokens"}},
  );
  assert.deepEqual(
    deadlineDecision({
      wall_time: 100, grace_seconds: 10, started: 0, now: 105,
      usage_remaining: -5, usage_dimension: "max_tokens",
    }),
    {remaining: -5, stop: {kind: "usage", dimension: "max_tokens"}},
  );
  assert.deepEqual(
    deadlineDecision({
      wall_time: 100, grace_seconds: 10, started: 0, now: 115,
      usage_remaining: -1, usage_dimension: "max_tokens",
    }),
    {
      remaining: -5,
      stop: {kind: "wall", trace_data: {budget: "wall_time", limit: 100, grace_seconds: 10}},
    },
  );
});

test("commands encode launch and observe steering decisions", () => {
  const commands = initialCommands({prompt: "hello"});
  assert.equal(commands.length, 2);
  assert.match(commands[0]?.["id"] as string, /^harness-steering-mode-[0-9a-f]{32}$/);
  assert.equal(commands[0]?.["type"], "set_steering_mode");
  assert.equal(commands[0]?.["mode"], "all");
  assert.match(commands[1]?.["id"] as string, /^harness-prompt-[0-9a-f]{32}$/);
  assert.equal(commands[1]?.["type"], "prompt");
  assert.equal(commands[1]?.["message"], "hello");

  const steerTypes = ["solver.hint", "benchmark.feedback"];
  assert.deepEqual(observePlan({
    observation_type: "solver.hint", data: {}, settled: false,
    prompt_sent: false, closed: false, steer_types: steerTypes,
  }), {action: "pending"});
  assert.deepEqual(observePlan({
    observation_type: "other", data: {}, settled: false,
    prompt_sent: true, closed: false, steer_types: steerTypes,
  }), {action: "ignore"});
  assert.deepEqual(observePlan({
    observation_type: "solver.hint", data: {}, settled: false,
    prompt_sent: true, closed: true, steer_types: steerTypes,
  }), {action: "ignore"});
  const steer = observePlan({
    observation_type: "solver.hint", data: {b: 1, a: 2}, settled: false,
    prompt_sent: true, closed: false, steer_types: steerTypes,
  });
  assert.equal(steer.action, "steer");
  assert.match(steer.command?.["id"] as string, /^harness-steer-[0-9a-f]{32}$/);
  assert.equal(steer.command?.["type"], "steer");
  assert.equal(
    steer.command?.["message"],
    'Harness feedback (solver.hint): {"a": 2, "b": 1}',
  );
  const prompt = observePlan({
    observation_type: "benchmark.feedback", data: {accepted: false}, settled: true,
    prompt_sent: true, closed: false, steer_types: steerTypes,
  });
  assert.equal(prompt.action, "steer_prompt");
  assert.equal(prompt.command?.["type"], "prompt");
});

test("python splitlines keeps every recognized line ending", () => {
  assert.deepEqual(pySplitlinesKeepEnds(""), []);
  assert.deepEqual(pySplitlinesKeepEnds("plain"), ["plain"]);
  assert.deepEqual(pySplitlinesKeepEnds("a\nb\r\nc\rd"), ["a\n", "b\r\n", "c\r", "d"]);
  assert.deepEqual(
    pySplitlinesKeepEnds("a\vb\fc\x1cd\x1de\x1ef\x85g\u2028h\u2029i\n"),
    ["a\v", "b\f", "c\x1c", "d\x1d", "e\x1e", "f\x85", "g\u2028", "h\u2029", "i\n"],
  );
});

test("agent event processing buffers partial lines and fails closed per line", () => {
  assert.deepEqual(processAgentEvents({
    chunk: "", remainder: "", line_number: 0, max_line_bytes: 100,
  }), {remainder: "", line_number: 0, events: []});

  const processed = processAgentEvents({
    chunk: [
      '  {"type":"action.intent","data":{"a":1}}  \n',
      "\n",
      '{"data":{"x":1}}\n',
      '{"type":null,"data":[]}\n',
      "not json\n",
      "[1,2]\n",
      '{"type":3}\n',
      "prefixed",
    ].join(""),
    remainder: "",
    line_number: 0,
    max_line_bytes: 200,
  });
  assert.equal(processed.remainder, "prefixed");
  assert.equal(processed.line_number, 6);
  assert.deepEqual(processed.events[0], {
    type: "action.intent",
    data: {a: 1},
    event_id: "agent-event-line:1",
  });
  assert.deepEqual(processed.events[1], {
    type: "unknown",
    data: {x: 1},
    event_id: "agent-event-line:2",
  });
  assert.deepEqual(processed.events[2], {
    type: "None",
    data: {},
    event_id: "agent-event-line:3",
  });
  assert.deepEqual(processed.events[3], {
    type: "agent.telemetry_error",
    data: {source: "agent.event_file", message: "invalid JSON event", line: "not json"},
    event_id: "agent-event-line:4",
  });
  assert.deepEqual(processed.events[4], {
    type: "agent.telemetry_error",
    data: {source: "agent.event_file", message: "event must be a JSON object", line: "[1,2]"},
    event_id: "agent-event-line:5",
  });
  assert.deepEqual(processed.events[5], {
    type: "3",
    data: {},
    event_id: "agent-event-line:6",
  });

  const continued = processAgentEvents({
    chunk: '"data":{"a":1}}\n{"type":"world.observe","data":{}}\n',
    remainder: '{"type":"action.intent",',
    line_number: 2,
    max_line_bytes: 1000,
  });
  assert.equal(continued.remainder, "");
  assert.equal(continued.line_number, 4);
  assert.equal(continued.events[0]?.["type"], "action.intent");
  assert.equal(continued.events[0]?.["event_id"], "agent-event-line:3");
  assert.equal(continued.events[1]?.["type"], "world.observe");
  assert.equal(continued.events[1]?.["event_id"], "agent-event-line:4");

  const crTerminated = processAgentEvents({
    chunk: '{"type":"a"}\r{"type":"b"}\r',
    remainder: "",
    line_number: 0,
    max_line_bytes: 1000,
  });
  assert.equal(crTerminated.remainder, "");
  assert.equal(crTerminated.events.length, 2);
  assert.equal(crTerminated.events[1]?.["type"], "b");

  const unicodeBreakRemainder = processAgentEvents({
    chunk: '{"type":"a"}\u2028',
    remainder: "",
    line_number: 0,
    max_line_bytes: 1000,
  });
  assert.equal(unicodeBreakRemainder.remainder, '{"type":"a"}\u2028');
  assert.deepEqual(unicodeBreakRemainder.events, []);

  const oversizedRemainder = processAgentEvents({
    chunk: "😀".repeat(6),
    remainder: "",
    line_number: 5,
    max_line_bytes: 5,
  });
  assert.equal(oversizedRemainder.remainder, "");
  assert.equal(oversizedRemainder.line_number, 5);
  assert.equal(oversizedRemainder.events[0]?.["event_id"], "agent-event-line:5");
  assert.equal(
    (oversizedRemainder.events[0]?.["data"] as Record<string, unknown>)["message"],
    "line exceeds the event size limit",
  );

  const oversizedLine = processAgentEvents({
    chunk: `${"x".repeat(11)}\n${"y".repeat(10)}\n`,
    remainder: "",
    line_number: 0,
    max_line_bytes: 10,
  });
  assert.equal(oversizedLine.line_number, 2);
  assert.equal(oversizedLine.events.length, 2);
  assert.equal(oversizedLine.events[0]?.["type"], "agent.telemetry_error");
  assert.equal(oversizedLine.events[1]?.["type"], "agent.telemetry_error");

  const snippet = processAgentEvents({
    chunk: `{"${"😀".repeat(250)}\n`,
    remainder: "",
    line_number: 0,
    max_line_bytes: 1000,
  });
  const lineSnippet = (snippet.events[0]?.["data"] as Record<string, unknown>)["line"] as string;
  assert.equal(Array.from(lineSnippet).length, 200);
  assert.match(lineSnippet, /^\{"😀/);
});

test("gateway line parsing validates bytes, JSON and record shapes", () => {
  assert.deepEqual(parseGatewayLine(new Uint8Array([0xff, 0xfe])), {
    action: "invalid",
    reason: "gateway usage log contains malformed JSON",
  });
  assert.deepEqual(parseGatewayLine(new TextEncoder().encode("not json")), {
    action: "invalid",
    reason: "gateway usage log contains malformed JSON",
  });
  assert.deepEqual(parseGatewayLine(new TextEncoder().encode("[]")), {action: "ignore"});
  assert.deepEqual(
    parseGatewayLine(new TextEncoder().encode('{"type":"other"}')),
    {action: "ignore"},
  );
  assert.deepEqual(
    parseGatewayLine(new TextEncoder().encode('{"type":"model.usage_missing","data":1}')),
    {action: "usage_missing", reason: "gateway did not report valid model usage"},
  );
  assert.deepEqual(
    parseGatewayLine(new TextEncoder().encode('{"type":"model.usage","data":[]}')),
    {action: "invalid", reason: "gateway usage record has invalid shape"},
  );
  assert.deepEqual(
    parseGatewayLine(new TextEncoder().encode('{"type":"model.request","data":{}}')),
    {action: "event", event_type: "model.request", data: {}},
  );
  assert.deepEqual(
    parseGatewayLine(new TextEncoder().encode('{"type":"model.usage","data":{"n":1}}')),
    {action: "event", event_type: "model.usage", data: {n: 1}},
  );
  assert.deepEqual(agentEventError(3, "bad", "line"), {
    type: "agent.telemetry_error",
    data: {source: "agent.event_file", message: "bad", line: "line"},
    event_id: "agent-event-line:3",
  });
});

test("accounting, logs, adapter plans and result trace helpers", () => {
  assert.equal(
    telemetryErrorReason("model.usage_missing"),
    "model usage telemetry was missing",
  );
  assert.equal(
    telemetryErrorReason("model.usage"),
    "invalid or negative Pi usage telemetry",
  );
  assert.deepEqual(logCapturePlan({file_size: 0, chunk_length: 5, max_bytes: 10}), {
    write_bytes: 5,
    truncated: false,
  });
  assert.deepEqual(logCapturePlan({file_size: 5, chunk_length: 5, max_bytes: 10}), {
    write_bytes: 5,
    truncated: false,
  });
  assert.deepEqual(logCapturePlan({file_size: 5, chunk_length: 6, max_bytes: 10}), {
    write_bytes: 5,
    truncated: true,
  });
  assert.deepEqual(logCapturePlan({file_size: 20, chunk_length: 1, max_bytes: 10}), {
    write_bytes: 0,
    truncated: true,
  });
  assert.deepEqual(logCapturePlan({file_size: 20, chunk_length: 0, max_bytes: 10}), {
    write_bytes: 0,
    truncated: false,
  });

  assert.equal(validateAdapterSpec({has_pi: true, has_image: true}), null);
  throwsAgent(/pi configuration block/, () =>
    validateAdapterSpec({has_pi: false, has_image: true}));
  throwsAgent(/container image/, () =>
    validateAdapterSpec({has_pi: true, has_image: false}));

  const unrestricted = adapterContainerPlan({
    offline: false,
    network_profile: "unrestricted",
    env_keys: ["B", "A"],
    env_passthrough: ["C", "A"],
    cap_add: ["NET_RAW"],
    image: "image:tag",
    command: ["pi", "--mode", "rpc"],
  });
  assert.equal(unrestricted.extra_env["PI_OFFLINE"], undefined);
  assert.equal(unrestricted.extra_env["HOME"], "/run/harness/home");
  assert.deepEqual(unrestricted.reserved_env_names, ["A", "B", "C"]);
  assert.deepEqual(unrestricted.limits, {
    pids: 512,
    memory: "4g",
    cpus: "4",
    tmpfs: ["/tmp:rw,nosuid,nodev,size=512m", "/var/tmp:rw,nosuid,nodev,size=256m"],
  });
  assert.deepEqual(unrestricted.extra_cap_add, ["NET_RAW"]);
  assert.deepEqual(unrestricted.env_passthrough, ["C", "A"]);
  assert.equal(unrestricted.interactive, true);
  assert.deepEqual(unrestricted.image_command, ["image:tag", "pi", "--mode", "rpc"]);

  assert.equal(
    adapterContainerPlan({
      offline: true, network_profile: "unrestricted", env_keys: [], env_passthrough: [],
      cap_add: [], image: "i", command: [],
    }).extra_env["PI_OFFLINE"],
    "1",
  );
  assert.equal(
    adapterContainerPlan({
      offline: false, network_profile: "target-only", env_keys: [], env_passthrough: [],
      cap_add: [], image: "i", command: [],
    }).extra_env["PI_OFFLINE"],
    "1",
  );

  assert.deepEqual(resultTraceData({
    returncode: 1,
    timed_out: true,
    budget_exceeded: "max_tokens",
    metrics: {total_tokens: 5},
  }), {
    returncode: 1,
    timed_out: true,
    budget_exceeded: "max_tokens",
    metrics: {total_tokens: 5},
    pi_protocol: "rpc",
    containerized: true,
  });
  assert.equal(resultTraceData({
    returncode: 0, timed_out: false, budget_exceeded: null, metrics: {},
  })["budget_exceeded"], null);
});


test("checkpoint, finish and gateway line plans keep the RPC state contract", () => {
  assert.deepEqual(checkpointPlan({
    container_name: "harness_pi_abc",
    rpc_line: 5,
    event_offset: 12,
    feedback_offset: 3,
    session_id: "session-1",
    gateway_event_offset: 7,
  }), {
    id: "pi-rpc-harness_pi_abc-5",
    event_offset: 12,
    feedback_offset: 3,
    session_id: "session-1",
    gateway_event_offset: 7,
  });
  for (const input of [
    {settled: true, timed_out: false, budget_exceeded: null, returncode: 0, rpc_epoch: "e", rpc_line: 1},
    {settled: false, timed_out: true, budget_exceeded: null, returncode: 0, rpc_epoch: "e", rpc_line: 1},
    {settled: false, timed_out: false, budget_exceeded: "max_tokens", returncode: 0, rpc_epoch: "e", rpc_line: 1},
  ]) {
    assert.deepEqual(finishPlan(input), {crashed: false, event: null});
  }
  const crashed = finishPlan({
    settled: false, timed_out: false, budget_exceeded: null, returncode: -9, rpc_epoch: "e", rpc_line: 2,
  });
  assert.equal(crashed.crashed, true);
  assert.equal(crashed.event?.["type"], "agent.session.crashed");
  assert.equal(crashed.event?.["event_id"], "pi-rpc:e:2:crash");

  const event = gatewayLineResult({
    line: new TextEncoder().encode('{"type":"model.usage","data":{"n":1}}'),
    offset: 42,
  });
  assert.deepEqual(event, {
    events: [{type: "model.usage", data: {n: 1}, event_id: "gateway:42"}],
    usage_missing: false,
    reason: null,
  });
  const missing = gatewayLineResult({
    line: new TextEncoder().encode('{"type":"model.usage_missing","data":1}'),
    offset: 0,
  });
  assert.equal(missing.usage_missing, true);
  assert.match(missing.reason ?? "", /did not report valid model usage/);
  const invalid = gatewayLineResult({line: new Uint8Array([0xff]), offset: 0});
  assert.equal(invalid.usage_missing, false);
  assert.match(invalid.reason ?? "", /malformed JSON/);
  const ignored = gatewayLineResult({
    line: new TextEncoder().encode('{"type":"other"}'),
    offset: 0,
  });
  assert.deepEqual(ignored, {events: [], usage_missing: false, reason: null});
});
