import assert from "node:assert/strict";
import {existsSync, lstatSync, mkdirSync, readFileSync, symlinkSync, writeFileSync} from "node:fs";
import {join, resolve} from "node:path";
import {test} from "node:test";
import {createLogger} from "../../src/harness/hosted/config.mts";
import type {DriverConfig} from "../../src/harness/hosted/config.mts";
import {main} from "../../src/harness/hosted/driver.mts";
import type {DriverOptions} from "../../src/harness/hosted/driver.mts";
import {readModelMarker, writeModelMarker} from "../../src/harness/hosted/model_proxy.mts";
import {
  loadRuntimeState,
  recordBudget,
  verifyRuntimeEvents,
} from "../../src/harness/hosted/runtime_state.mts";
import {codeOf, Solver, SolverError} from "../../src/harness/hosted/solver.mts";
import type {SolverLike} from "../../src/harness/hosted/solver.mts";
import {PiRpc} from "../../src/harness/hosted/worker.mts";
import {
  monotonicSeconds,
  sleepSeconds,
  systemError,
} from "../../src/harness/hosted/util.mts";
import type {Entry} from "../../src/harness/hosted/util.mts";
import {tempDir} from "./support.mts";

const FAKE_PI = `
import fs from "node:fs";
const [logPath, delayText, limitText, messagesPath] = process.argv.slice(2);
const delay = Number(delayText);
const limit = Number(limitText);
let seen = 0;
let buffer = "";
let chain = Promise.resolve();
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf("\\n")) !== -1) {
    const line = buffer.slice(0, index);
    buffer = buffer.slice(index + 1);
    let command;
    try { command = JSON.parse(line); } catch { continue; }
    if (!command || (command.type !== "prompt" && command.type !== "steer")) continue;
    chain = chain.then(async () => {
      seen += 1;
      fs.appendFileSync(messagesPath, JSON.stringify(command.message ?? "") + "\\n");
      fs.appendFileSync(logPath, String(Number(process.hrtime.bigint()) / 1e9) + "\\n");
      if (limit && seen >= limit) process.exit(0);
      await new Promise((resolve) => setTimeout(resolve, delay * 1000));
      process.stdout.write(JSON.stringify({type: "agent_settled"}) + "\\n");
    });
  }
});
`;

const FAKE_PI_MODEL_ERRORS = `
import fs from "node:fs";
const [logPath, delayText, limitText, messagesPath] = process.argv.slice(2);
const delay = Number(delayText);
const failFirst = Number(process.env.FAKE_PI_FAIL_FIRST ?? "0");
let seen = 0;
let buffer = "";
let chain = Promise.resolve();
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf("\\n")) !== -1) {
    const line = buffer.slice(0, index);
    buffer = buffer.slice(index + 1);
    let command;
    try { command = JSON.parse(line); } catch { continue; }
    if (!command || (command.type !== "prompt" && command.type !== "steer")) continue;
    chain = chain.then(async () => {
      seen += 1;
      fs.appendFileSync(messagesPath, JSON.stringify(command.message ?? "") + "\\n");
      fs.appendFileSync(logPath, String(Number(process.hrtime.bigint()) / 1e9) + "\\n");
      await new Promise((resolve) => setTimeout(resolve, delay * 1000));
      const failed = seen <= failFirst;
      process.stdout.write(JSON.stringify({type: "message_end", message: null}) + "\\n");
      process.stdout.write(JSON.stringify({
        type: "message_end",
        message: {role: "toolResult"},
      }) + "\\n");
      process.stdout.write(JSON.stringify({
        type: "message_end",
        message: {role: "assistant"},
      }) + "\\n");
      process.stdout.write(JSON.stringify({
        type: "message_end",
        message: {
          role: "assistant",
          content: [],
          stopReason: failed ? "error" : "stop",
          errorMessage: failed ? "402 payment required" : "",
        },
      }) + "\\n");
      process.stdout.write(JSON.stringify({type: "agent_settled"}) + "\\n");
    });
  }
});
`;

interface SolverCall {
  kind: string;
  detail: string;
  began: number;
  ended: number | null;
}

interface FakeSolverOptions {
  delays?: Record<string, number> | undefined;
  failStart?: boolean | undefined;
  startFailures?: Record<string, number> | undefined;
  failureMessage?: string | undefined;
  solveAfterPoll?: [string, number] | undefined;
}

class FakeSolver implements SolverLike {
  readonly entries: Entry[];
  readonly calls: SolverCall[] = [];
  pollCount = 0;
  private readonly delays: Record<string, number>;
  private readonly failStart: boolean;
  private readonly startFailures: Map<string, number>;
  private readonly failureMessage: string;
  private readonly solveAfterPoll: [string, number] | null;

  constructor(entries: Entry[], options: FakeSolverOptions = {}) {
    this.entries = entries;
    this.delays = options.delays ?? {};
    this.failStart = options.failStart ?? false;
    this.startFailures = new Map(Object.entries(options.startFailures ?? {}));
    this.failureMessage = options.failureMessage ?? "start refused";
    this.solveAfterPoll = options.solveAfterPoll ?? null;
  }

