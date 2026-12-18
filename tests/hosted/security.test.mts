import assert from "node:assert/strict";
import {mkdirSync, readFileSync, statSync, writeFileSync} from "node:fs";
import {join} from "node:path";
import {test} from "node:test";
import {
  MODEL_PROXY_PLACEHOLDER,
  credentialStatus,
  initializeCredentials,
  loadCredentialState,
  rotateCredential,
  writeModelConfig,
} from "../../src/harness/hosted/credentials.mts";
import {
  workerProcessEnv,
  workerSpawnIdentity,
  subagentIdentity,
} from "../../src/harness/hosted/isolation.mts";
import {
  normalizeModelBaseUrl,
  prepareRuntime,
  prepareVshellMcp,
  writeModelConfigFiles,
} from "../../src/harness/hosted/model_config.mts";
import {createServer} from "node:net";
import {
  ackModelMarker,
  consumeModelMarker,
  modelEventsPath,
  readModelMarker,
  startModelProxy,
} from "../../src/harness/hosted/model_proxy.mts";
import {
  loadRuntimeState,
  recordBudget,
  resetCodeBudget,
  runtimeEventsPath,
  runtimeStatePath,
  stateDir,
  verifyRuntimeEvents,
} from "../../src/harness/hosted/runtime_state.mts";
import {startServer, tempDir} from "./support.mts";

function mode(path: string): number {
  return statSync(path).mode & 0o777;
}

test("runtime budgets stay distinct, persistent, and hash-chained", (t) => {
  const tmp = tempDir(t);
  const env = {ARENA_NOTES_DIR: join(tmp, "notes")};
  recordBudget(env, "pane_restart", {code: "c1", reason: "worker exited"});
  recordBudget(env, "task_failure", {code: "c1", reason: "start failed"});
  recordBudget(env, "key_rotation", {reason: "model quota"});
  recordBudget(env, "pane_restart", {code: "c2", reason: "stalled"});
  const state = loadRuntimeState(env);
  assert.deepEqual(state.global, {pane_restart: 2, key_rotation: 1, task_failure: 1});
  assert.deepEqual(state.codes.c1, {pane_restart: 1, key_rotation: 0, task_failure: 1});
  assert.deepEqual(state.codes.c2, {pane_restart: 1, key_rotation: 0, task_failure: 0});
  assert.equal(mode(runtimeStatePath(env)), 0o600);
  assert.equal(mode(stateDir(env)), 0o700);
  const checked = verifyRuntimeEvents(env);
  assert.equal(checked.valid, true, checked.errors.join("; "));
  assert.equal(checked.count, 4);

  resetCodeBudget(env, "c1", "pane_restart", "new flag progress");
  const reset = loadRuntimeState(env);
  assert.equal(reset.codes.c1?.pane_restart, 0);
  assert.equal(reset.global.pane_restart, 2);
  assert.equal(verifyRuntimeEvents(env).valid, true);

  const path = runtimeEventsPath(env);
  writeFileSync(
    path,
    readFileSync(path, "utf8").replace("pane_restart", "pane_tampered"),
    "utf8",
  );
  assert.equal(verifyRuntimeEvents(env).valid, false);
});

