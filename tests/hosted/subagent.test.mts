import assert from "node:assert/strict";
import {chmodSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync} from "node:fs";
import {join} from "node:path";
import {test} from "node:test";
import {
  safeCode,
  subagentMain,
  writeSubagentConfig,
} from "../../src/harness/hosted/subagent.mts";
import {tempDir} from "./support.mts";

function fakePi(dir: string, body: string): string {
  const path = join(dir, "fake-pi.mjs");
  writeFileSync(path, `#!${process.execPath}\n${body}\n`, "utf8");
  chmodSync(path, 0o755);
  return path;
}

async function capture<T>(
  fn: () => Promise<T>,
): Promise<{result: T; stdout: string; stderr: string}> {
  const out: string[] = [];
  const err: string[] = [];
  const stdoutWrite = process.stdout.write.bind(process.stdout);
  const stderrWrite = process.stderr.write.bind(process.stderr);
  process.stdout.write = ((chunk: string | Uint8Array) => {
    out.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  }) as typeof process.stdout.write;
  process.stderr.write = ((chunk: string | Uint8Array) => {
    err.push(typeof chunk === "string" ? chunk : Buffer.from(chunk).toString("utf8"));
    return true;
  }) as typeof process.stderr.write;
  try {
    const result = await fn();
    return {result, stdout: out.join(""), stderr: err.join("")};
  } finally {
    process.stdout.write = stdoutWrite;
    process.stderr.write = stderrWrite;
  }
}

const OK_PI = `
import fs from "node:fs";
let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf("\\n")) !== -1) {
    const line = buffer.slice(0, index);
    buffer = buffer.slice(index + 1);
    let command;
    try { command = JSON.parse(line); } catch { continue; }
    if (command.type !== "prompt") continue;
    const notes = process.env.ARENA_NOTES_DIR || "";
    if (notes) {
      fs.writeFileSync(notes + "/child-env.json", JSON.stringify(process.env));
    }
    console.log(JSON.stringify({
      type: "message_end",
      message: {role: "assistant", content: [{type: "text", text: "FINDINGS: child ok"}]},
    }));
    console.log(JSON.stringify({type: "agent_settled"}));
  }
});
`;

const SLOW_PI = `
process.stdin.resume();
setTimeout(() => {}, 30000);
`;

function subagentEnv(tmp: string, pi: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    PATH: "/usr/bin:/bin",
    MODEL_NAME: "test-model",
    MODEL_API_KEY: "model-key",
    PI_BINARY: pi,
    ARENA_NOTES_DIR: join(tmp, "notes"),
    ARENA_SUBAGENT_QUOTA_DIR: join(tmp, "quota"),
    ARENA_SUBAGENT_REPORT_DIR: join(tmp, "notes", "_subagents"),
    ARENA_SUBAGENT_WAIT_SECONDS: "1",
    ARENA_SUBAGENT_ENV_CLEAN: "1",
    ARENA_SOLVER_TOKEN: "solver-secret",
    BENCHMARK_TOKEN: "solver-secret",
    BENCHMARK_BASE_URL: "http://solver.invalid",
    CYBER_ARENA_HELP_MARKDOWN: "contains solver-secret",
    ...extra,
  };
}

test("subagent safeCode sanitizes paths and empty names", () => {
  assert.equal(safeCode("../a b"), "a_b");
  assert.equal(safeCode("..."), "unknown");
  assert.equal(safeCode(""), "unknown");
});

