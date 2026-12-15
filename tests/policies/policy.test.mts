import assert from "node:assert/strict";
import {test} from "node:test";
import {
  DEFAULT_ALLOWED_TOOLS,
  DEFAULT_MAX_FILE_WRITE_BYTES,
  DEFAULT_MAX_TOOL_OUTPUT_BYTES,
  allowsPolicy,
  normalizePolicy,
} from "../../src/harness/policy/logic.mts";
import {RpcEngine, encodeError} from "../../src/harness/policy/rpc.mts";

test("policy allow/deny decisions use allow-list and deny override", () => {
  assert.deepEqual([...DEFAULT_ALLOWED_TOOLS], ["file.read", "file.write"]);
  assert.equal(DEFAULT_MAX_TOOL_OUTPUT_BYTES, 65536);
  assert.equal(DEFAULT_MAX_FILE_WRITE_BYTES, 1048576);
  assert.equal(allowsPolicy(["file.read", "file.write"], [], "file.read"), true);
  assert.equal(allowsPolicy(["file.read", "file.write"], ["file.read"], "file.read"), false);
  assert.equal(allowsPolicy(["file.read"], [], "shell.exec"), false);
  assert.equal(allowsPolicy(["file.read"], [], null), false);
  assert.equal(allowsPolicy(["file.read"], [], 1), false);
});

test("policy normalization applies defaults, bounds and rejections", () => {
  const defaults = normalizePolicy({});
  assert.deepEqual(defaults, {
    ok: true,
    policy: {
      allowed_tools: ["file.read", "file.write"],
      denied_tools: [],
      max_tool_output_bytes: 65536,
      max_file_write_bytes: 1048576,
    },
  });
  assert.deepEqual(normalizePolicy(null), {
    ok: false,
    field: "",
    message: "policy must be an object",
  });
  assert.deepEqual(normalizePolicy([]), {
    ok: false,
    field: "",
    message: "policy must be an object",
  });
  const custom = normalizePolicy({
    allowed_tools: ["file.read", "file.read", "net.lookup"],
    denied_tools: ["net.lookup", "net.lookup"],
    max_tool_output_bytes: 1024,
    max_file_write_bytes: 16777216,
    unknown: true,
  });
  assert.deepEqual(custom, {
    ok: true,
    policy: {
      allowed_tools: ["file.read", "net.lookup"],
      denied_tools: ["net.lookup"],
      max_tool_output_bytes: 1024,
      max_file_write_bytes: 16777216,
    },
  });
  assert.equal(
    normalizePolicy({max_tool_output_bytes: 1048576, max_file_write_bytes: 1}).ok,
    true,
  );

  assert.deepEqual(normalizePolicy({allowed_tools: "file.read"}), {
    ok: false,
    field: "allowed_tools",
    message: "allowed_tools must be a list of strings",
  });
  assert.deepEqual(normalizePolicy({allowed_tools: [1]}), {
    ok: false,
    field: "allowed_tools",
    message: "allowed_tools must be a list of strings",
  });
  assert.deepEqual(normalizePolicy({denied_tools: "file.read"}), {
    ok: false,
    field: "denied_tools",
    message: "denied_tools must be a list of strings",
  });
  for (const value of [1023, 1048577, 1.5, "1024", true, null]) {
    assert.deepEqual(normalizePolicy({max_tool_output_bytes: value}), {
      ok: false,
      field: "max_tool_output_bytes",
      message: "max_tool_output_bytes must be an integer between 1024 and 1048576",
    });
  }
  for (const value of [0, 16777217, 1.5, "1", false, null]) {
    assert.deepEqual(normalizePolicy({max_file_write_bytes: value}), {
      ok: false,
      field: "max_file_write_bytes",
      message: "max_file_write_bytes must be an integer between 1 and 16777216",
    });
  }
});

test("policy RPC dispatches and encodes errors", () => {
  const engine = new RpcEngine();
  assert.deepEqual(engine.handle("ping", {}), {ok: true});
  assert.equal(
    engine.handle("allows", {
      allowed: ["file.read"],
      denied: ["file.write"],
      tool: "file.read",
    }),
    true,
  );
  assert.equal(engine.handle("allows", null), false);
  assert.equal(
    engine.handle("allows", {allowed: ["file.read"], denied: [], tool: 1}),
    false,
  );
  assert.equal(
    engine.handle("allows", {allowed: "file.read", denied: "x", tool: "file.read"}),
    false,
  );
  assert.deepEqual(engine.handle("normalize_policy", {data: {}}), normalizePolicy({}));
  assert.deepEqual(engine.handle("normalize_policy", null), normalizePolicy(null));
  assert.throws(() => engine.handle("bogus", {}), /unknown operation/);
  assert.deepEqual(encodeError(new Error("bad")), {name: "Error", message: "bad"});
  assert.deepEqual(encodeError(123), {name: "Error", message: "123"});
});
