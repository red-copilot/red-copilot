import assert from "node:assert/strict";
import {test} from "node:test";
import {
  PiLineBuffer,
  PiRpc,
  beginHandoff,
  handoffAction,
  handoffExpired,
  promptCommand,
  steeringModeCommand,
  Worker,
} from "../../src/harness/hosted/worker.mts";
import type {WorkerAgent} from "../../src/harness/hosted/worker.mts";

test("line buffer discards long partial lines until the next newline", () => {
  const buffer = new PiLineBuffer(4);
  assert.deepEqual(buffer.consume(Buffer.from("12345")), []);
  assert.equal(buffer.discardPartial, true);
  assert.equal(buffer.buffer.length, 0);
  assert.deepEqual(buffer.consume(Buffer.from("still")), []);
  assert.deepEqual(
    buffer.consume(Buffer.from("xx\nok\nnext\n")).map((line) => line.toString()),
    ["ok", "next"],
  );
  assert.equal(buffer.discardPartial, false);
});

test("PiRpc launch rejects empty commands and missing binaries", async () => {
  await assert.rejects(
    () => PiRpc.launch(0, {args: [], env: {}}),
    (error: unknown) => (error as NodeJS.ErrnoException).code === "EINVAL",
  );
  await assert.rejects(
    () => PiRpc.launch(0, {args: ["/nonexistent/pi-binary-for-test"], env: {}}),
  );
});

test("PiRpc launches with exactly the supplied scrubbed environment", async () => {
  const script =
    "process.stdout.write(JSON.stringify({" +
    "key: process.env.MODEL_API_KEY ?? null, " +
    "state: process.env.ARENA_STATE_DIR ?? null" +
    "}) + '\\n');";
  const savedKey = process.env.MODEL_API_KEY;
  const savedState = process.env.ARENA_STATE_DIR;
  process.env.MODEL_API_KEY = "host-only-secret";
  process.env.ARENA_STATE_DIR = "/host/private-state";
  let rpc: PiRpc | undefined;
  try {
    rpc = await PiRpc.launch(0, {
      args: [process.execPath, "-e", script],
      env: {PATH: process.env.PATH ?? ""},
    });
    const lines: string[] = [];
    for (let attempt = 0; attempt < 50 && lines.length === 0; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 40));
      lines.push(...rpc.readAvailable().map((line) => line.toString()));
    }
    const seen = JSON.parse(lines.find((line) => line.includes('"key"')) ?? "{}") as {
      key?: string | null;
      state?: string | null;
    };
    assert.equal(seen.key, null);
    assert.equal(seen.state, null);
  } finally {
    await rpc?.close();
    if (savedKey === undefined) delete process.env.MODEL_API_KEY;
    else process.env.MODEL_API_KEY = savedKey;
    if (savedState === undefined) delete process.env.ARENA_STATE_DIR;
    else process.env.ARENA_STATE_DIR = savedState;
  }
});

test("PiRpc sends commands, reads streamed lines and refuses writes after close", async () => {
  const script = "process.stdin.setEncoding('utf8');process.stdin.on('data',d=>process.stdout.write(d));";
  const rpc = await PiRpc.launch(0, {
    args: [process.execPath, "-e", script],
    env: {},
  });
  try {
    rpc.prompt("hello");
    const lines: string[] = [];
    for (let attempt = 0; attempt < 50 && lines.length === 0; attempt++) {
      await new Promise((resolve) => setTimeout(resolve, 40));
      lines.push(...rpc.readAvailable().map((line) => line.toString()));
    }
    assert.ok(lines.some((line) => line.includes('"type":"prompt"') && line.includes("hello")));
    assert.equal(rpc.poll(), null);
    rpc.steer("turn");
    rpc.abort();
    rpc.send(steeringModeCommand());
  } finally {
    await rpc.close();
  }
  assert.notEqual(rpc.poll(), null);
  await rpc.close();
  assert.throws(
    () => rpc.prompt("after"),
    (error: unknown) => (error as NodeJS.ErrnoException).code === "EPIPE",
  );
  const parsed = JSON.parse(JSON.stringify(promptCommand("x"))) as {type: string; id: string};
  assert.equal(parsed.type, "prompt");
  assert.ok(parsed.id);
});

test("handoff logs a failed steer and expires immediately", () => {
  const logs: string[] = [];
  const failing: WorkerAgent = {
    prompt() {},
    steer() {
      const error = new Error("closed") as NodeJS.ErrnoException;
      error.code = "EPIPE";
      throw error;
    },
    close() {},
  };
  const worker = new Worker(0, {unique_code: "c1"}, failing);
  beginHandoff(worker, "rotate", 10, 30, {
    env: {ARENA_NOTES_DIR: "/tmp"}, log: (message) => logs.push(message),
  });
  assert.equal(worker.pending, "rotate");
  assert.equal(worker.pendingDeadline, 10);
  assert.ok(handoffExpired(worker, 10));
  assert.ok(logs.some((line) => line.includes("conclude steer failed")));
  assert.equal(
    handoffAction(worker, 100, {queuePresent: true, rotateAt: 0}),
    null,
  );
  worker.pending = null;
  worker.lastChange = 0;
  worker.turns = 5;
  worker.lastProgressTurn = 0;
  worker.sessionRestarts = 3;
  assert.equal(
    handoffAction(worker, 100, {queuePresent: true, rotateAt: 50, maxSessionRestarts: 3}),
    "rotate",
  );
  assert.equal(handoffExpired(worker, 100), false);
});

test("beginHandoff rethrows non-system errors", () => {
  const broken: WorkerAgent = {
    prompt() {},
    steer() {
      throw new Error("bug");
    },
    close() {},
  };
  const worker = new Worker(0, {unique_code: "c1"}, broken);
  assert.throws(
    () => beginHandoff(worker, "rotate", 1, 1, {
      env: {}, log: () => undefined,
    }),
    /bug/,
  );
});