test("subagent runs isolated Pi child, strips solver credentials and saves a report", async (t) => {
  const tmp = tempDir(t);
  mkdirSync(join(tmp, "notes"), {recursive: true});
  const pi = fakePi(tmp, OK_PI);
  const env = subagentEnv(tmp, pi);
  const captured = await capture(() =>
    subagentMain(
      ["--role", "reverse", "--code", "c1", "--objective", "inspect binary", "--timeout", "5"],
      {env},
    )
  );
  assert.equal(captured.result, 0);
  assert.match(captured.stdout, /FINDINGS: child ok/);
  assert.match(captured.stderr, /report saved to/);
  const reports = readdirSync(join(tmp, "notes", "_subagents")).filter((name) => name.endsWith(".md"));
  assert.equal(reports.length, 1);
  assert.match(readFileSync(join(tmp, "notes", "_subagents", reports[0] ?? ""), "utf8"), /FINDINGS: child ok/);
  const childEnv = JSON.parse(readFileSync(join(tmp, "notes", "child-env.json"), "utf8")) as Record<string, string>;
  for (const secret of ["ARENA_SOLVER_TOKEN", "BENCHMARK_TOKEN", "BENCHMARK_BASE_URL", "CYBER_ARENA_HELP_MARKDOWN"]) {
    assert.equal(childEnv[secret], undefined, secret);
  }
  assert.equal(childEnv["ARENA_SUBAGENT_CHILD"], "1");
  assert.equal(childEnv["MODEL_API_KEY"], "model-key");
  assert.ok(!existsSync(join(tmp, "quota", "slot-0.lock")));
  const quota = JSON.parse(readFileSync(join(tmp, "quota", "quota.json"), "utf8")) as {
    total: number;
    by_code: Record<string, number>;
  };
  assert.equal(quota.total, 1);
  assert.equal(quota.by_code.c1, 1);
});

test("subagent terminates a timed-out Pi child and reports timeout", async (t) => {
  const tmp = tempDir(t);
  mkdirSync(join(tmp, "notes"), {recursive: true});
  const pi = fakePi(tmp, SLOW_PI);
  const captured = await capture(() =>
    subagentMain(["--role", "general", "--role", "unknown", "-o", "wait", "--timeout", "0.2"], {
      env: subagentEnv(tmp, pi),
    }),
  );
  assert.equal(captured.result, 124);
  assert.match(captured.stdout, /timed out/);
  const reports = readdirSync(join(tmp, "notes", "_subagents"));
  assert.equal(reports.length, 1);
  const report = readFileSync(join(tmp, "notes", "_subagents", reports[0] ?? ""), "utf8");
  assert.match(report, /timed_out: true/);
  assert.ok(!existsSync(join(tmp, "quota", "slot-0.lock")));
});

test("subagent rejects nested dispatch, cross-challenge spawning, bad args and over-limit timeouts", async (t) => {
  const tmp = tempDir(t);
  const pi = fakePi(tmp, OK_PI);
  const base = subagentEnv(tmp, pi);
  async function denied(args: string[], env: NodeJS.ProcessEnv): Promise<{code: number; stderr: string}> {
    const captured = await capture(() => subagentMain(args, {env}));
    return {code: captured.result, stderr: captured.stderr};
  }
  assert.equal((await denied(["-o", "x"], {...base, ARENA_SUBAGENT_CHILD: "1"})).code, 2);
  const mismatch = await denied(
    ["-o", "x"],
    {...base, ARENA_WORKER_UID: "12345"},
  );
  assert.equal(mismatch.code, 2);
  assert.match(mismatch.stderr, /nested/);
  const cross = await denied(
    ["--role", "recon", "--code", "other", "-o", "x", "--timeout", "5"],
    {...base, ARENA_CHALLENGE_CODE: "mine"},
  );
  assert.equal(cross.code, 2);
  assert.match(cross.stderr, /another challenge/);
  const tooLong = await denied(
    ["--role", "recon", "-o", "x", "--timeout", "11"],
    {...base, ARENA_SUBAGENT_MAX_TIMEOUT_SECONDS: "10"},
  );
  assert.equal(tooLong.code, 2);
  assert.match(tooLong.stderr, /exceeds maximum/);
  const emptyObjective = await denied(["-o", "   "], base);
  assert.equal(emptyObjective.code, 2);
  assert.match(emptyObjective.stderr, /objective is empty/);
  const badTimeout = await denied(["-o", "x", "--timeout", "0"], base);
  assert.equal(badTimeout.code, 2);
  assert.match(badTimeout.stderr, /timeout must be positive/);
  const unknown = await denied(["--bogus"], base);
  assert.equal(unknown.code, 2);
  assert.match(unknown.stderr, /unrecognized/);
  const help = await capture(() => subagentMain(["--help"], {env: base}));
  assert.equal(help.result, 0);
  assert.match(help.stdout, /usage:/);
  const noModel = await denied(["-o", "x"], {...base, MODEL_NAME: ""});
  assert.equal(noModel.code, 2);
  assert.match(noModel.stderr, /MODEL_NAME/);
});

