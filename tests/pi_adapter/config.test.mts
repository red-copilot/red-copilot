import assert from "node:assert/strict";
import {test} from "node:test";
import {
  buildPiArgs,
  buildPiCommand,
  buildPrompt,
  gatewayModelsJson,
  MAX_SYSTEM_PROMPT_BYTES,
  systemPromptPrefix,
  WORLD_PROTOCOL,
} from "../../src/harness/pi_adapter/config.mts";
import type {PiConfig} from "../../src/harness/pi_adapter/config.mts";
import {AgentError} from "../../src/harness/pi_adapter/util.mts";

function baseConfig(overrides: Partial<PiConfig> = {}): PiConfig {
  return {
    binary: "pi",
    launcher_args: ["--launcher"],
    provider: "fake",
    model: "fake-model",
    thinking: "medium",
    tools: ["read", "bash"],
    approve_project: false,
    context_files: false,
    extensions: false,
    harness_extension: false,
    skills: false,
    prompt_templates: false,
    themes: false,
    mcp: false,
    offline: true,
    extra_args: [],
    ...overrides,
  };
}

test("buildPiArgs emits safe RPC defaults in stable order", () => {
  assert.deepEqual(buildPiArgs(baseConfig()), [
    "--launcher",
    "--mode",
    "rpc",
    "--no-approve",
    "--no-context-files",
    "--no-extensions",
    "--no-skills",
    "--no-prompt-templates",
    "--no-themes",
    "--no-mcp",
    "--offline",
    "--tools",
    "read,bash",
    "--provider",
    "fake",
    "--model",
    "fake-model",
    "--thinking",
    "medium",
  ]);
});

test("buildPiArgs enables configured capabilities and omits disabled values", () => {
  const enabled = buildPiArgs(
    baseConfig({
      approve_project: true,
      context_files: true,
      extensions: true,
      skills: true,
      prompt_templates: true,
      themes: true,
      mcp: true,
      offline: false,
      tools: [],
      provider: "",
      thinking: null,
    }),
  );
  assert.ok(enabled.includes("--approve"));
  assert.ok(!enabled.includes("--no-approve"));
  for (const flag of [
    "--no-context-files",
    "--no-extensions",
    "--no-skills",
    "--no-prompt-templates",
    "--no-themes",
    "--no-mcp",
    "--offline",
    "--provider",
    "--thinking",
  ]) {
    assert.ok(!enabled.includes(flag), flag);
  }
  assert.ok(enabled.includes("--no-tools"));
  const harnessExtension = buildPiArgs(
    baseConfig({harness_extension: true}),
  );
  assert.ok(!harnessExtension.includes("--no-extensions"));
  const malformedTools = buildPiArgs(
    baseConfig({tools: "read,bash" as unknown as string[]}),
  );
  assert.ok(malformedTools.includes("--no-tools"));
});

test("buildPiArgs chooses gateway provider and validates sessions and @file args", () => {
  const gateway = buildPiArgs(baseConfig(), {gatewayEnabled: true});
  const providerIndex = gateway.indexOf("--provider");
  assert.equal(gateway[providerIndex + 1], "harness");
  assert.equal(gateway[gateway.indexOf("--model") + 1], "fake-model");
  assert.equal(gateway[gateway.indexOf("--thinking") + 1], "medium");
  const session = buildPiArgs(baseConfig(), {sessionId: "pi-session-123"});
  assert.equal(session[session.indexOf("--session") + 1], "pi-session-123");
  assert.ok(!buildPiArgs(baseConfig()).includes("--session"));
  assert.ok(!buildPiArgs(baseConfig(), {sessionId: null}).includes("--session"));
  assert.ok(buildPiArgs(baseConfig(), {sessionId: "a".repeat(128)}).includes("--session"));
  for (const invalid of ["", "a".repeat(129), "../unsafe", "bad space", "é", 42]) {
    assert.throws(
      () => buildPiArgs(baseConfig(), {sessionId: invalid as unknown as string}),
      (error: unknown) => error instanceof AgentError &&
        error.message === "invalid Pi session ID in recovery checkpoint",
    );
  }
  const safeExtra = buildPiArgs(baseConfig({extra_args: ["--x", "user@host"]}));
  assert.ok(safeExtra.includes("user@host"));
  assert.throws(
    () => buildPiArgs(baseConfig({extra_args: ["--safe", "@prompt.md"]})),
    (error: unknown) => error instanceof AgentError &&
      error.message === "Pi RPC mode does not accept @file prompt arguments",
  );
  assert.deepEqual(buildPiCommand(baseConfig({binary: "custom-pi"}), {
    sessionId: "s1",
  }), ["custom-pi", ...buildPiArgs(baseConfig(), {sessionId: "s1"})]);
});

