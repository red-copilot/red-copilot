import assert from "node:assert/strict";
import {test} from "node:test";
import {
  buildDigest,
  buildPrompt,
  callModel,
  CommanderError,
  parsePlan,
  redact,
  reorderEntries,
} from "../../src/harness/hosted/commander.mts";
import {startServer} from "./support.mts";

test("redact removes flags, tokens and credentials", () => {
  const text =
    "flag{secret_value} sk-1234567890abcdef ghp_abcdefghijklmnopqrstuvwxyz " +
    "Authorization: Bearer abcdefghijklmnop api_key=supersecretvalue " +
    "picoCTF{pico_secret} HTB{htb_secret}";
  const cleaned = redact(text);
  for (const leaked of [
    "flag{secret_value}",
    "sk-1234567890abcdef",
    "ghp_abcdefghijklmnopqrstuvwxyz",
    "Bearer abcdefghijklmnop",
    "supersecretvalue",
    "picoCTF{pico_secret}",
    "HTB{htb_secret}",
  ]) {
    assert.ok(!cleaned.includes(leaked), leaked);
  }
  assert.ok(cleaned.includes("[redacted]"));
});

test("parsePlan keeps only known codes and redacts tactics", () => {
  const raw = JSON.stringify({
    families: [
      {
        name: "heap family",
        codes: ["c1", "missing", "c1"],
        tactics: "Use the leak from c1; flag{do_not_share}",
      },
      {name: "empty", codes: ["missing"], tactics: "x"},
    ],
    priority: ["c2", "missing", "c2", "c1"],
  });
  const plan = parsePlan(raw, new Set(["c1", "c2"]));
  assert.ok(plan !== null);
  assert.deepEqual(plan.families.map((family) => family.name), ["heap family"]);
  assert.deepEqual(plan.families[0]?.codes, ["c1"]);
  assert.ok(!plan.families[0]?.tactics.includes("flag{do_not_share}"));
  assert.deepEqual(plan.priority, ["c2", "c1"]);
});

test("parsePlan rejects non-JSON and empty plans", () => {
  assert.equal(parsePlan("not json", new Set(["c1"])), null);
  assert.equal(parsePlan("", new Set(["c1"])), null);
  assert.equal(parsePlan('{"families": [], "priority": []}', new Set(["c1"])), null);
  assert.equal(
    parsePlan(
      '{"families": [{"name": "x", "codes": ["nope"], "tactics": "y"}]}',
      new Set(["c1"]),
    ),
    null,
  );
});

test("parsePlan rejects wrapped JSON and malformed fields", () => {
  assert.equal(parsePlan('prefix {"priority": ["c1"]}', new Set(["c1"])), null);
  const malformed = {
    families: [{name: null, tactics: "note", codes: ["c1"]}],
    priority: ["c1"],
  };
  assert.equal(parsePlan(JSON.stringify(malformed), new Set(["c1"])), null);
  assert.equal(parsePlan('{"priority": ["c1", 5]}', new Set(["c1"])), null);
});

test("reorderEntries puts priority first and keeps the rest stable", () => {
  const entries = [{code: "c1"}, {code: "c2"}, {code: "c3"}];
  assert.deepEqual(
    reorderEntries(entries, ["c3", "c1"]).map((entry) => entry["code"]),
    ["c3", "c1", "c2"],
  );
  assert.deepEqual(
    reorderEntries(entries, ["unknown"]).map((entry) => entry["code"]),
    ["c1", "c2", "c3"],
  );
});

test("buildPrompt is bounded and redacts notes", () => {
  const prompt = buildPrompt(
    [{code: "c1", name: "Challenge", direction: "pwn", flags: "0/1"}],
    [["c1", "note with flag{secret}" + "x".repeat(5000)]],
    [{slot: 0, code: "c1", turns: 3}],
    {noteChars: 200},
  );
  assert.ok(prompt.includes('"code": "c1"'));
  assert.ok(!prompt.includes("flag{secret}"));
  assert.ok(prompt.includes("untrusted"));
  assert.ok(prompt.includes("Do not include flags"));
  assert.ok(prompt.length < 4000);
});

test("known credential values are removed before clipping", () => {
  const secret = "protected-fixture-marker";
  const prompt = buildPrompt(
    [{code: "c1", name: secret}],
    [["c1", secret]],
    [],
    {noteChars: 18, secretValues: [secret]},
  );
  assert.ok(!prompt.includes(secret));
  assert.ok(!prompt.includes("protected-fixture"));
  const plan = parsePlan(
    JSON.stringify({
      families: [{name: "sample", tactics: secret, codes: ["c1"]}],
    }),
    new Set(["c1"]),
    {secretValues: [secret]},
  );
  assert.ok(plan !== null);
  assert.equal(plan.families[0]?.tactics, "[redacted]");
});

