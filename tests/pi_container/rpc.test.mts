import assert from "node:assert/strict";
import {Buffer} from "node:buffer";
import {test} from "node:test";
import {encodeLine} from "../../src/harness/pi_container/util.mts";
import {
  containerName,
  formatObservation,
  sha256Hex,
  startPlan,
} from "../../src/harness/pi_container/logic.mts";
import {encodeError, RpcEngine, RpcError} from "../../src/harness/pi_container/rpc.mts";
import type {Fields} from "../../src/harness/pi_container/util.mts";
import {AgentError} from "../../src/harness/pi_container/util.mts";

test("container name, initialize and basic operations dispatch", () => {
  const engine = new RpcEngine();
  assert.deepEqual(engine.handle("ping", {}), {ok: true});
  assert.equal(
    engine.handle("container.name", {resolved_path: "/tmp/run"}),
    containerName("/tmp/run"),
  );
  assert.equal(engine.handle("container.name", null), containerName(""));
  assert.equal(
    engine.handle("observation.format", {
      type: "solver.hint",
      data: {b: 1, a: 2},
    }),
    formatObservation("solver.hint", {b: 1, a: 2}),
  );
  assert.equal(engine.handle("observation.format", null), "Harness feedback (): null");

  const initialized = engine.handle("session.initialize", {
    resolved_run_dir: "/tmp/run",
    gateway_usage_path: "/tmp/gateway.jsonl",
    resume_gateway_event_offset: 12,
    gateway_enabled: true,
  }) as Fields;
  assert.equal(initialized["container_name"], containerName("/tmp/run"));
  assert.equal(initialized["gateway_usage_path"], "/tmp/gateway.jsonl");
  assert.deepEqual(initialized["paths"], {
    event: "events.jsonl",
    agent_event: "agent.events.jsonl",
    feedback: "agent.feedback.jsonl",
    control: "agent.control.jsonl",
    raw: "agent.stdout.log",
    stderr: "agent.stderr.log",
  });
  const fields = initialized["fields"] as Fields;
  assert.equal(fields["_gateway_event_offset"], 12);
  assert.equal(fields["_gateway_enabled"], true);
  assert.equal(fields["_prompt_sent"], false);
  assert.match(fields["_rpc_epoch"] as string, /^[0-9a-f]{32}$/);

  const empty = engine.handle("session.initialize", {
    resolved_run_dir: "/tmp/run",
    gateway_usage_path: "",
    resume_gateway_event_offset: 0,
    gateway_enabled: false,
  }) as Fields;
  assert.equal(empty["gateway_usage_path"], null);
  assert.equal((empty["fields"] as Fields)["_gateway_event_offset"], 0);
  assert.equal((empty["fields"] as Fields)["_gateway_enabled"], false);
  const defaults = engine.handle("session.initialize", null) as Fields;
  assert.equal(defaults["gateway_usage_path"], null);
  assert.equal((defaults["fields"] as Fields)["_gateway_event_offset"], 0);
});

test("prompt and identity RPC operations decode defensive shapes", () => {
  const engine = new RpcEngine();
  const prompt = engine.handle("session.initial_prompt", {
    prompt: "BASE",
    resume: true,
    pending: [
      {type: "solver.hint", data: {a: 1}},
      {type: 7, data: {b: 2}},
      {data: {c: 3}},
      "not-a-record",
    ],
  }) as string;
  assert.match(prompt, /^Continue the existing Pi session/);
  assert.match(prompt, /\n\nBASE\n\nHarness state before the first model turn:/);
  assert.match(prompt, /Harness feedback \(7\): \{"b": 2\}/);
  assert.equal(engine.handle("session.initial_prompt", {
    prompt: "BASE",
    resume: false,
    pending: {},
  }), "BASE");
  const malformed = engine.handle("session.initial_prompt", {
    pending: [null],
  }) as string;
  assert.match(malformed, /Harness feedback \(\): null/);

  assert.equal(engine.handle("session.identity", {
    line: '{"type":"session","id":"s1"}',
    requested_id: "s1",
  }), "s1");
  assert.equal(engine.handle("session.identity", null), null);
  assert.throws(() => engine.handle("session.identity", {
    line: '{"type":"session","id":"bad id"}',
  }), (error: unknown) => error instanceof AgentError);
  assert.throws(() => engine.handle("session.identity", {
    line: '{"type":"session","id":"s1"}',
    requested_id: "s2",
  }), /did not restore/);
});