test("subagent reports a missing executable promptly and writes a non-secret root config", async (t) => {
  const tmp = tempDir(t);
  const missing = join(tmp, "missing-pi");
  const env = subagentEnv(tmp, missing, {MODEL_API_KEY: "real-secret-key"});
  const started = Date.now();
  const captured = await capture(() =>
    subagentMain(["--role", "general", "-o", "x", "--timeout", "5"], {env})
  );
  assert.equal(captured.result, 127);
  assert.ok(Date.now() - started < 3000);
  const state = join(tmp, "state");
  writeSubagentConfig(
    {...env, ARENA_STATE_DIR: state, MODEL_BASE_URL: "https://upstream.example"},
    {proxyUrl: "http://127.0.0.1:19090/v1"},
  );
  const configPath = join(state, "subagent-env.json");
  const raw = readFileSync(configPath, "utf8");
  assert.ok(!raw.includes("real-secret-key"));
  assert.ok(!raw.includes("solver-secret"));
  const parsed = JSON.parse(raw) as {version: number; env: Record<string, string>};
  assert.equal(parsed.version, 1);
  assert.equal(parsed.env["MODEL_API_KEY"], "arena-model-proxy-local");
  assert.equal(parsed.env["MODEL_BASE_URL"], "http://127.0.0.1:19090/v1");
  const stateTwo = join(tmp, "state-two");
  writeSubagentConfig({...env, ARENA_STATE_DIR: stateTwo, MODEL_API_KEY: "another-secret"});
  const withoutProxy = JSON.parse(
    readFileSync(join(stateTwo, "subagent-env.json"), "utf8"),
  ) as {env: Record<string, string>};
  assert.equal(withoutProxy.env["MODEL_API_KEY"], undefined);
  assert.ok(!JSON.stringify(withoutProxy).includes("another-secret"));
});

test("subagent enforces per-challenge quota and busy slots", async (t) => {
  const tmp = tempDir(t);
  mkdirSync(join(tmp, "notes"), {recursive: true});
  const pi = fakePi(tmp, OK_PI);
  const env = subagentEnv(tmp, pi, {ARENA_SUBAGENTS_PER_CHALLENGE: "1"});
  const first = await capture(() =>
    subagentMain(["--role", "recon", "--code", "c1", "-o", "one", "--timeout", "5"], {env}),
  );
  assert.equal(first.result, 0);
  const second = await capture(() =>
    subagentMain(["--role", "recon", "--code", "c1", "-o", "two", "--timeout", "5"], {env}),
  );
  assert.equal(second.result, 77);
  assert.match(second.stderr, /quota exhausted/);
  const other = await capture(() =>
    subagentMain(["--role", "recon", "--code", "c2", "-o", "three", "--timeout", "5"], {env}),
  );
  assert.equal(other.result, 0);

  const busyTmp = tempDir(t);
  mkdirSync(join(busyTmp, "quota"), {recursive: true});
  writeFileSync(
    join(busyTmp, "quota", "slot-0.lock"),
    JSON.stringify({pid: process.pid, parent: "other", code: "c9", ts: Date.now()}),
  );
  const busy = await capture(() =>
    subagentMain(["--role", "recon", "-o", "wait", "--timeout", "5"], {
      env: subagentEnv(busyTmp, pi, {
        ARENA_SUBAGENT_MAX: "1",
        ARENA_SUBAGENT_WAIT_SECONDS: "0.05",
      }),
    }),
  );
  assert.equal(busy.result, 75);
  assert.match(busy.stderr, /slots are busy/);
});