  private async record(kind: string, detail = ""): Promise<void> {
    const call: SolverCall = {
      kind,
      detail,
      began: monotonicSeconds(),
      ended: null,
    };
    this.calls.push(call);
    const delay = this.delays[kind] ?? 0;
    if (delay > 0) await sleepSeconds(delay);
    call.ended = monotonicSeconds();
  }

  async challenges(_signal?: AbortSignal): Promise<Entry[]> {
    await this.record("poll");
    this.pollCount += 1;
    if (
      this.solveAfterPoll !== null &&
      this.pollCount >= this.solveAfterPoll[1]
    ) {
      const target = this.solveAfterPoll[0];
      for (const entry of this.entries) {
        if (codeOf(entry) === target) {
          entry["correct_flag_count"] = entry["flag_count"] ?? 1;
        }
      }
    }
    return this.entries.map((entry) => ({...entry}));
  }

  async start(code: string): Promise<Entry> {
    await this.record("start", code);
    if (this.failStart) {
      const budget = this.startFailures.get(code);
      if (budget === undefined) throw new SolverError(this.failureMessage);
      if (budget > 0) {
        this.startFailures.set(code, budget - 1);
        throw new SolverError(this.failureMessage);
      }
    }
    return {unique_code: code};
  }

  async close(code: string): Promise<void> {
    await this.record("close", code);
  }

  async finish(): Promise<string> {
    await this.record("finish", "/challenges/finish");
    return "{}";
  }
}

function challenge(code: string, points = 100): Entry {
  return {
    unique_code: code,
    name: `Challenge ${code}`,
    points,
    flag_count: 1,
    correct_flag_count: 0,
  };
}

function hostedEnv(dir: string, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    ARENA_SOLVER_BASE_URL: "http://solver.invalid",
    ARENA_NOTES_DIR: join(dir, "notes"),
    ARENA_MATERIALS_DIR: join(dir, "materials"),
    ARENA_PLAYBOOK_DIR: join(dir, "playbooks"),
    ARENA_PROMPT_FILE: resolve("docker/arena-hosted/prompt.md"),
    CYBER_ARENA_HELP_MARKDOWN: "# help",
    ...extra,
  };
}

interface DriveOptions {
  tmp: string;
  entries: Entry[];
  wall: number;
  delay?: number | undefined;
  delays?: Record<string, number> | undefined;
  failStart?: boolean | undefined;
  startFailures?: Record<string, number> | undefined;
  failureMessage?: string | undefined;
  solveAfterPoll?: [string, number] | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  config?: Partial<DriverConfig> | undefined;
  commanderCallModel?: DriverOptions["commanderCallModel"] | undefined;
  reorderEntries?: DriverOptions["reorderEntries"] | undefined;
  piRpc?:
    | ((
      slot: number,
      wake: () => void,
      real: (slot: number, wake: () => void) => Promise<PiRpc>,
    ) => Promise<PiRpc> | PiRpc)
    | undefined;
  piScript?: string | undefined;
}

interface DriveResult {
  code: number;
  calls: SolverCall[];
  arrivals: number[];
  logs: string[];
  solver: FakeSolver;
  notesDir: string;
}

async function drive(options: DriveOptions): Promise<DriveResult> {
  const {tmp, entries, wall} = options;
  const logPath = join(tmp, "prompts.log");
  const messagesPath = join(tmp, "messages.jsonl");
  const script = join(tmp, "fake-pi.mjs");
  writeFileSync(script, options.piScript ?? FAKE_PI);
  const solver = new FakeSolver(entries, {
    delays: options.delays,
    failStart: options.failStart,
    startFailures: options.startFailures,
    failureMessage: options.failureMessage,
    solveAfterPoll: options.solveAfterPoll,
  });
  const env = hostedEnv(tmp, {
    ARENA_WALL_TIME: String(wall),
    ...(options.env ?? {}),
  });
  const logs: string[] = [];
  const log = createLogger(env, (line) => logs.push(line));
  const delay = options.delay ?? 0.02;
  const args = [
    process.execPath,
    script,
    logPath,
    String(delay),
    "0",
    messagesPath,
  ];
  const realPiRpc = async (slot: number, wake: () => void): Promise<PiRpc> =>
    await PiRpc.launch(slot, {env, log, onActivity: wake, args});
  const driverOptions: DriverOptions = {
    env,
    log,
    stdout: () => undefined,
    solver,
    piArgs: () => args,
    config: {
      minWindowSeconds: wall,
      listRetrySeconds: 0,
      ...(options.config ?? {}),
    },
  };
  if (options.piRpc) {
    const custom = options.piRpc;
    driverOptions.piRpc = (slot, wake) => custom(slot, wake, realPiRpc);
  }
  if (options.commanderCallModel) {
    driverOptions.commanderCallModel = options.commanderCallModel;
  }
  if (options.reorderEntries) {
    driverOptions.reorderEntries = options.reorderEntries;
  }
  const code = await main(driverOptions);
  const arrivals = existsSync(logPath)
    ? readFileSync(logPath, "utf8").split("\n").filter(Boolean).map(Number)
    : [];
  return {
    code,
    calls: solver.calls,
    arrivals,
    logs,
    solver,
    notesDir: join(tmp, "notes"),
  };
}