test("inspect and start plan operations decode modes and nested config", () => {
  const engine = new RpcEngine();
  assert.equal(engine.handle("container.inspect_decision", {
    mode: "resume", returncode: 0, stdout: "false", stderr: "",
  }), "remove");
  assert.equal(engine.handle("container.inspect_decision", {
    mode: "clear", returncode: 1, stdout: "", stderr: "No such object",
  }), "absent");
  assert.equal(engine.handle("container.inspect_decision", {
    mode: "clear", returncode: 0, stdout: "maybe", stderr: "",
  }), "keep");
  assert.throws(() => engine.handle("container.inspect_decision", null), /unknown container inspect mode/);
  assert.throws(() => engine.handle("container.inspect_decision", {
    mode: "other", returncode: 0, stdout: "false", stderr: "",
  }), /unknown container inspect mode/);
  assert.throws(() => engine.handle("container.inspect_decision", {
    mode: "resume", returncode: 1, stdout: "", stderr: "boom",
  }), /cannot inspect prior Pi container/);

  const input = {
    container_name: "harness_pi_x",
    spec: {
      id: "agent",
      image: "image:tag",
      runtime: "runc",
      network: "environment",
      network_profile: "unrestricted",
    },
    pi: {
      model: "m",
      provider: "p",
      thinking: "low",
      tools: ["bash"],
    },
    environment_network: "task-net",
    gateway_enabled: true,
    gateway_url: "http://host.docker.internal:8765",
    gateway_token: "secret-token",
    enforced_primary: null,
    environment_project: "proj",
    seed: 4,
    resume_session_id: "resume-1",
    shared_findings_dir: "/shared",
    resume_timeout: 9,
    fresh_timeout: 2,
  };
  const plan = engine.handle("session.start_plan", input) as Fields;
  assert.equal(plan["primary_network"], "task-net");
  assert.equal(plan["gateway_url"], "http://host.docker.internal:8765");
  assert.equal(plan["host_gateway"], true);
  assert.deepEqual(plan["handshake"], {timeout: 9, required: true});
  const trace = plan["trace_data"] as Fields;
  assert.equal(trace["provider"], "harness");
  assert.equal(trace["tools"] instanceof Array, true);
  const containerCommand = plan["container_command"] as Fields;
  assert.equal(containerCommand["gateway_token"], "secret-token");
  assert.equal(containerCommand["agent_session_id"], "resume-1");
  assert.equal(containerCommand["shared_findings_dir"], "/shared");

  const fallback = engine.handle("session.start_plan", {
    container_name: "c",
    spec: null,
    pi: "bad",
    network: "host",
    gateway_enabled: false,
    gateway_url: "http://host.docker.internal:1",
    resume_timeout: 3,
    fresh_timeout: 1,
  }) as Fields;
  assert.equal(fallback["primary_network"], "none");
  assert.equal(fallback["handshake"] !== null, true);
  assert.deepEqual((fallback["trace_data"] as Fields)["tools"], undefined);
  assert.equal((fallback["container_command"] as Fields)["seed"], 0);

  const defaultPlan = engine.handle("session.start_plan", {}) as Fields;
  assert.deepEqual(
    (defaultPlan["trace_data"] as Fields)["agent_id"],
    startPlan({
      container_name: "", network_profile: "", network: "", environment_network: null,
      gateway_enabled: false, gateway_url: null, gateway_token: null, enforced_primary: null,
      agent_id: "", image: "", runtime: "", model: "", provider: null, thinking: null,
      tools: undefined, environment_project: null, seed: 0, resume_session_id: null,
      shared_findings_dir: null, resume_timeout: 0, fresh_timeout: 0,
    }).trace_data["agent_id"],
  );
});

