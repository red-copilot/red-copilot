import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {test} from "node:test";
import {fileURLToPath} from "node:url";

test("pi container engine CLI serves JSONL and encodes malformed input", () => {
  const cli = fileURLToPath(
    new URL("../../src/harness/pi_container/cli.mjs", import.meta.url),
  );
  const input = [
    "",
    JSON.stringify({id: 1, op: "ping", args: {}}),
    JSON.stringify({id: 2, op: "bogus", args: {}}),
    "not-json",
    "",
  ].join("\n") + "\n";
  const result = spawnSync(
    process.execPath,
    ["--disable-warning=ExperimentalWarning", cli, "--rpc"],
    {input, encoding: "utf8"},
  );
  assert.equal(result.status, 0, result.stderr);
  const lines = result.stdout.trim().split("\n").map((line) =>
    JSON.parse(line) as Record<string, unknown>);
  assert.equal(lines.length, 3);
  assert.deepEqual(lines[0], {id: 1, ok: true, result: {ok: true}});
  assert.equal(lines[1]?.["id"], 2);
  assert.equal(lines[1]?.["ok"], false);
  assert.equal((lines[1]?.["error"] as Record<string, unknown>)?.["name"], "ValueError");
  assert.equal(lines[2]?.["ok"], false);
  assert.equal((lines[2]?.["error"] as Record<string, unknown>)?.["name"], "SyntaxError");
});
