import assert from "node:assert/strict";
import {test} from "node:test";
import {
  encodeError,
  RpcEngine,
  RpcError,
} from "../../src/harness/pi_adapter/rpc.mts";
import type {Fields} from "../../src/harness/pi_adapter/util.mts";
import {AgentError} from "../../src/harness/pi_adapter/util.mts";

function fullConfig(): Fields {
  return {
    binary: "pi-bin",
    launcher_args: ["--launch"],
    provider: "fake",
    model: "fake-model",
    thinking: "high",
    tools: ["read", "bash"],
    approve_project: true,
    context_files: true,
    extensions: true,
    harness_extension: true,
    skills: true,
    prompt_templates: true,
    themes: true,
    mcp: true,
    offline: false,
    extra_args: ["--extra"],
  };
}

test("normalize operations dispatch correctly", () => {
  const engine = new RpcEngine();
  const event = {
    result: {structuredContent: {output: "tool output", exit_code: 0}},
  };
  assert.equal(
    engine.handle("normalize.tool_output_excerpt", {event, limit: 100}),
    "tool output",
  );
  assert.equal(
    (engine.handle("normalize.tool_output_excerpt", {event, limit: 5}) as string).length,
    5,
  );
  assert.equal(
    engine.handle("normalize.tool_output_excerpt", {event}),
    "tool output",
  );
  assert.equal(engine.handle("normalize.tool_exit_code", {event}), 0);
  assert.equal(
    engine.handle("normalize.assistant_text", {
      message: {content: [{type: "text", text: "hello"}]},
    }),
    "hello",
  );
  assert.equal(
    engine.handle("normalize.assistant_text", {message: "bad"}),
    "",
  );
  assert.equal(
    engine.handle("normalize.assistant_has_tool_call", {
      message: {content: [{type: "tool_call"}]},
    }),
    true,
  );
  assert.deepEqual(
    engine.handle("normalize.refusal_signal", {
      message: {stopReason: "safety"},
    }),
    [true, "stop_reason:safety"],
  );
  const normalized = engine.handle("normalize.normalize_line", {
    line: '{"type":"session","id":"s1"}',
    model: "m1",
    account_model: true,
    now: 12.5,
    tool_started: {old: 1},
  }) as Fields;
  assert.deepEqual(normalized, {
    events: [["pi.session", {session_id: "s1", version: null, cwd: null}]],
    tool_started: {old: 1},
  });
  const malformed = engine.handle("normalize.normalize_line", null) as Fields;
  assert.deepEqual(malformed["events"], [
    [
      "agent.telemetry_error",
      {
        source: "pi",
        message: "Expecting value: line 1 column 1 (char 0)",
        line: "",
      },
    ],
  ]);
  const odd = engine.handle("normalize.normalize_line", {
    line: 123,
    model: 7,
    account_model: false,
    now: "not-a-number",
    tool_started: "not-a-record",
  }) as Fields;
  assert.deepEqual(odd["events"], []);
  const zeroNow = engine.handle("normalize.normalize_line", {
    line: '{"type":"tool_execution_start","toolCallId":"a"}',
  }) as Fields;
  assert.deepEqual(zeroNow["tool_started"], {a: 0});
});