test("command, classification, deadline and event operations dispatch", () => {
  const engine = new RpcEngine();
  const commands = engine.handle("commands.initial", {prompt: "hi"}) as Fields[];
  assert.equal(commands.length, 2);
  assert.equal(commands[1]?.["message"], "hi");
  assert.equal(engine.handle("commands.initial", null) instanceof Array, true);

  const ignored = engine.handle("commands.observe", {
    observation_type: "other", prompt_sent: true, steer_types: ["solver.hint"],
  }) as Fields;
  assert.equal(ignored["action"], "ignore");
  const steer = engine.handle("commands.observe", {
    observation_type: "solver.hint",
    data: {message: "try"},
    prompt_sent: true,
    steer_types: ["solver.hint"],
  }) as Fields;
  assert.equal(steer["action"], "steer");
  assert.equal((steer["command"] as Fields)["type"], "steer");
  const nonArrayTypes = engine.handle("commands.observe", {
    observation_type: "solver.hint", prompt_sent: true, steer_types: "bad",
  }) as Fields;
  assert.equal(nonArrayTypes["action"], "ignore");
  const pending = engine.handle("commands.observe", null) as Fields;
  assert.equal(pending["action"], "pending");

  assert.equal(
    (engine.handle("rpc.classify_line", {line: '{"type":"session","id":"s"}'}) as Fields)["kind"],
    "session",
  );
  assert.equal(
    (engine.handle("rpc.classify_line", null) as Fields)["kind"],
    "other",
  );
  const crash = engine.handle("rpc.crash_event", {
    returncode: null, rpc_epoch: "e", rpc_line: 2,
  }) as Fields;
  assert.equal(crash["type"], "agent.session.crashed");
  assert.deepEqual(crash["data"], {returncode: null});
  assert.equal(
    (engine.handle("rpc.crash_event", null) as Fields)["event_id"],
    "pi-rpc::0:crash",
  );

  const line = engine.handle("rpc.line_events", {
    line: '{"type":"session","id":"s"}',
    normalized: [
      ["pi.session", {session_id: "s"}],
      ["tool.call", {tool: "bash"}],
      ["pi.session", {session_id: "s"}],
    ],
    rpc_epoch: "e",
    rpc_line: 3,
  }) as Fields;
  assert.equal(line["session_id"], "s");
  assert.equal((line["events"] as Fields[]).length, 3);
  const malformedNormalized = engine.handle("rpc.line_events", {
    line: "not-json",
    normalized: [null, ["x"]],
    rpc_epoch: "e",
    rpc_line: 4,
  }) as Fields;
  assert.equal(malformedNormalized["session_id"], null);
  assert.deepEqual(
    (malformedNormalized["events"] as Fields[]).map((event) => [event["type"], event["data"]]),
    [["", null], ["x", null]],
  );
  const noNormalized = engine.handle("rpc.line_events", {}) as Fields;
  assert.deepEqual(noNormalized["events"], []);

  const deadline = engine.handle("rpc.deadline", {
    wall_time: 10,
    grace_seconds: 5,
    started: 0,
    now: 1,
    usage_remaining: null,
    usage_dimension: null,
  }) as Fields;
  assert.equal(deadline["remaining"], 14);
  assert.equal(deadline["stop"], null);
  const wallStop = engine.handle("rpc.deadline", {
    wall_time: 10, grace_seconds: 5, started: 0, now: 100,
  }) as Fields;
  assert.deepEqual((wallStop["stop"] as Fields)["kind"], "wall");
  const usageStop = engine.handle("rpc.deadline", {
    wall_time: 10, grace_seconds: 5, started: 0, now: 12,
    usage_remaining: -1, usage_dimension: "max_tokens",
  }) as Fields;
  assert.deepEqual(usageStop["stop"], {kind: "usage", dimension: "max_tokens"});
  assert.equal((engine.handle("rpc.deadline", null) as Fields)["remaining"], 0);

  const processed = engine.handle("agent_events.process", {
    chunk: '{"type":"x"}\n',
    remainder: "",
    line_number: 0,
    max_line_bytes: 100,
  }) as Fields;
  assert.equal((processed["events"] as Fields[])[0]?.["type"], "x");
  assert.equal(engine.handle("agent_events.error_event", {
    line_number: 1, message: "bad", line: "x",
  }) instanceof Object, true);
  const defaultError = engine.handle("agent_events.error_event", null) as Fields;
  assert.equal(defaultError["event_id"], "agent-event-line:0");
});

