import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {test} from "node:test";
import {fileURLToPath} from "node:url";

test("Pi adapter CLI serves JSONL requests and reports errors", () => {
  const cli = fileURLToPath(new URL("../../src/harness/pi_adapter/cli.mjs", import.meta.url));
  const input = [
    JSON.stringify({
      id: 1,
      op: "prompt.build",
      args: {system_prompt: "S", objective: "O", include_solver_protocol: false},
    }),
    "",
    "   ",
    "{not-json",
    JSON.stringify({id: 2, op: "unknown.op", args: {}}),
    JSON.stringify({
      id: 3,
      op: "config.pi_args",
      args: {pi: {model: "m"}, session_id: "../bad"},
    }),
  ].join("\n") + "\n";
  const result = spawnSync(
    process.execPath,
    ["--disable-warning=ExperimentalWarning", cli],
    {input, encoding: "utf8"},
  );
  assert.equal(result.status, 0);
  const responses = result.stdout.trim().split("\n").map((line) => JSON.parse(line));
  assert.equal(responses.length, 4);
  assert.deepEqual(responses[0], {id: 1, ok: true, result: "SO"});
  assert.equal(responses[1]["id"], null);
  assert.equal(responses[1]["ok"], false);
  assert.equal(responses[1]["error"]["name"], "SyntaxError");
  assert.equal(responses[2]["id"], 2);
  assert.equal(responses[2]["ok"], false);
  assert.equal(responses[2]["error"]["name"], "ValueError");
  assert.equal(responses[3]["id"], 3);
  assert.equal(responses[3]["ok"], false);
  assert.equal(responses[3]["error"]["name"], "AgentError");
});