test("protected credentials are 0600, rotate from the pool, and rewrite model config without a key", (t) => {
  const tmp = tempDir(t);
  const agentDir = join(tmp, "pi-agent");
  mkdirSync(agentDir, {recursive: true});
  writeFileSync(
    join(agentDir, "models.json"),
    JSON.stringify({
      providers: {
        arena: {
          baseUrl: "https://upstream.example/v1",
          api: "openai-completions",
          apiKey: "${MODEL_API_KEY}",
          models: [{id: "m1"}],
        },
      },
    }),
  );
  const env: NodeJS.ProcessEnv = {
    ARENA_NOTES_DIR: join(tmp, "notes"),
    PI_CODING_AGENT_DIR: agentDir,
    MODEL_BASE_URL: "https://upstream.example/v1",
    MODEL_API_KEY: "key-one",
    MODEL_NAME: "m1",
    ARENA_MODEL_KEY_POOL: JSON.stringify([
      {api_key: "key-two", base_url: "https://upstream.example/v1", model_name: "m1"},
    ]),
    ARENA_MODEL_ROTATE_COOLDOWN_SECONDS: "0",
  };
  const state = initializeCredentials(env);
  assert.ok(state);
  assert.equal(state.credentials.length, 2);
  const credentialsFile = join(stateDir(env), "credentials.json");
  assert.equal(mode(credentialsFile), 0o600);
  assert.equal(mode(stateDir(env)), 0o700);
  assert.ok(readFileSync(credentialsFile, "utf8").includes("key-one"));
  const status = JSON.stringify(credentialStatus(env));
  assert.ok(!status.includes("key-one"));
  assert.ok(!status.includes("key-two"));
  assert.equal(loadCredentialState(env)?.credentials[1]?.api_key, "key-two");

  const rotated = rotateCredential(env);
  assert.equal(rotated.rotated, true);
  assert.equal(rotated.active?.api_key, "key-two");
  assert.equal(rotated.generation, 2);

  assert.equal(writeModelConfig(env, "http://127.0.0.1:19090/v1"), true);
  const rewritten = JSON.parse(readFileSync(join(agentDir, "models.json"), "utf8")) as {
    providers: {arena: {baseUrl: string; apiKey: string}};
  };
  assert.equal(rewritten.providers.arena.baseUrl, "http://127.0.0.1:19090/v1");
  assert.equal(rewritten.providers.arena.apiKey, "${MODEL_API_KEY}");
  assert.equal(mode(join(agentDir, "models.json")), 0o640);
});