test("buildDigest labels untrusted output and is bounded", () => {
  const plan = {
    families: [{name: "heap", codes: ["c1"], tactics: "leak then overwrite"}],
    priority: ["c1"],
  };
  const digest = buildDigest(plan, 400);
  assert.ok(digest.includes("untrusted model output"));
  assert.ok(digest.includes("heap"));
  assert.ok(digest.includes("c1"));
  assert.ok([...digest].length <= 401);
});

test("callModel parses a chat completion", async (t) => {
  const server = await startServer((_request, response) => {
    response.writeHead(200, {"content-type": "application/json"});
    response.end(JSON.stringify({
      choices: [{message: {content: '{"families": [], "priority": []}'}}],
    }));
  });
  t.after(() => server.close());
  const text = await callModel("prompt", `${server.url}/v1`, "key", "model", 5);
  assert.equal(text, '{"families": [], "priority": []}');
  assert.equal(server.requests.length, 1);
  const request = server.requests[0];
  assert.equal(request?.method, "POST");
  assert.equal(request?.url, "/v1/chat/completions");
  assert.equal(request?.headers.authorization, "Bearer key");
  const body = JSON.parse(request?.body ?? "{}") as {
    model?: string;
    temperature?: number;
    max_tokens?: number;
    thinking?: unknown;
    messages?: Array<{role: string; content: string}>;
  };
  assert.equal(body.model, "model");
  assert.equal(body.temperature, 0);
  assert.equal(body.max_tokens, 4096);
  assert.equal(body.thinking, undefined);
  assert.equal(body.messages?.[0]?.role, "system");
  assert.equal(body.messages?.[1]?.content, "prompt");
});

test("callModel disables DeepSeek reasoning for the commander plan", async (t) => {
  const server = await startServer((_request, response) => {
    response.writeHead(200, {"content-type": "application/json"});
    response.end(JSON.stringify({
      choices: [{
        finish_reason: "stop",
        message: {content: '{"families": [], "priority": ["c1"]}'},
      }],
    }));
  });
  t.after(() => server.close());
  await callModel("prompt", `${server.url}/v1`, "key", "deepseek-flash", 5);
  const body = JSON.parse(server.requests[0]?.body ?? "{}") as {
    max_tokens?: number;
    thinking?: unknown;
  };
  assert.equal(body.max_tokens, 4096);
  assert.deepEqual(body.thinking, {type: "disabled"});
});

test("callModel normalizes the base URL to v1", async (t) => {
  const server = await startServer((_request, response) => {
    response.writeHead(200, {"content-type": "application/json"});
    response.end(JSON.stringify({choices: [{message: {content: "{}"}}]}));
  });
  t.after(() => server.close());
  for (const base of [
    server.url,
    `${server.url}/`,
    `${server.url}/v1`,
    `${server.url}/v1/`,
  ]) {
    await callModel("prompt", base, "key", "model", 5);
  }
  assert.deepEqual(
    server.requests.map((request) => request.url),
    [
      "/v1/chat/completions",
      "/v1/chat/completions",
      "/v1/chat/completions",
      "/v1/chat/completions",
    ],
  );
});

test("callModel reports HTTP failure without a body", async (t) => {
  const server = await startServer((_request, response) => {
    response.writeHead(429, {"content-type": "text/plain"});
    response.end("secret body");
  });
  t.after(() => server.close());
  await assert.rejects(
    () => callModel("prompt", `${server.url}/v1`, "key", "model", 5),
    (error: unknown) => {
      assert.ok(error instanceof CommanderError);
      assert.ok(error.message.includes("429"));
      assert.ok(!error.message.includes("secret body"));
      return true;
    },
  );
});

test("model requests have no redirects and reject a large body", async (t) => {
  const target = await startServer((_request, response) => {
    response.writeHead(200, {"content-type": "application/json"});
    response.end(JSON.stringify({choices: [{message: {content: "{}"}}]}));
  });
  t.after(() => target.close());
  const redirect = await startServer((_request, response) => {
    response.writeHead(302, {location: `${target.url}/redirected`});
    response.end();
  });
  t.after(() => redirect.close());
  await assert.rejects(
    () => callModel("prompt", `${redirect.url}/v1`, "key", "model", 5),
    (error: unknown) => {
      assert.ok(error instanceof CommanderError);
      assert.ok(error.message.includes("302"));
      return true;
    },
  );
  assert.equal(target.requests.length, 0);

  const large = await startServer((_request, response) => {
    response.writeHead(200, {"content-type": "application/json"});
    response.end("x".repeat(17));
  });
  t.after(() => large.close());
  await assert.rejects(
    () =>
      callModel("prompt", `${large.url}/v1`, "key", "model", 5, {
        maxResponseBytes: 16,
      }),
    (error: unknown) => {
      assert.ok(error instanceof CommanderError);
      assert.ok(error.message.includes("exceeded the byte limit"));
      return true;
    },
  );
});