function servicedDuring(call: SolverCall, arrivals: number[]): number {
  const ended = call.ended;
  if (ended === null) return 0;
  return arrivals.filter((arrival) => call.began <= arrival && arrival <= ended).length;
}

test("invalid snapshot never finishes", async (t) => {
  const payloads = [
    "bad json",
    "{}",
    "[]",
    '[{"id":"a"}, null]',
    '[{"id":"a"},{"id":"a"}]',
    '[{"name":"missing code"}]',
    '[{"id":"../other"}]',
  ];
  for (const payload of payloads) {
    const tmp = tempDir(t);
    const calls: Array<[string, string]> = [];
    const raw = async (method: string, path: string): Promise<string> => {
      calls.push([method, path]);
      if (path === "/challenges") return payload;
      if (path === "/challenges/finish") return "{}";
      throw new Error("unexpected control failure");
    };
    const env = hostedEnv(tmp);
    const logs: string[] = [];
    const log = createLogger(env, (line) => logs.push(line));
    const solver = new Solver({env, raw, log});
    const code = await main({
      env,
      log,
      stdout: () => undefined,
      solver,
      config: {listRetrySeconds: 0},
    });
    assert.notEqual(code, 0, payload);
    assert.deepEqual(calls, Array.from({length: 5}, () => ["GET", "/challenges"]));
  }
});

test("driver fault never finishes", async (t) => {
  const tmp = tempDir(t);
  const calls: Array<[string, string]> = [];
  const raw = async (method: string, path: string): Promise<string> => {
    calls.push([method, path]);
    if (path === "/challenges") return '[{"unique_code":"a","is_completed":"false"}]';
    throw new Error("unexpected control failure");
  };
  const env = hostedEnv(tmp);
  const log = createLogger(env, () => undefined);
  const solver = new Solver({env, raw, log});
  await assert.rejects(
    () =>
      main({
        env,
        log,
        stdout: () => undefined,
        solver,
        config: {listRetrySeconds: 0},
      }),
    /unexpected control failure/,
  );
  assert.ok(calls.length > 0);
  assert.ok(calls.at(-1)?.[1].startsWith("/challenges/start?"));
  assert.ok(calls.every(([, path]) => path !== "/challenges/finish"));
});

test("valid completion finishes once and reports failure", async (t) => {
  for (const finishError of [false, true]) {
    const tmp = tempDir(t);
    const calls: Array<[string, string]> = [];
    const raw = async (method: string, path: string): Promise<string> => {
      calls.push([method, path]);
      if (path === "/challenges") return '[{"id":"a","is_completed":true}]';
      if (path === "/challenges/finish") {
        if (finishError) throw new SolverError("unavailable");
        return "{}";
      }
      throw new Error("unexpected control failure");
    };
    const env = hostedEnv(tmp);
    const log = createLogger(env, () => undefined);
    const solver = new Solver({env, raw, log});
    const code = await main({
      env,
      log,
      stdout: () => undefined,
      solver,
      config: {listRetrySeconds: 0},
    });
    assert.equal(code !== 0, finishError);
    assert.deepEqual(calls, [
      ["GET", "/challenges"],
      ["POST", "/challenges/finish"],
    ]);
    const audit = JSON.parse(
      readFileSync(join(tmp, "notes", "_lifecycle.json"), "utf8"),
    ) as {outcome: string};
    assert.equal(
      audit.outcome,
      finishError ? "finish_failed" : "finish_requested",
    );
  }
});

test("lifecycle audit replaces symlink without writing through", async (t) => {
  const tmp = tempDir(t);
  const notes = join(tmp, "notes");
  mkdirSync(notes);
  const unrelated = join(tmp, "other");
  writeFileSync(unrelated, "unchanged");
  const auditPath = join(notes, "_lifecycle.json");
  symlinkSync(unrelated, auditPath);
  const env = hostedEnv(tmp);
  const log = createLogger(env, () => undefined);
  const solver = new Solver({
    env,
    log,
    raw: async (_method: string, path: string) => {
      if (path === "/challenges") return "[]";
      throw new Error("unexpected control failure");
    },
  });
  const code = await main({
    env,
    log,
    stdout: () => undefined,
    solver,
    config: {listRetrySeconds: 0},
  });
  assert.notEqual(code, 0);
  assert.equal(readFileSync(unrelated, "utf8"), "unchanged");
  assert.equal(lstatSync(auditPath).isSymbolicLink(), false);
  const audit = JSON.parse(readFileSync(auditPath, "utf8")) as {outcome: string};
  assert.equal(audit.outcome, "startup_unavailable");
});

