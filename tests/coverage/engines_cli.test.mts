import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {test} from "node:test";
import {fileURLToPath} from "node:url";

test("progress and verification engine CLIs serve JSONL RPC", () => {
  const input = [
    "",
    "   ",
    JSON.stringify({id: 1, op: "ping", args: {}}),
    JSON.stringify({id: 2, op: "bogus", args: {}}),
    "{not-json",
  ].join("\n") + "\n";
  for (const name of [
    "progress",
    "budget",
    "verification",
    "action_verifier",
    "aci",
    "session",
    "trace",
    "tool_adapter",
  ]) {
    const cli = fileURLToPath(new URL(`../../src/harness/${name}/cli.mjs`, import.meta.url));
    const result = spawnSync(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", cli, "--rpc"],
      {input, encoding: "utf8"},
    );
    assert.equal(result.status, 0, `${name}: ${result.stderr}`);
    const lines = result.stdout.trim().split("\n").map((line) =>
      JSON.parse(line) as Record<string, unknown>);
    assert.equal(lines.length, 3, name);
    assert.deepEqual(lines[0], {id: 1, ok: true, result: {ok: true}});
    assert.equal(lines[1]?.["ok"], false);
    assert.equal(lines[2]?.["ok"], false);
  }
});
