import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {test} from "node:test";
import {fileURLToPath} from "node:url";

function cliPath(): string {
  return fileURLToPath(new URL("../../src/harness/cli/cli.mjs", import.meta.url));
}

test("cli entry serves JSON-lines RPC and skips blank lines", () => {
  const input = [
    "",
    "   ",
    JSON.stringify({id: 1, op: "ping", args: {}}),
    JSON.stringify({op: "ping", args: {}}),
    JSON.stringify({id: 2, op: "bogus", args: {}}),
    "not-json",
  ].join("\n") + "\n";
  const result = spawnSync(
    process.execPath,
    ["--disable-warning=ExperimentalWarning", cliPath(), "--rpc"],
    {input, encoding: "utf8"},
  );
  assert.equal(result.status, 0, result.stderr);
  const lines = result.stdout.trim().split("\n").map((line) =>
    JSON.parse(line) as Record<string, unknown>);
  assert.equal(lines.length, 4);
  assert.deepEqual(lines[0], {id: 1, ok: true, result: {ok: true}});
  assert.deepEqual(lines[1], {id: null, ok: true, result: {ok: true}});
  assert.equal(lines[2]?.["id"], 2);
  assert.equal(lines[2]?.["ok"], false);
  assert.equal(lines[3]?.["ok"], false);
});

test("cli entry also starts when executed directly without --rpc", () => {
  const input = JSON.stringify({id: 7, op: "validate_message", args: {
    task_id: "task-1", api_version: "harness/v1",
  }}) + "\n";
  const result = spawnSync(
    process.execPath,
    ["--disable-warning=ExperimentalWarning", cliPath()],
    {input, encoding: "utf8"},
  );
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout.trim()), {
    id: 7,
    ok: true,
    result: "valid: task-1 (harness/v1)",
  });
});