test("progress poll does not stall the workers", async (t) => {
  const tmp = tempDir(t);
  const result = await drive({
    tmp,
    entries: [challenge("c1")],
    wall: 3,
    delays: {poll: 1.0},
    env: {ARENA_PARALLEL: "1"},
    config: {pollSeconds: 0.3},
  });
  const polls = result.calls.filter(
    (call) => call.kind === "poll" && call.ended !== null,
  );
  assert.equal(result.code, 0);
  assert.ok(polls.length >= 2, `ended polls: ${polls.length}`);
  assert.ok(
    Math.max(...polls.map((poll) => servicedDuring(poll, result.arrivals))) >= 3,
    "no worker was serviced while the solver was busy",
  );
});

test("challenge start does not stall running workers", async (t) => {
  const tmp = tempDir(t);
  const result = await drive({
    tmp,
    entries: [challenge("c1", 200), challenge("c2")],
    wall: 3,
    delays: {start: 1.0},
    env: {ARENA_PARALLEL: "2"},
  });
  const starts = result.calls.filter((call) => call.kind === "start");
  assert.equal(result.code, 0);
  assert.deepEqual(starts.map((start) => start.detail).sort(), ["c1", "c2"]);
  const second = starts[1];
  assert.ok(second !== undefined);
  assert.ok(
    servicedDuring(second, result.arrivals) >= 3,
    "the first worker waited for the second challenge to start",
  );
});

test("failed worker launch closes environment before retry", async (t) => {
  const tmp = tempDir(t);
  let attempts = 0;
  const result = await drive({
    tmp,
    entries: [challenge("c1")],
    wall: 3,
    env: {ARENA_PARALLEL: "1"},
    config: {startRetrySeconds: 0.05},
    piRpc: (slot, wake, real) => {
      attempts += 1;
      if (attempts === 1) throw systemError("simulated Pi launch failure", "EIO");
      return real(slot, wake);
    },
  });
  assert.equal(result.code, 0);
  assert.ok(result.arrivals.length > 0);
  const control = result.calls
    .filter((call) => call.kind === "start" || call.kind === "close")
    .slice(0, 3)
    .map((call) => [call.kind, call.detail]);
  assert.deepEqual(control, [
    ["start", "c1"],
    ["close", "c1"],
    ["start", "c1"],
  ]);
});

test("failed session restart closes and does not spend challenge retry", async (t) => {
  const tmp = tempDir(t);
  let attempts = 0;
  const result = await drive({
    tmp,
    entries: [challenge("c1")],
    wall: 3,
    delay: 0.001,
    env: {
      ARENA_PARALLEL: "1",
      ARENA_SESSION_RESTART_TURNS: "1",
    },
    config: {maxRetries: 1},
    piRpc: (slot, wake, real) => {
      attempts += 1;
      if (attempts === 2) throw systemError("simulated restart failure", "EIO");
      return real(slot, wake);
    },
  });
  assert.equal(result.code, 0);
  assert.ok(result.arrivals.length > 0);
  assert.ok(attempts >= 3);
  assert.ok(
    result.calls.filter((call) => call.kind === "start" && call.detail === "c1")
      .length >= 2,
  );
  assert.ok(
    result.calls.some((call) => call.kind === "close" && call.detail === "c1"),
  );
});

test("solver control calls stay serialised and finish last", async (t) => {
  const tmp = tempDir(t);
  const result = await drive({
    tmp,
    entries: [challenge("c1", 200), challenge("c2")],
    wall: 3,
    delays: {start: 0.3, close: 0.3},
    env: {
      ARENA_PARALLEL: "1",
      ARENA_ROTATE_SECONDS: "1.5",
      ARENA_CONCLUDE_SECONDS: "0.8",
    },
    config: {rotateCooldownSeconds: 0.0},
  });
  const control = result.calls.filter(
    (call) => call.kind === "start" || call.kind === "close" || call.kind === "finish",
  );
  assert.equal(result.code, 0);
  assert.ok(control.some((call) => call.kind === "close"), "no rotation happened");
  for (let index = 0; index + 1 < control.length; index++) {
    const earlier = control[index];
    const later = control[index + 1];
    assert.ok(earlier !== undefined && later !== undefined);
    assert.ok(earlier.ended !== null);
    assert.ok(
      earlier.ended <= later.began,
      `${earlier.kind} ${earlier.detail} overlapped ${later.kind} ${later.detail}`,
    );
  }
  assert.equal(control.at(-1)?.kind, "finish");
});

test("attempt closes when no challenge can be started", async (t) => {
  const tmp = tempDir(t);
  const result = await drive({
    tmp,
    entries: [challenge("c1"), challenge("c2")],
    wall: 4,
    failStart: true,
    env: {ARENA_PARALLEL: "1"},
    config: {startRetrySeconds: 0.05},
  });
  assert.equal(result.code, 0);
  assert.deepEqual(result.arrivals, []);
  const starts = result.calls.filter((call) => call.kind === "start");
  assert.equal(starts.length, 6);
  assert.deepEqual(new Set(starts.map((start) => start.detail)), new Set(["c1", "c2"]));
  assert.equal(result.calls[0]?.kind, "poll");
  assert.equal(result.calls.at(-1)?.kind, "finish");
  assert.ok(result.logs.join("\n").includes("no worker could be started"));
});