test("config operations build args, commands and gateway metadata", () => {
  const engine = new RpcEngine();
  const args = engine.handle("config.pi_args", {
    pi: fullConfig(),
    gateway_enabled: false,
    session_id: "sess-1",
  }) as string[];
  assert.equal(args[0], "--launch");
  assert.equal(args[args.indexOf("--session") + 1], "sess-1");
  assert.ok(args.includes("--approve"));
  assert.ok(!args.includes("--no-extensions"));
  assert.ok(!args.includes("--no-tools"));
  assert.equal(args[args.indexOf("--tools") + 1], "read,bash");
  assert.equal(args[args.indexOf("--model") + 1], "fake-model");
  assert.equal(args[args.indexOf("--thinking") + 1], "high");
  assert.ok(args.includes("--extra"));
  const gateway = engine.handle("config.pi_args", {
    pi: fullConfig(),
    gateway_enabled: 1,
    session_id: 5,
  }) as string[];
  assert.equal(gateway[gateway.indexOf("--provider") + 1], "harness");
  assert.ok(!gateway.includes("--session"));
  const defaults = engine.handle("config.pi_args", {
    pi: null,
    gateway_enabled: false,
    session_id: null,
  }) as string[];
  assert.deepEqual(defaults, [
    "--mode",
    "rpc",
    "--no-approve",
    "--no-context-files",
    "--no-extensions",
    "--no-skills",
    "--no-prompt-templates",
    "--no-themes",
    "--no-mcp",
    "--no-tools",
    "--model",
    "",
  ]);
  const converted = engine.handle("config.pi_args", {
    pi: {
      launcher_args: [1, 2],
      provider: 5,
      model: 6,
      thinking: 7,
      tools: [8],
      approve_project: 1,
      extra_args: [9],
    },
  }) as string[];
  assert.deepEqual(converted.slice(0, 3), ["1", "2", "--mode"]);
  assert.equal(converted[converted.indexOf("--tools") + 1], "8");
  assert.equal(converted[converted.indexOf("--model") + 1], "");
  assert.ok(converted.includes("--approve"));
  assert.ok(converted.includes("9"));
  const command = engine.handle("config.pi_command", {
    pi: fullConfig(),
    gateway_enabled: false,
    session_id: null,
  }) as string[];
  assert.equal(command[0], "pi-bin");
  assert.equal(command[1], "--launch");
  const gatewayModels = engine.handle("config.gateway_models", {
    gateway_url: "http://gw:8765",
    gateway_token_present: true,
    model: "m",
    thinking: "low",
    context_window_tokens: 1000,
  });
  assert.ok(typeof gatewayModels === "string");
  assert.deepEqual(JSON.parse(gatewayModels as string), {
    providers: {
      harness: {
        baseUrl: "http://gw:8765/v1",
        api: "openai-completions",
        apiKey: "$HARNESS_GATEWAY_TOKEN",
        models: [{id: "m", reasoning: true, contextWindow: 1000}],
      },
    },
  });
  assert.equal(
    engine.handle("config.gateway_models", {
      gateway_url: 12,
      gateway_token_present: false,
      model: 3,
      thinking: 4,
      context_window_tokens: "big",
    }),
    null,
  );
  const defaultGateway = engine.handle("config.gateway_models", {
    gateway_url: "http://gw:8765",
    gateway_token_present: true,
    model: 3,
    thinking: 4,
    context_window_tokens: "big",
  }) as string;
  assert.deepEqual(JSON.parse(defaultGateway), {
    providers: {
      harness: {
        baseUrl: "http://gw:8765/v1",
        api: "openai-completions",
        apiKey: "$HARNESS_GATEWAY_TOKEN",
        models: [{id: "", reasoning: false}],
      },
    },
  });
});

test("prompt operations and argument defaults are handled", () => {
  const engine = new RpcEngine();
  assert.equal(
    engine.handle("prompt.system_prefix", {text: "Hello\n"}),
    "Hello\n\n",
  );
  assert.equal(engine.handle("prompt.system_prefix", {text: 5}), "\n\n");
  const withProtocol = engine.handle("prompt.build", {
    system_prompt: "S",
    objective: "O",
    include_solver_protocol: true,
  }) as string;
  assert.ok(withProtocol.startsWith("SO\n\nHarness solver protocol:\n"));
  assert.ok(withProtocol.endsWith("and local tools first."));
  assert.equal(
    engine.handle("prompt.build", {
      system_prompt: "S",
      objective: "O",
      include_solver_protocol: false,
    }),
    "SO",
  );
  assert.equal(
    engine.handle("prompt.build", {
      system_prompt: 1,
      objective: 2,
      include_solver_protocol: 0,
    }),
    "",
  );
  assert.throws(
    () => engine.handle("unknown.op", {}),
    (error: unknown) => error instanceof RpcError &&
      error.errorName === "ValueError" &&
      error.message === "unknown operation: unknown.op",
  );
  assert.equal(engine.handle("normalize.tool_exit_code", null), null);
});

test("encodeError maps error classes for the JSON pipe", () => {
  assert.deepEqual(encodeError(new RpcError("ValueError", "bad op")), {
    name: "ValueError",
    message: "bad op",
  });
  assert.deepEqual(encodeError(new AgentError("bad agent")), {
    name: "AgentError",
    message: "bad agent",
  });
  assert.deepEqual(encodeError(new TypeError("wrong type")), {
    name: "TypeError",
    message: "wrong type",
  });
  const nameless = new Error("no name");
  nameless.name = "";
  assert.deepEqual(encodeError(nameless), {name: "Error", message: "no name"});
  assert.deepEqual(encodeError("plain"), {name: "Error", message: "plain"});
  assert.equal(encodeError(new RpcError("AgentError", "x")) instanceof Object, true);
});