test("callModel rejects malformed and empty completions", async (t) => {
  const malformed = await startServer((_request, response) => {
    response.writeHead(200, {"content-type": "application/json"});
    response.end(JSON.stringify({choices: []}));
  });
  t.after(() => malformed.close());
  await assert.rejects(
    () => callModel("prompt", `${malformed.url}/v1`, "key", "model", 5),
    (error: unknown) => error instanceof CommanderError && error.message.includes("chat completion"),
  );
  const empty = await startServer((_request, response) => {
    response.writeHead(200, {"content-type": "application/json"});
    response.end(JSON.stringify({choices: [{message: {content: "   "}}]}));
  });
  t.after(() => empty.close());
  await assert.rejects(
    () => callModel("prompt", `${empty.url}/v1`, "key", "model", 5),
    (error: unknown) => error instanceof CommanderError && error.message.includes("no content"),
  );
  const truncated = await startServer((_request, response) => {
    response.writeHead(200, {"content-type": "application/json"});
    response.end(JSON.stringify({
      choices: [{
        finish_reason: "length",
        message: {content: '{"families": [], "priority": ["c1"]'},
      }],
    }));
  });
  t.after(() => truncated.close());
  await assert.rejects(
    () => callModel("prompt", `${truncated.url}/v1`, "key", "deepseek-flash", 5),
    (error: unknown) => error instanceof CommanderError && error.message.includes("truncated"),
  );
});

test("parsePlan rejects malformed families and reorder handles empty codes", () => {
  assert.equal(
    parsePlan('{"families":[{"name":"x","tactics":"y","codes":[1]}],"priority":[]}', new Set(["c1"])),
    null,
  );
  assert.equal(
    parsePlan('{"families":[{"name":"x","tactics":"y","codes":"c1"}],"priority":[]}', new Set(["c1"])),
    null,
  );
  const plan = parsePlan(
    JSON.stringify({
      families: [{name: "  ", tactics: "x", codes: ["c1"]}],
      priority: ["c1", "c1", "missing"],
    }),
    new Set(["c1"]),
  );
  assert.ok(plan !== null);
  assert.deepEqual(plan.families, []);
  assert.deepEqual(plan.priority, ["c1"]);
  const entries = [{code: ""}, {code: "c1"}, {code: "c1"}, {code: "c2"}];
  assert.deepEqual(
    reorderEntries(entries, ["c2"]).map((entry) => entry["code"]),
    ["c2", "c1"],
  );
});

test("parsePlan validates bounded dispatch directives and redacts them", () => {
  const plan = parsePlan(
    JSON.stringify({
      families: [],
      priority: [],
      dispatch: [
        {
          code: "c1",
          focus: "check the template leak flag{do_not_share}",
          subagents: [
            {role: "recon", task: "map routes"},
            {role: "reverse", task: "inspect binary"},
            {role: "web", task: "overflow task"},
          ],
        },
        {code: "missing", focus: "drop me", subagents: []},
        {code: "c1", focus: "duplicate", subagents: []},
        {code: "c2", focus: "", subagents: []},
      ],
    }),
    new Set(["c1", "c2"]),
  );
  assert.ok(plan !== null);
  assert.deepEqual(plan.dispatch?.map((item) => item.code), ["c1"]);
  assert.equal(plan.dispatch?.[0]?.subagents.length, 2);
  assert.ok(!plan.dispatch?.[0]?.focus.includes("flag{do_not_share}"));
  const digest = buildDigest(plan);
  assert.match(digest, /Dispatch directives/);
  assert.match(digest, /subagent recon: map routes/);
});

test("parsePlan rejects malformed dispatch", () => {
  for (const dispatch of ["no", {}, [null], [{code: 1}], [{code: "c1", focus: 3}], [{code: "c1", focus: "x", subagents: {}}], [{code: "c1", focus: "x", subagents: [null]}], [{code: "c1", focus: "x", subagents: [{role: 1, task: "t"}]}]]) {
    assert.equal(
      parsePlan(JSON.stringify({families: [], priority: [], dispatch}), new Set(["c1"])),
      null,
      JSON.stringify(dispatch),
    );
  }
});
