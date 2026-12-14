// src/cli.mts
import { fileURLToPath as fileURLToPath2 } from "node:url";

// src/input.mts
import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
function requireValid(ok, message) {
  if (!ok) throw new Error(message);
}
function record(value, keys) {
  requireValid(value && typeof value === "object" && !Array.isArray(value), "\u9700\u8981 JSON \u5BF9\u8C61");
  requireValid(Object.keys(value).every((k) => keys.includes(k)), "\u9898\u5305\u5305\u542B\u4E0D\u652F\u6301\u7684\u5B57\u6BB5");
  return value;
}
function parsePuzzles(raw) {
  const batch = record(JSON.parse(raw), ["version", "challenges"]);
  requireValid(batch.version === 1, "\u4EC5\u652F\u6301\u7248\u672C 1");
  const items = batch.challenges;
  requireValid(Array.isArray(items) && items.length > 0 && items.length <= 16, "\u9898\u6570\u987B\u4E3A 1 \u5230 16");
  const used = /* @__PURE__ */ new Set();
  return items.map((item) => {
    const { id, text, prefix, answerSha256 } = record(item, ["id", "text", "prefix", "answerSha256"]);
    requireValid(
      typeof id === "string" && /^[a-zA-Z0-9_-]{1,48}$/.test(id) && !used.has(id),
      "\u9898\u53F7\u65E0\u6548\u6216\u91CD\u590D"
    );
    used.add(id);
    requireValid(typeof text === "string" && text.trim() && Buffer.byteLength(text) <= 4096 && !/[\uD800-\uDFFF]/u.test(text), "\u9898\u9762\u987B\u4E3A 1 \u5230 4096 \u5B57\u8282\u7684\u6709\u6548\u6587\u672C");
    const puzzle = { id, text: text.trim() };
    if (prefix !== void 0) {
      requireValid(
        typeof prefix === "string" && /^[a-zA-Z][a-zA-Z0-9_]{0,23}$/.test(prefix),
        "\u7B54\u6848\u524D\u7F00\u683C\u5F0F\u9519\u8BEF"
      );
      puzzle.prefix = prefix;
    }
    if (answerSha256 !== void 0) {
      requireValid(
        typeof answerSha256 === "string" && /^[a-f0-9]{64}$/i.test(answerSha256),
        "\u6458\u8981\u683C\u5F0F\u9519\u8BEF"
      );
      puzzle.answerSha256 = answerSha256.toLowerCase();
    }
    return puzzle;
  });
}
function readPuzzles(path, plain = false) {
  const fd = path === "-" ? 0 : openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (fd !== 0) requireValid(fstatSync(fd).isFile(), "\u4EC5\u63A5\u53D7\u666E\u901A\u6587\u4EF6");
    const data = Buffer.alloc(128 * 1024 + 1);
    let used = 0;
    while (used < data.length) {
      const n = readSync(fd, data, used, data.length - used, null);
      if (n === 0) break;
      used += n;
    }
    requireValid(used < data.length, "\u9898\u5305\u8D85\u8FC7 128 KiB");
    const raw = new TextDecoder("utf-8", { fatal: true }).decode(data.subarray(0, used));
    return parsePuzzles(plain ? JSON.stringify({ version: 1, challenges: [{ id: "text", text: raw }] }) : raw);
  } finally {
    if (fd !== 0) closeSync(fd);
  }
}

// src/solver.mts
import { createHash } from "node:crypto";