test("gatewayModelsJson renders the harness provider metadata", () => {
  assert.equal(
    gatewayModelsJson({
      gatewayUrl: "",
      gatewayTokenPresent: true,
      model: "fake-model",
      thinking: "medium",
      contextWindowTokens: 200000,
    }),
    null,
  );
  assert.equal(
    gatewayModelsJson({
      gatewayUrl: "http://gateway:8765",
      gatewayTokenPresent: false,
      model: "fake-model",
      thinking: "medium",
      contextWindowTokens: 200000,
    }),
    null,
  );
  const rendered = gatewayModelsJson({
    gatewayUrl: "http://gateway:8765",
    gatewayTokenPresent: true,
    model: "fake-model",
    thinking: "medium",
    contextWindowTokens: 200000,
  });
  assert.ok(rendered !== null);
  assert.ok(rendered.endsWith("\n"));
  assert.deepEqual(JSON.parse(rendered), {
    providers: {
      harness: {
        baseUrl: "http://gateway:8765/v1",
        api: "openai-completions",
        apiKey: "$HARNESS_GATEWAY_TOKEN",
        models: [
          {
            id: "fake-model",
            reasoning: true,
            contextWindow: 200000,
          },
        ],
      },
    },
  });
  const minimal = gatewayModelsJson({
    gatewayUrl: "http://gateway:8765",
    gatewayTokenPresent: true,
    model: "fake-model",
    thinking: null,
    contextWindowTokens: null,
  });
  assert.ok(minimal !== null);
  assert.deepEqual(JSON.parse(minimal), {
    providers: {
      harness: {
        baseUrl: "http://gateway:8765/v1",
        api: "openai-completions",
        apiKey: "$HARNESS_GATEWAY_TOKEN",
        models: [{id: "fake-model", reasoning: false}],
      },
    },
  });
});

test("buildPrompt preserves the solver protocol only when requested", () => {
  assert.ok(WORLD_PROTOCOL.startsWith("\n\nHarness solver protocol:\n"));
  assert.ok(WORLD_PROTOCOL.endsWith("and local tools first."));
  assert.equal(
    buildPrompt({
      systemPrompt: "SYSTEM\n\n",
      objective: "OBJECTIVE",
      includeSolverProtocol: true,
    }),
    "SYSTEM\n\nOBJECTIVE" + WORLD_PROTOCOL,
  );
  assert.equal(
    buildPrompt({
      systemPrompt: "",
      objective: "OBJECTIVE",
      includeSolverProtocol: false,
    }),
    "OBJECTIVE",
  );
  assert.equal(
    buildPrompt({
      systemPrompt: "SYSTEM",
      objective: "",
      includeSolverProtocol: true,
    }),
    "SYSTEM" + WORLD_PROTOCOL,
  );
});

test("systemPromptPrefix enforces the UTF-8 byte ceiling and trailing newlines", () => {
  assert.equal(systemPromptPrefix("  Hello\n\n\t"), "  Hello\n\n");
  assert.equal(systemPromptPrefix(""), "\n\n");
  assert.equal(systemPromptPrefix("hello\u3000"), "hello\n\n");
  assert.equal(systemPromptPrefix("x".repeat(MAX_SYSTEM_PROMPT_BYTES)), "x".repeat(MAX_SYSTEM_PROMPT_BYTES) + "\n\n");
  assert.throws(
    () => systemPromptPrefix("x".repeat(MAX_SYSTEM_PROMPT_BYTES + 1)),
    (error: unknown) => error instanceof AgentError &&
      error.message === "Pi system prompt file exceeds 64 KiB",
  );
  const multibyte = "你".repeat(21845) + "a";
  assert.equal(Buffer.byteLength(multibyte, "utf8"), MAX_SYSTEM_PROMPT_BYTES);
  assert.equal(systemPromptPrefix(multibyte), multibyte + "\n\n");
  assert.throws(
    () => systemPromptPrefix(multibyte + "你"),
    /exceeds 64 KiB/,
  );
});