test("model proxy rotates on structured auth errors, retries, and emits a marker without secrets", async (t) => {
  const tmp = tempDir(t);
  const upstream = await startServer((request, response) => {
    const auth = String(request.headers["authorization"] ?? "");
    if (auth === "Bearer key-one") {
      const body = JSON.stringify({error: {type: "authentication_error", message: "invalid api key"}});
      response.writeHead(401, {
        "content-type": "application/json",
        "content-length": String(Buffer.byteLength(body)),
      });
      response.end(body);
      return;
    }
    const body = JSON.stringify({ok: true, auth, model: "m1"});
    response.writeHead(200, {
      "content-type": "application/json",
      "content-length": String(Buffer.byteLength(body)),
    });
    response.end(body);
  });
  t.after(() => upstream.close());
  const env: NodeJS.ProcessEnv = {
    ARENA_NOTES_DIR: join(tmp, "notes"),
    MODEL_BASE_URL: upstream.url,
    MODEL_API_KEY: "key-one",
    MODEL_NAME: "m1",
    ARENA_MODEL_KEY_POOL: JSON.stringify([{api_key: "key-two"}]),
    ARENA_MODEL_ROTATE_COOLDOWN_SECONDS: "0",
  };
  initializeCredentials(env);
  const proxy = await startModelProxy({env, port: 0});
  t.after(() => proxy.close());
  const response = await fetch(`${proxy.url}/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      authorization: "Bearer placeholder",
    },
    body: JSON.stringify({model: "m1", messages: [], stream: false}),
  });
  assert.equal(response.status, 200);
  const payload = (await response.json()) as {ok: boolean; auth: string};
  assert.equal(payload.ok, true);
  assert.equal(payload.auth, "Bearer key-two");
  assert.deepEqual(
    upstream.requests.map((request) => request.headers["authorization"]),
    ["Bearer key-one", "Bearer key-two"],
  );
  const marker = readModelMarker(env);
  assert.equal(marker.pending, true);
  assert.equal(marker.event?.action, "rotated");
  assert.equal(marker.event?.kind, "auth");
  assert.equal(marker.event?.generation, 2);
  const events = readFileSync(modelEventsPath(env), "utf8");
  assert.ok(!events.includes("key-one"));
  assert.ok(!events.includes("key-two"));
  assert.equal(mode(modelEventsPath(env)), 0o600);
  assert.equal(consumeModelMarker(env)?.id, marker.event?.id);
  assert.equal(readModelMarker(env).pending, false);
  assert.equal(ackModelMarker(env), false);
});

test("model config writes the VShell MCP bridge when the loopback port is ready", async (t) => {
  const tmp = tempDir(t);
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
  t.after(() => server.close());
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("no port");
  const readyPath = join(tmp, "ready");
  const ready = await prepareVshellMcp(
    {PI_CODING_AGENT_DIR: join(tmp, "pi-agent")},
    {port: address.port, readyPath},
  );
  assert.equal(ready, true);
  assert.equal(readFileSync(readyPath, "utf8"), "1");
  const mcp = JSON.parse(readFileSync(join(tmp, "pi-agent", "mcp.json"), "utf8")) as {
    mcpServers: {vshell: {args: string[]}};
  };
  assert.equal(mcp.mcpServers.vshell.args[0], `http://127.0.0.1:${address.port}/sse`);
  const notReadyPath = join(tmp, "not-ready");
  assert.equal(
    await prepareVshellMcp({}, {port: 1, readyPath: notReadyPath}),
    false,
  );
  assert.equal(readFileSync(notReadyPath, "utf8"), "0");
});

test("model URL normalization preserves provider version paths", () => {
  assert.equal(normalizeModelBaseUrl("https://relay.example"), "https://relay.example/v1");
  assert.equal(normalizeModelBaseUrl("https://relay.example/"), "https://relay.example/v1");
  assert.equal(normalizeModelBaseUrl("https://relay.example/v1"), "https://relay.example/v1");
  assert.equal(
    normalizeModelBaseUrl("https://open.bigmodel.cn/api/paas/v4"),
    "https://open.bigmodel.cn/api/paas/v4",
  );
  assert.equal(
    normalizeModelBaseUrl("https://ark.example/api/v3/"),
    "https://ark.example/api/v3",
  );
  assert.equal(
    normalizeModelBaseUrl("https://relay.example/v1/chat/completions"),
    "https://relay.example/v1",
  );
  assert.equal(normalizeModelBaseUrl(""), "");
  assert.equal(normalizeModelBaseUrl("not a url"), "not a url");
});

test("model proxy redacts upstream error bodies and keeps context errors out of quota", async (t) => {
  const tmp = tempDir(t);
  const key = "super-secret-echo-key";
  const upstream = await startServer((_request, response) => {
    const body = JSON.stringify({
      error: {
        code: "context_length_exceeded",
        message: `context_length_exceeded; rejected key ${key}`,
      },
    });
    response.writeHead(400, {
      "content-type": "application/json",
      "content-length": String(Buffer.byteLength(body)),
    });
    response.end(body);
  });
  t.after(() => upstream.close());
  const env: NodeJS.ProcessEnv = {
    ARENA_NOTES_DIR: join(tmp, "notes"),
    MODEL_BASE_URL: upstream.url,
    MODEL_API_KEY: key,
    MODEL_NAME: "m1",
  };
  initializeCredentials(env);
  const proxy = await startModelProxy({env, port: 0});
  t.after(() => proxy.close());
  const response = await fetch(`${proxy.url}/chat/completions`, {
    method: "POST",
    headers: {"content-type": "application/json", authorization: "Bearer placeholder"},
    body: JSON.stringify({model: "m1", messages: []}),
  });
  assert.equal(response.status, 400);
  const text = await response.text();
  assert.ok(!text.includes(key));
  assert.match(text, /\[redacted\]/);
  const events = readFileSync(modelEventsPath(env), "utf8");
  assert.ok(events.includes("client_error"));
  assert.ok(!events.includes("quota"));
});

test("model proxy treats rate limits as observe-only and denies single-key rotation", async (t) => {
  const tmp = tempDir(t);
  const upstream = await startServer((_request, response) => {
    const body = JSON.stringify({error: {type: "rate_limit_error", message: "429 too many requests"}});
    response.writeHead(429, {
      "content-type": "application/json",
      "content-length": String(Buffer.byteLength(body)),
    });
    response.end(body);
  });
  t.after(() => upstream.close());
  const env: NodeJS.ProcessEnv = {
    ARENA_NOTES_DIR: join(tmp, "notes"),
    MODEL_BASE_URL: upstream.url,
    MODEL_API_KEY: "only-key",
    MODEL_NAME: "m1",
  };
  initializeCredentials(env);
  const proxy = await startModelProxy({env, port: 0});
  t.after(() => proxy.close());
  const response = await fetch(`${proxy.url}/chat/completions`, {
    method: "POST",
    headers: {"content-type": "application/json", authorization: "Bearer placeholder"},
    body: JSON.stringify({model: "m1", messages: []}),
  });
  assert.equal(response.status, 429);
  assert.equal(readModelMarker(env).pending, false);
  assert.ok(readFileSync(modelEventsPath(env), "utf8").includes("rate_limit"));
  assert.equal(loadCredentialState(env)?.generation, 1);
});

test("worker isolation strips model secrets while preserving attempt-scoped solver access", () => {
  assert.deepEqual(
    workerSpawnIdentity({ARENA_WORKER_UID: "2000", ARENA_WORKER_GID: "2000"}, true),
    {uid: 2000, gid: 2000},
  );
  assert.equal(workerSpawnIdentity({ARENA_WORKER_UID: "2000"}, false), null);
  assert.equal(workerSpawnIdentity({ARENA_WORKER_UID: "0"}, true), null);
  assert.deepEqual(
    subagentIdentity({ARENA_SUBAGENT_UID: "65534", ARENA_SUBAGENT_GID: "65534"}, true),
    {uid: 65534, gid: 65534},
  );
  assert.equal(subagentIdentity({}, false), null);
  const filtered = workerProcessEnv(
    {
      PATH: "/usr/bin",
      MODEL_API_KEY: "real-key",
      ARENA_MODEL_KEY_POOL: JSON.stringify([{api_key: "pool-key"}]),
      MODEL_BASE_URL: "https://upstream/v1",
      MODEL_NAME: "m1",
      ARENA_SOLVER_TOKEN: "attempt-token",
      BENCHMARK_TOKEN: "attempt-token",
      ARENA_STATE_DIR: "/work/run/state",
    },
    {challengeCode: "c1", slot: 2, proxyUrl: "http://127.0.0.1:19090/v1"},
  );
  assert.equal(filtered.MODEL_API_KEY, MODEL_PROXY_PLACEHOLDER);
  assert.equal(filtered.MODEL_BASE_URL, "http://127.0.0.1:19090/v1");
  assert.equal(filtered.ARENA_SOLVER_TOKEN, "attempt-token");
  assert.equal(filtered.ARENA_CHALLENGE_CODE, "c1");
  assert.equal(filtered.ARENA_WORKER_SLOT, "2");
  assert.equal(filtered.ARENA_MODEL_KEY_POOL, undefined);
  assert.equal(filtered.ARENA_STATE_DIR, undefined);
  assert.equal(filtered.MODEL_NAME, "m1");
});


test("model config preparation writes reasoning, context window, and optional VShell MCP config", async (t) => {
  const tmp = tempDir(t);
  const env: NodeJS.ProcessEnv = {
    PI_CODING_AGENT_DIR: join(tmp, "pi-agent"),
    MODEL_BASE_URL: "https://relay.example",
    MODEL_API_KEY: "secret",
    MODEL_NAME: "deepseek-v4.1-flash",
    MODEL_CONTEXT_WINDOW: "256000",
    MODEL_MAX_TOKENS: "8192",
    MODEL_COMPACTION_RESERVE_TOKENS: "16384",
    ARENA_THINKING: "high",
  };
  const logs: string[] = [];
  writeModelConfigFiles(env, (line) => logs.push(line));
  const models = JSON.parse(readFileSync(join(tmp, "pi-agent", "models.json"), "utf8")) as {
    providers: {
      arena: {
        baseUrl: string;
        api: string;
        apiKey: string;
        models: Array<{id: string; reasoning: boolean; contextWindow: number; maxTokens: number; compat: unknown}>;
      };
    };
  };
  assert.equal(models.providers.arena.baseUrl, "https://relay.example/v1");
  assert.equal(models.providers.arena.apiKey, "${MODEL_API_KEY}");
  const model = models.providers.arena.models[0];
  assert.equal(model?.id, "deepseek-v4.1-flash");
  assert.equal(model?.reasoning, true);
  assert.equal(model?.contextWindow, 256000);
  assert.equal(model?.maxTokens, 8192);
  assert.deepEqual(model?.compat, {
    thinkingFormat: "deepseek",
    requiresReasoningContentOnAssistantMessages: true,
  });
  const settings = JSON.parse(readFileSync(join(tmp, "pi-agent", "settings.json"), "utf8")) as {
    defaultThinkingLevel: string;
    compaction: {enabled: boolean; reserveTokens: number};
  };
  assert.equal(settings.defaultThinkingLevel, "high");
  assert.deepEqual(settings.compaction, {enabled: true, reserveTokens: 16384});
  const fallbackDir = join(tmp, "pi-agent-fallback");
  writeModelConfigFiles({
    PI_CODING_AGENT_DIR: fallbackDir,
    MODEL_BASE_URL: "https://plain.example",
    MODEL_NAME: "plain",
    MODEL_CONTEXT_WINDOW: "invalid",
    MODEL_MAX_TOKENS: "-5",
    MODEL_COMPACTION_RESERVE_TOKENS: "bad",
    ARENA_THINKING: "bogus",
  });
  const fallbackModels = JSON.parse(
    readFileSync(join(fallbackDir, "models.json"), "utf8"),
  ) as {providers: {arena: {models: Array<{contextWindow: number; maxTokens: number}>}}};
  assert.equal(fallbackModels.providers.arena.models[0]?.contextWindow, 200_000);
  assert.equal(fallbackModels.providers.arena.models[0]?.maxTokens, 65_536);
  const fallbackSettings = JSON.parse(
    readFileSync(join(fallbackDir, "settings.json"), "utf8"),
  ) as {defaultThinkingLevel: string; compaction: {reserveTokens: number}};
  assert.equal(fallbackSettings.defaultThinkingLevel, "medium");
  assert.equal(fallbackSettings.compaction.reserveTokens, 32_000);
  assert.ok(logs[0]?.includes("deepseek-v4.1-flash"));
  const clampedDir = join(tmp, "pi-agent-clamped");
  writeModelConfigFiles({
    PI_CODING_AGENT_DIR: clampedDir,
    MODEL_BASE_URL: "https://plain.example",
    MODEL_NAME: "plain",
    MODEL_CONTEXT_WINDOW: "1000",
    MODEL_COMPACTION_RESERVE_TOKENS: "999999",
  });
  const clampedSettings = JSON.parse(
    readFileSync(join(clampedDir, "settings.json"), "utf8"),
  ) as {compaction: {reserveTokens: number}};
  assert.equal(clampedSettings.compaction.reserveTokens, 500);

  const plainEnv = {...env, MODEL_NAME: "plain-model", MODEL_BASE_URL: "https://plain.example/v1", ARENA_THINKING: "invalid"};
  writeModelConfigFiles(plainEnv);
  const plainSettings = JSON.parse(readFileSync(join(tmp, "pi-agent", "settings.json"), "utf8")) as {
    defaultThinkingLevel: string;
  };
  assert.equal(plainSettings.defaultThinkingLevel, "medium");
  const plainModels = JSON.parse(readFileSync(join(tmp, "pi-agent", "models.json"), "utf8")) as {
    providers: {arena: {models: Array<{compat?: unknown}>}};
  };
  assert.equal(plainModels.providers.arena.models[0]?.compat, undefined);

  const readyPath = join(tmp, "ready");
  const server = createServer();
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  assert.equal(await prepareVshellMcp(env, {port: address.port, readyPath}), true);
  assert.equal(readFileSync(readyPath, "utf8"), "1");
  const mcp = JSON.parse(readFileSync(join(tmp, "pi-agent", "mcp.json"), "utf8")) as {
    mcpServers: {vshell: {args: string[]}};
  };
  assert.equal(mcp.mcpServers.vshell.args[0], `http://127.0.0.1:${address.port}/sse`);
  await new Promise<void>((resolve) => server.close(() => resolve()));
  assert.equal(await prepareVshellMcp(env, {port: address.port, readyPath}), false);
  assert.equal(readFileSync(readyPath, "utf8"), "0");
  assert.equal(typeof (await prepareRuntime({...env, MODEL_NAME: "plain"})), "boolean");
});