// src/codecs.mts
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";
function choices(text) {
  const compact = text.replace(/\s+/g, "");
  const kinds = [];
  if (/^[0-9a-f]+$/i.test(compact) && compact.length % 2 === 0) kinds.push("hex");
  if (/^[01]+$/.test(compact) && compact.length % 8 === 0) kinds.push("binary");
  if (/^[0-9]{1,3}(?:[ ,\s]+[0-9]{1,3})+$/.test(text)) kinds.push("decimal");
  if (/^[a-z0-9_+/-]{4,}={0,2}$/i.test(compact)) kinds.push("base64");
  if (/^[a-z2-7]{4,}={0,6}$/i.test(compact)) kinds.push("base32");
  if (/%[0-9a-f]{2}/i.test(text)) kinds.push("percent");
  if (/&(?:#\d{1,7}|#x[\da-f]{1,6}|[a-z]{2,31});/i.test(text)) kinds.push("html");
  if (/\\u[\da-f]{4}/i.test(text)) kinds.push("unicode");
  if (/\\x[\da-f]{2}/i.test(text)) kinds.push("hexEscape");
  if (text.startsWith("<~") && text.endsWith("~>")) kinds.push("ascii85");
  if (/[a-z]/i.test(text)) kinds.push("rot13");
  if (text.length > 1) kinds.push("reverse");
  return kinds;
}
function openDecoder() {
  const adapter = fileURLToPath(new URL("./decode.py", import.meta.url));
  const child = spawn("/usr/bin/python3", ["-I", "-S", "-B", adapter], {
    stdio: ["pipe", "pipe", "ignore"],
    env: { LANG: "C.UTF-8" },
    timeout: 1e4,
    killSignal: "SIGKILL"
  });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const replies = lines[Symbol.asyncIterator]();
  const stopped = new Promise((resolve) => {
    child.once("error", () => resolve(false));
    child.once("close", (code) => resolve(code === 0));
  });
  child.stdin.on("error", () => child.kill("SIGKILL"));
  return {
    async decode(texts) {
      const rows = texts.map((text) => ({ text, kinds: choices(text) }));
      child.stdin.write(JSON.stringify(rows) + "\n");
      const reply = await replies.next();
      requireValid(!reply.done, "\u672C\u5730\u89E3\u7801\u5668\u5F02\u5E38\u9000\u51FA");
      return validate(rows, JSON.parse(reply.value));
    },
    async close() {
      child.stdin.end();
      const ok = await stopped;
      lines.close();
      requireValid(ok, "\u672C\u5730\u89E3\u7801\u5668\u672A\u6B63\u5E38\u5B8C\u6210");
    }
  };
}
function validate(rows, output) {
  requireValid(Array.isArray(output) && output.length === rows.length, "\u89E3\u7801\u6279\u6B21\u4E0D\u5B8C\u6574");
  return rows.map(({ kinds }, i) => {
    const values = output[i];
    requireValid(Array.isArray(values) && values.length === kinds.length, "\u89E3\u7801\u7ED3\u679C\u4E0D\u5B8C\u6574");
    return kinds.flatMap((codec, j) => {
      const text = values[j];
      if (text === null) return [];
      requireValid(typeof text === "string" && Buffer.byteLength(text) <= 4096, "\u89E3\u7801\u8F93\u51FA\u65E0\u6548");
      return [{ codec, text }];
    });
  });
}
var Decoder = class {
  #process;
  #cache = /* @__PURE__ */ new Map();
  #requested = 0;
  async transform(texts) {
    this.#requested += texts.length;
    const unique = [...new Set(texts)].filter((text) => !this.#cache.has(text));
    if (unique.length) {
      this.#process ??= openDecoder();
      const steps = await this.#process.decode(unique);
      unique.forEach((text, i) => this.#cache.set(text, steps[i]));
    }
    return texts.map((text) => this.#cache.get(text));
  }
  get stats() {
    return {
      adapterStarts: Number(Boolean(this.#process)),
      decodedTexts: this.#cache.size,
      reusedTexts: this.#requested - this.#cache.size
    };
  }
  async close() {
    await this.#process?.close();
    this.#cache.clear();
  }
};

// src/solver.mts
var maxDepth = 5;
var maxTexts = 48;
var PuzzleState = class {
  puzzle;
  seen = /* @__PURE__ */ new Set();
  answers = /* @__PURE__ */ new Map();
  pattern;
  confirmed;
  limited = false;
  constructor(puzzle) {
    this.puzzle = puzzle;
    const prefix = puzzle.prefix ?? "(?:flag|[a-z0-9_]{0,20}ctf)";
    this.pattern = new RegExp(
      "(?<![a-zA-Z0-9_])" + prefix + "\\{[^{}\\r\\n]{1,200}\\}",
      puzzle.prefix ? "gu" : "giu"
    );
  }
  get done() {
    return Boolean(this.confirmed || !this.puzzle.answerSha256 && this.answers.size);
  }
  inspect({ text, steps }) {
    for (const [value] of text.matchAll(this.pattern)) {
      if (this.answers.has(value)) continue;
      if (this.puzzle.answerSha256 && this.puzzle.answerSha256 === createHash("sha256").update(value).digest("hex")) {
        this.confirmed = { value, steps };
        return;
      }
      if (this.answers.size < 8) this.answers.set(value, { value, steps });
      else this.limited = true;
    }
  }
  report() {
    const answers = this.confirmed ? [this.confirmed] : Array.from(this.answers.values());
    let status = "unsolved";
    if (this.confirmed) status = "verified";
    else if (answers.length && this.puzzle.answerSha256) status = "mismatch";
    else if (answers.length > 1) status = "ambiguous";
    else if (answers.length) status = "candidate";
    return { id: this.puzzle.id, status, answers, textsChecked: this.seen.size, limited: this.limited };
  }
};
async function decodeBatch(puzzles, decoder) {
  const states = puzzles.map((p) => new PuzzleState(p));
  let layer = states.map((state) => ({ state, text: state.puzzle.text, steps: [] }));
  for (const item of layer) item.state.seen.add(item.text);
  for (let depth = 0; layer.length; depth++) {
    for (const item of layer) item.state.inspect(item);
    const pending = layer.filter(({ state }) => !state.done);
    if (!pending.length) break;
    if (depth === maxDepth) {
      for (const item of pending) item.state.limited = true;
      break;
    }
    const next = [];
    const results = await decoder.transform(pending.map((item) => item.text));
    for (const [index, { state, steps }] of pending.entries()) {
      for (const { text, codec } of results[index]) {
        if (state.seen.has(text)) continue;
        if (state.seen.size >= maxTexts) {
          state.limited = true;
          continue;
        }
        state.seen.add(text);
        next.push({ state, text, steps: [...steps, codec] });
      }
    }
    layer = next;
  }
  return states.map((s) => s.report());
}
async function solve(puzzles) {
  const decoder = new Decoder();
  try {
    const results = await decodeBatch(puzzles, decoder);
    const verified = results.filter((r) => r.status === "verified").length;
    return { version: 1, total: results.length, verified, results, stats: decoder.stats };
  } finally {
    await decoder.close();
  }
}

// src/cli.mts
var args = process.argv.slice(2);
try {
  const plain = args[0] === "--text";
  if (plain) args.shift();
  requireValid(
    args.length <= 1 && (!plain || args.length === 1 && args[0] !== "--demo"),
    "\u7528\u6CD5 ./run.sh [--demo | \u9898\u5305.json | - | --text \u6587\u4EF6\u6216-]"
  );
  const arg = args[0] ?? "--demo";
  const path = arg === "--demo" ? fileURLToPath2(new URL("./demo.json", import.meta.url)) : arg;
  const report = await solve(readPuzzles(path, plain));
  process.stdout.write(JSON.stringify(report, null, 2) + "\n");
} catch (error) {
  const message = error instanceof SyntaxError ? "JSON \u683C\u5F0F\u9519\u8BEF" : error instanceof Error && !("code" in error) ? error.message : "\u65E0\u6CD5\u8BFB\u53D6\u9898\u5305\u6216\u542F\u52A8\u89E3\u7801\u5668";
  process.stderr.write(message + "\n");
  process.exitCode = 2;
}