test("gateway, accounting, log, adapter and encoding operations dispatch", () => {
  const engine = new RpcEngine();
  const gateway = engine.handle("gateway.parse_line", {
    line_b64: Buffer.from('{"type":"model.request","data":{}}\n').toString("base64"),
  }) as Fields;
  assert.equal(gateway["action"], "event");
  assert.equal(gateway["event_type"], "model.request");
  const badGateway = engine.handle("gateway.parse_line", {
    line_b64: Buffer.from([0xff]).toString("base64"),
  }) as Fields;
  assert.equal(badGateway["action"], "invalid");
  assert.equal((engine.handle("gateway.parse_line", null) as Fields)["action"], "invalid");

  assert.equal(
    engine.handle("account.telemetry_reason", {event_type: "model.usage_missing"}),
    "model usage telemetry was missing",
  );
  assert.equal(engine.handle("account.telemetry_reason", null), "invalid or negative Pi usage telemetry");

  assert.deepEqual(engine.handle("log.capture_plan", {
    file_size: 2, chunk_length: 3, max_bytes: 5,
  }), {write_bytes: 3, truncated: false});
  assert.deepEqual(engine.handle("log.capture_plan", {
    file_size: 5, chunk_length: 1, max_bytes: 5,
  }), {write_bytes: 0, truncated: true});
  assert.deepEqual(engine.handle("log.capture_plan", null), {
    write_bytes: 0, truncated: false,
  });

  assert.equal(engine.handle("adapter.validate_spec", {
    has_pi: true, has_image: true,
  }), null);
  assert.throws(() => engine.handle("adapter.validate_spec", {has_pi: false}), AgentError);
  assert.throws(() => engine.handle("adapter.validate_spec", {
    has_pi: true, has_image: false,
  }), AgentError);

  const plan = engine.handle("adapter.container_plan", {
    offline: false,
    network_profile: "unrestricted",
    env_keys: ["B", "A"],
    env_passthrough: ["C", "A"],
    cap_add: ["NET_RAW"],
    image: "img",
    command: ["pi"],
  }) as Fields;
  assert.deepEqual(plan["image_command"], ["img", "pi"]);
  assert.deepEqual(plan["reserved_env_names"], ["A", "B", "C"]);
  const malformedPlan = engine.handle("adapter.container_plan", null) as Fields;
  assert.deepEqual(malformedPlan["reserved_env_names"], []);
  assert.deepEqual(malformedPlan["image_command"], [""]);

  const trace = engine.handle("result.trace_data", {
    returncode: 4,
    timed_out: true,
    budget_exceeded: "max_tokens",
    metrics: {total_tokens: 3},
  }) as Fields;
  assert.equal(trace["returncode"], 4);
  assert.deepEqual(trace["metrics"], {total_tokens: 3});
  const defaultTrace = engine.handle("result.trace_data", null) as Fields;
  assert.deepEqual(defaultTrace["metrics"], {});
  assert.equal(defaultTrace["budget_exceeded"], null);

  assert.equal(
    engine.handle("json.encode_line", {value: {a: 1}}),
    encodeLine({a: 1}),
  );
  assert.equal(engine.handle("json.encode_line", null), "null\n");

  assert.throws(() => engine.handle("bogus", {}), (error: unknown) => {
    assert.ok(error instanceof RpcError);
    assert.equal(error.errorName, "ValueError");
    assert.match(error.message, /unknown operation/);
    return true;
  });
});

test("checkpoint, finish and gateway consume operations dispatch", () => {
  const engine = new RpcEngine();
  const checkpoint = engine.handle("checkpoint.plan", {
    container_name: "harness_pi_x",
    rpc_line: 3,
    event_offset: 9,
    feedback_offset: 2,
    session_id: "s1",
    gateway_event_offset: 4,
  }) as Fields;
  assert.deepEqual(checkpoint, {
    id: "pi-rpc-harness_pi_x-3",
    event_offset: 9,
    feedback_offset: 2,
    session_id: "s1",
    gateway_event_offset: 4,
  });
  const defaultCheckpoint = engine.handle("checkpoint.plan", null) as Fields;
  assert.equal(defaultCheckpoint["id"], "pi-rpc--0");
  assert.equal(defaultCheckpoint["session_id"], null);

  assert.deepEqual(engine.handle("rpc.finish_plan", {
    settled: false, timed_out: false, budget_exceeded: null, returncode: 0,
    rpc_epoch: "e", rpc_line: 1,
  }, ), {
    crashed: true,
    event: {
      type: "agent.session.crashed",
      data: {returncode: 0},
      event_id: "pi-rpc:e:1:crash",
    },
  });
  assert.deepEqual(engine.handle("rpc.finish_plan", null), {
    crashed: true,
    event: {
      type: "agent.session.crashed",
      data: {returncode: null},
      event_id: "pi-rpc::0:crash",
    },
  });
  assert.deepEqual(engine.handle("rpc.finish_plan", {budget_exceeded: 1}), {
    crashed: false, event: null,
  });
  const consumed = engine.handle("gateway.consume_line", {
    line_b64: Buffer.from('{"type":"model.request","data":{}}').toString("base64"),
    offset: 5,
  }) as Fields;
  assert.equal((consumed["events"] as Fields[])[0]?.["event_id"], "gateway:5");
  assert.equal((engine.handle("gateway.consume_line", null) as Fields)["reason"], "gateway usage log contains malformed JSON");
});

test("error encoding maps RPC, agent, generic and non-error values", () => {
  assert.deepEqual(encodeError(new RpcError("ValueError", "bad")), {
    name: "ValueError",
    message: "bad",
  });
  assert.deepEqual(encodeError(new AgentError("bad")), {
    name: "AgentError",
    message: "bad",
  });
  assert.deepEqual(encodeError(new Error("bad")), {name: "Error", message: "bad"});
  const emptyName = new Error("bad");
  emptyName.name = "";
  assert.deepEqual(encodeError(emptyName), {name: "Error", message: "bad"});
  assert.deepEqual(encodeError("text"), {name: "Error", message: "text"});
  assert.equal(
    (encodeError(new AgentError("x")) as {name: string}).name,
    "AgentError",
  );
  // Keep the known digest helper referenced for response classification.
  assert.equal(sha256Hex("x").length, 64);
});