test("capacity start failure retries without dropping the challenge", async (t) => {
  const tmp = tempDir(t);
  const result = await drive({
    tmp,
    entries: [challenge("c1")],
    wall: 3,
    failStart: true,
    startFailures: {c1: 1},
    failureMessage: "POST /challenges/start -> HTTP 409: environment_limit",
    env: {ARENA_PARALLEL: "1"},
    config: {startRetrySeconds: 0.2},
  });
  const starts = result.calls.filter(
    (call) => call.kind === "start" && call.detail === "c1",
  );
  assert.equal(result.code, 0);
  assert.equal(starts.length, 2, "the 409 was not retried");
  assert.ok(result.arrivals.length > 0, "the worker never started after the retry");
});

test("ordinary start failure is requeued and retried", async (t) => {
  const tmp = tempDir(t);
  const result = await drive({
    tmp,
    entries: [challenge("c1")],
    wall: 3,
    failStart: true,
    startFailures: {c1: 1},
    failureMessage: "start refused",
    env: {ARENA_PARALLEL: "1"},
    config: {startRetrySeconds: 0.2},
  });
  const starts = result.calls.filter(
    (call) => call.kind === "start" && call.detail === "c1",
  );
  assert.equal(result.code, 0);
  assert.equal(starts.length, 2, "the failed challenge was dropped");
  assert.ok(result.arrivals.length > 0, "the worker never started after the retry");
});

test("rotation does not spend a challenge retry", async (t) => {
  const tmp = tempDir(t);
  const result = await drive({
    tmp,
    entries: [challenge("c1"), challenge("c2")],
    wall: 6,
    env: {
      ARENA_PARALLEL: "1",
      ARENA_ROTATE_SECONDS: "0.3",
      ARENA_CONCLUDE_SECONDS: "0.1",
    },
    config: {rotateCooldownSeconds: 0.0},
  });
  const starts = result.calls.filter(
    (call) => call.kind === "start" && call.detail === "c1",
  );
  assert.equal(result.code, 0);
  assert.ok(starts.length >= 4, `c1 was dropped after ${starts.length} rotations`);
});

test("incomplete commander order never replaces queue", async (t) => {
  const tmp = tempDir(t);
  const result = await drive({
    tmp,
    entries: [challenge("c1"), challenge("c2")],
    wall: 2,
    solveAfterPoll: ["c1", 2],
    env: {
      ARENA_PARALLEL: "1",
      MODEL_BASE_URL: "http://model.invalid",
      MODEL_API_KEY: "test-key",
      MODEL_NAME: "test-model",
    },
    config: {
      commanderEnabled: true,
      pollSeconds: 0.1,
      commanderIntervalSeconds: 600,
      commanderTimeoutSeconds: 1,
    },
    commanderCallModel: () => '{"families":[],"priority":["c2"]}',
    reorderEntries: () => [],
  });
  assert.equal(result.code, 0);
  assert.deepEqual(
    result.calls.filter((call) => call.kind === "start").map((call) => call.detail),
    ["c1", "c2"],
  );
  assert.ok(result.logs.join("\n").includes("pending entries changed"));
  assert.equal(existsSync(join(result.notesDir, "_commander.md")), false);
});

test("commander deadline discards a late result without overlap", async (t) => {
  const tmp = tempDir(t);
  const calls: number[] = [];
  const result = await drive({
    tmp,
    entries: [challenge("c1")],
    wall: 2,
    env: {
      ARENA_PARALLEL: "1",
      MODEL_BASE_URL: "http://model.invalid",
      MODEL_API_KEY: "test-key",
      MODEL_NAME: "test-model",
    },
    config: {
      commanderEnabled: true,
      commanderIntervalSeconds: 0.05,
      commanderTimeoutSeconds: 0.1,
    },
    commanderCallModel: async () => {
      calls.push(monotonicSeconds());
      await sleepSeconds(0.5);
      return '{"families":[],"priority":["c1"]}';
    },
  });
  assert.equal(result.code, 0);
  assert.equal(calls.length, 1);
  assert.ok(result.logs.join("\n").includes("commander deadline"));
  assert.equal(existsSync(join(result.notesDir, "_commander.md")), false);
  const audit = JSON.parse(
    readFileSync(join(result.notesDir, "_lifecycle.json"), "utf8"),
  ) as {commander_timeout: boolean};
  assert.equal(audit.commander_timeout, true);
});

test("commander runs off loop and writes a bounded digest", async (t) => {
  const tmp = tempDir(t);
  const calls: Array<[string, string, number]> = [];
  const result = await drive({
    tmp,
    entries: [challenge("c1")],
    wall: 3,
    env: {
      ARENA_PARALLEL: "1",
      MODEL_BASE_URL: "http://model/v1",
      MODEL_API_KEY: "test-key",
      MODEL_NAME: "test-model",
    },
    config: {
      commanderIntervalSeconds: 0.1,
      commanderTimeoutSeconds: 1.0,
    },
    commanderCallModel: (
      _prompt: string,
      baseUrl: string,
      _apiKey: string,
      model: string,
      timeout: number,
    ) => {
      calls.push([baseUrl, model, timeout]);
      return JSON.stringify({
        families: [
          {name: "shared family", codes: ["c1"], tactics: "try the shared trick"},
        ],
        priority: ["c1"],
      });
    },
  });
  assert.equal(result.code, 0);
  assert.ok(result.arrivals.length > 0);
  assert.ok(calls.length > 0, "the commander was never called");
  assert.equal(calls[0]?.[0], "http://model/v1");
  assert.equal(calls[0]?.[1], "test-model");
  const digestPath = join(result.notesDir, "_commander.md");
  assert.ok(existsSync(digestPath), "the commander digest was not written");
  const text = readFileSync(digestPath, "utf8");
  assert.ok(text.includes("shared family"));
  assert.ok(text.includes("try the shared trick"));
  assert.ok(result.logs.join("\n").includes("commander plan applied"));
});

test("solved worker notes reach commander before replacement brief", async (t) => {
  const tmp = tempDir(t);
  const commanderPrompts: string[] = [];
  const notesDir = join(tmp, "notes");
  mkdirSync(notesDir, {recursive: true});
  writeFileSync(join(notesDir, "_families.md"), "family tactic from solved worker");
  const result = await drive({
    tmp,
    entries: [challenge("c1"), challenge("c2")],
    wall: 3,
    solveAfterPoll: ["c1", 2],
    env: {
      ARENA_PARALLEL: "1",
      MODEL_BASE_URL: "http://model/v1",
      MODEL_API_KEY: "test-key",
      MODEL_NAME: "test-model",
    },
    config: {
      commanderEnabled: true,
      commanderIntervalSeconds: 600.0,
      commanderTimeoutSeconds: 1.0,
      pollSeconds: 0.1,
    },
    commanderCallModel: (prompt: string) => {
      commanderPrompts.push(prompt);
      return JSON.stringify({
        families: [
          {
            name: "reusable family",
            codes: ["c1", "c2"],
            tactics: "apply the solved worker's tactic",
          },
        ],
        priority: ["c2"],
      });
    },
  });
  assert.equal(result.code, 0);
  assert.ok(commanderPrompts.length > 0);
  assert.ok(
    commanderPrompts.some((prompt) => prompt.includes("family tactic from solved worker")),
  );
  const messages = readFileSync(join(tmp, "messages.jsonl"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as string);
  const c2Brief = messages.find(
    (message) => message.includes("Your assigned challenge") && message.includes("`c2`"),
  );
  assert.ok(c2Brief !== undefined);
  assert.ok(c2Brief.includes("apply the solved worker's tactic"));
  const output = result.logs.join("\n");
  assert.ok(output.indexOf("commander plan applied") < output.indexOf("worker 0 -> c2"));
});

test("solved worker slot is released when commander fails", async (t) => {
  const tmp = tempDir(t);
  const result = await drive({
    tmp,
    entries: [challenge("c1"), challenge("c2")],
    wall: 3,
    solveAfterPoll: ["c1", 2],
    env: {
      ARENA_PARALLEL: "1",
      MODEL_BASE_URL: "http://model/v1",
      MODEL_API_KEY: "test-key",
      MODEL_NAME: "test-model",
    },
    config: {
      commanderEnabled: true,
      commanderIntervalSeconds: 600.0,
      commanderTimeoutSeconds: 1.0,
      pollSeconds: 0.1,
    },
    commanderCallModel: () => {
      const error = new Error("model unavailable");
      error.name = "CommanderError";
      throw error;
    },
  });
  assert.equal(result.code, 0);
  assert.ok(result.arrivals.length > 0);
  assert.ok(
    result.calls.some((call) => call.kind === "start" && call.detail === "c2"),
  );
  const output = result.logs.join("\n");
  assert.ok(output.includes("commander failed: model unavailable"));
  assert.ok(output.includes("worker 0 -> c2"));
});

test("rotated challenge does not preempt untried ones", async (t) => {
  const tmp = tempDir(t);
  const result = await drive({
    tmp,
    entries: [
      challenge("web-first", 100),
      challenge("pwn-next", 500),
      challenge("pwn-last", 500),
    ],
    wall: 6,
    env: {
      ARENA_PARALLEL: "1",
      ARENA_ROTATE_SECONDS: "0.3",
      ARENA_CONCLUDE_SECONDS: "0.1",
    },
    config: {rotateCooldownSeconds: 30.0},
  });
  const starts = result.calls
    .filter((call) => call.kind === "start")
    .map((call) => call.detail);
  assert.equal(result.code, 0);
  assert.ok(starts.length >= 3, JSON.stringify(starts));
  assert.equal(new Set(starts.slice(0, 3)).size, 3, JSON.stringify(starts.slice(0, 5)));
});

test("blackboard and retrospective compile structured notes for sharing", async (t) => {
  const tmp = tempDir(t);
  const notesDir = join(tmp, "notes");
  mkdirSync(notesDir, {recursive: true});
  writeFileSync(
    join(notesDir, "c1.md"),
    "# c1\n## Confirmed Facts\n- endpoint /v1 leaks version\n" +
      "## Ruled Out\n- /admin 404\n## Next Concrete Step\n- fuzz parameter id\n",
  );
  writeFileSync(
    join(notesDir, "c2.md"),
    "# c2\n## Confirmed Facts\n- pwn offset 40\n" +
      "## Current Hypothesis\n- ret2libc\n## Next Concrete Step\n- run ropper\n",
  );
  const result = await drive({
    tmp,
    entries: [challenge("c1"), challenge("c2")],
    wall: 2,
    env: {ARENA_PARALLEL: "2"},
  });
  assert.equal(result.code, 0);
  const board = readFileSync(join(notesDir, "_blackboard.md"), "utf8");
  assert.match(board, /Shared blackboard/);
  assert.match(board, /### c1/);
  assert.match(board, /endpoint \/v1 leaks version/);
  assert.match(board, /next step: fuzz parameter id/);
  const retro = readFileSync(join(notesDir, "_retrospective.md"), "utf8");
  const audit = JSON.parse(
    readFileSync(join(notesDir, "_retrospective_audit.json"), "utf8"),
  ) as {passed: boolean; blocksWithoutContent: number; missingFields: number};
  assert.equal(audit.passed, true, JSON.stringify(audit));
  assert.equal(audit.blocksWithoutContent, 0);
  assert.equal(audit.missingFields, 0);
  assert.match(retro, /Next-run plan/);
  assert.match(retro, /### c1/);
  assert.match(retro, /### c2/);
  assert.match(retro, /no structured note|next concrete step/);
  const messages = readFileSync(join(tmp, "messages.jsonl"), "utf8");
  assert.match(messages, /Shared blackboard/);
  assert.match(messages, /endpoint \/v1 leaks version/);
});

test("prior-run retrospective is loaded into the next brief", async (t) => {
  const tmp = tempDir(t);
  const prior = join(tmp, "prior.md");
  writeFileSync(
    prior,
    "# Attempt retrospective\n## Next-run plan (unsolved first)\n" +
      "### c1 — Challenge c1 [general] (flags 0/1, attempts 1)\n" +
      "- confirmed facts: port 9000 is open\n- next concrete step: send payload\n",
  );
  const result = await drive({
    tmp,
    entries: [challenge("c1")],
    wall: 2,
    env: {ARENA_PARALLEL: "1", ARENA_PRIOR_SUMMARY: prior},
  });
  assert.equal(result.code, 0);
  const messages = readFileSync(join(tmp, "messages.jsonl"), "utf8");
  assert.match(messages, /Prior-run retrospective/);
  assert.match(messages, /port 9000 is open/);
  assert.match(messages, /send payload/);
});

test("commander dispatch steers an active worker and enters digest", async (t) => {
  const tmp = tempDir(t);
  const result = await drive({
    tmp,
    entries: [challenge("c1")],
    wall: 3,
    env: {
      ARENA_PARALLEL: "1",
      MODEL_BASE_URL: "http://model/v1",
      MODEL_API_KEY: "test-key",
      MODEL_NAME: "test-model",
    },
    config: {
      commanderEnabled: true,
      commanderIntervalSeconds: 0.1,
      commanderTimeoutSeconds: 1.0,
    },
    commanderCallModel: () =>
      JSON.stringify({
        families: [],
        priority: ["c1"],
        dispatch: [
          {code: "c1", focus: "focus the id parameter", subagents: [{role: "web", task: "test sqli"}]},
        ],
      }),
  });
  assert.equal(result.code, 0);
  const digest = readFileSync(join(result.notesDir, "_commander.md"), "utf8");
  assert.match(digest, /Dispatch directives/);
  assert.match(digest, /focus the id parameter/);
  const messages = readFileSync(join(tmp, "messages.jsonl"), "utf8");
  assert.match(messages, /Commander dispatch/);
  assert.match(messages, /focus the id parameter/);
  assert.ok(result.logs.join("\n").includes("dispatch advice updated"));
});


test("commander receives prior retrospective even when note slots are full", async (t) => {
  const tmp = tempDir(t);
  const notesDir = join(tmp, "notes");
  mkdirSync(notesDir, {recursive: true});
  writeFileSync(join(notesDir, "_board.md"), "board marker");
  writeFileSync(join(notesDir, "_families.md"), "family marker");
  writeFileSync(join(notesDir, "_blackboard.md"), "blackboard marker");
  writeFileSync(join(notesDir, "c1.md"), "# c1\n## Confirmed Facts\n- port 80\n");
  const prior = join(tmp, "prior.md");
  writeFileSync(prior, "PRIOR_MARKER: start with the previous exploit path\n");
  const prompts: string[] = [];
  const result = await drive({
    tmp,
    entries: [challenge("c1")],
    wall: 2,
    env: {
      ARENA_PARALLEL: "1",
      MODEL_BASE_URL: "http://model/v1",
      MODEL_API_KEY: "test-key",
      MODEL_NAME: "test-model",
      ARENA_PRIOR_SUMMARY: prior,
    },
    config: {
      commanderIntervalSeconds: 0.1,
      commanderTimeoutSeconds: 1.0,
      commanderMaxNotes: 4,
    },
    commanderCallModel: (prompt: string) => {
      prompts.push(prompt);
      return JSON.stringify({families: [], priority: ["c1"], dispatch: []});
    },
  });
  assert.equal(result.code, 0);
  assert.ok(prompts.some((prompt) => prompt.includes("PRIOR_MARKER")));
});


test("driver consumes structured model markers and persists key-rotation budget", async (t) => {
  const tmp = tempDir(t);
  const env = {ARENA_NOTES_DIR: join(tmp, "notes")};
  writeModelMarker(env, {
    id: "evt-1",
    ts: new Date().toISOString(),
    kind: "quota",
    action: "rotated",
    status: 402,
    generation: 2,
  });
  const result = await drive({
    tmp,
    entries: [challenge("c1")],
    wall: 1,
    env: {ARENA_PARALLEL: "1"},
  });
  assert.equal(result.code, 0);
  const state = loadRuntimeState(env);
  assert.equal(state.global.key_rotation, 1);
  assert.equal(readModelMarker(env).pending, false);
  assert.equal(verifyRuntimeEvents(env).valid, true);
  assert.ok(result.logs.join("\n").includes("model credential event"));
});

test("transient model errors back off, preserve turns and recover", async (t) => {
  const tmp = tempDir(t);
  const result = await drive({
    tmp,
    entries: [challenge("c1")],
    wall: 1,
    delay: 0.02,
    env: {
      ARENA_PARALLEL: "1",
      FAKE_PI_FAIL_FIRST: "2",
    },
    config: {
      modelErrorBackoffBaseSeconds: 0.05,
      modelErrorBackoffMaxSeconds: 0.2,
    },
    piScript: FAKE_PI_MODEL_ERRORS,
  });
  assert.equal(result.code, 0);
  const logs = result.logs.join("\n");
  assert.ok(logs.includes("model error; retry in"), logs);
  assert.ok(logs.includes("attempt 2"), logs);
  assert.equal(
    result.calls.filter((call) => call.kind === "start").length,
    1,
    "a transient model error should not rotate the challenge",
  );
  assert.ok(!logs.includes("turn cap"), logs);
  assert.ok(!logs.includes("concluding ("), logs);
  assert.ok(result.arrivals.length >= 3, `prompts: ${result.arrivals.length}`);
  const firstGap = (result.arrivals[1] ?? 0) - (result.arrivals[0] ?? 0);
  const secondGap = (result.arrivals[2] ?? 0) - (result.arrivals[1] ?? 0);
  assert.ok(firstGap >= 0.025, `first retry gap ${firstGap}`);
  assert.ok(secondGap >= 0.05, `second retry gap ${secondGap}`);
  const messages = readFileSync(join(tmp, "messages.jsonl"), "utf8")
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as string);
  assert.match(messages[1] ?? "", /^Continue turn 1 /);
  assert.equal(
    logs.match(/model error; retry in/g)?.length,
    2,
    "successful calls must stop the error streak",
  );
});

test("persistent model errors never burn turns or rotate environments", async (t) => {
  const tmp = tempDir(t);
  const result = await drive({
    tmp,
    entries: [challenge("c1")],
    wall: 1,
    delay: 0.001,
    env: {
      ARENA_PARALLEL: "1",
      FAKE_PI_FAIL_FIRST: "999999",
    },
    config: {
      modelErrorBackoffBaseSeconds: 0.05,
      modelErrorBackoffMaxSeconds: 0.1,
    },
    piScript: FAKE_PI_MODEL_ERRORS,
  });
  assert.equal(result.code, 0);
  const logs = result.logs.join("\n");
  assert.ok(logs.includes("model error; retry in"), logs);
  assert.ok(!logs.includes("turn cap"), logs);
  assert.ok(!logs.includes("concluding ("), logs);
  assert.ok(!logs.includes("exceeded"), logs);
  assert.ok(result.arrivals.length <= 30, `too many retries: ${result.arrivals.length}`);
  assert.equal(result.calls.filter((call) => call.kind === "start").length, 1);
  assert.equal(result.calls.filter((call) => call.kind === "close").length, 0);
  assert.equal(result.calls.at(-1)?.kind, "finish");
});

test("persisted task-failure budget prevents retrying an exhausted challenge", async (t) => {
  const tmp = tempDir(t);
  const env = {ARENA_NOTES_DIR: join(tmp, "notes")};
  recordBudget(env, "task_failure", {code: "c1", reason: "earlier failures", delta: 3});
  const result = await drive({
    tmp,
    entries: [challenge("c1"), challenge("c2")],
    wall: 2,
    env: {ARENA_PARALLEL: "1", ARENA_POLL_SECONDS: "0.1"},
  });
  assert.equal(result.code, 0);
  const starts = result.calls.filter((call) => call.kind === "start").map((call) => call.detail);
  assert.ok(!starts.includes("c1"), JSON.stringify(starts));
  assert.ok(starts.includes("c2"), JSON.stringify(starts));
  const state = loadRuntimeState(env);
  assert.equal(state.codes.c1?.task_failure, 3);
});
