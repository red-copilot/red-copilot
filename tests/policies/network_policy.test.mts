import assert from "node:assert/strict";
import {test} from "node:test";
import {
  AgentError,
  PROXY_ENV_NAMES,
  STRICT_PROFILES,
  finishTargetOnly,
  planEnforcement,
  proxyEnvironmentOverrides,
  rejectAgentProxyEnv,
  validateInspect,
} from "../../src/harness/network_policy/logic.mts";
import {RpcEngine, encodeError} from "../../src/harness/network_policy/rpc.mts";

const ID = "A".repeat(64);

test("proxy environment checks are case-insensitive and strict-profile only", () => {
  assert.deepEqual([...STRICT_PROFILES], ["offline", "target-only", "fully-offline"]);
  assert.equal(PROXY_ENV_NAMES.length, 10);
  for (const profile of ["offline", "target-only", "fully-offline"]) {
    assert.throws(
      () => rejectAgentProxyEnv(profile, ["unrelated", "http_proxy"]),
      (error: unknown) => error instanceof AgentError &&
        error.message === "strict network profiles cannot pass Agent-configured proxy variables",
    );
  }
  rejectAgentProxyEnv("benchmark-only", ["HTTP_PROXY"]);
  rejectAgentProxyEnv("unrestricted", []);
  rejectAgentProxyEnv("custom", ["Y"], ["custom"], ["x"]);
  assert.throws(() => rejectAgentProxyEnv("custom", ["X"], ["custom"], ["x"]), AgentError);
  rejectAgentProxyEnv("other", ["X"], ["custom"], ["x"]);

  const overrides = proxyEnvironmentOverrides("target-only");
  assert.equal(overrides.length, 20);
  assert.deepEqual(overrides.slice(0, 4), ["-e", "HTTP_PROXY=", "-e", "HTTPS_PROXY="]);
  assert.deepEqual(proxyEnvironmentOverrides("unrestricted"), []);
  assert.deepEqual(proxyEnvironmentOverrides("custom", ["custom"], ["Only"]), [
    "-e",
    "Only=",
  ]);
});

test("inspect validation accepts only a 64-hex internal network id", () => {
  assert.equal(
    validateInspect("task_internal", "target-only", {
      returncode: 0,
      stdout: `${ID} true\n`,
    }),
    ID,
  );
  assert.equal(
    validateInspect("task_internal", "target-only", {
      returncode: 0,
      stdout: `${ID} TRUE\n`,
    }),
    ID,
  );
  const cases: [number, string][] = [
    [1, `${ID} true\n`],
    [0, `${ID}\n`],
    [0, `${ID} true extra\n`],
    [0, "not-a-network-id true\n"],
    [0, `${ID} false\n`],
    [0, ""],
  ];
  for (const [returncode, stdout] of cases) {
    assert.throws(
      () => validateInspect("task_internal", "target-only", {returncode, stdout}),
      (error: unknown) => error instanceof AgentError &&
        error.message.includes("target-only requires Docker network") &&
        error.message.includes("Internal=true"),
    );
  }
  for (const name of ["a'b", 'a"b\\c', "a'b\"c", "line\r\n\t\x7f"]) {
    assert.throws(
      () => validateInspect(name, "purpose", {returncode: 0, stdout: "bad true"}),
      AgentError,
    );
  }
});

test("enforcement plans fail closed and target-only finishes after inspection", () => {
  assert.deepEqual(planEnforcement("benchmark-only", "task", false), {kind: "advisory"});
  assert.deepEqual(planEnforcement("offline", null, false), {
    kind: "networks",
    primary: "none",
    environment: null,
  });
  assert.deepEqual(planEnforcement("fully-offline", "task", false), {
    kind: "networks",
    primary: "none",
    environment: null,
  });
  assert.throws(
    () => planEnforcement("offline", null, true),
    (error: unknown) => error instanceof AgentError &&
      error.message === "fully-offline networking is incompatible with Gateway access",
  );
  assert.throws(
    () => planEnforcement("target-only", null, false),
    (error: unknown) => error instanceof AgentError &&
      error.message === "network profile 'target-only' requires an environment network",
  );
  assert.throws(() => planEnforcement("target-only", "", false), AgentError);
  assert.deepEqual(planEnforcement("target-only", "task", false), {
    kind: "inspect",
    network: "task",
    purpose: "target-only",
  });
  assert.throws(
    () => planEnforcement("mystery", "task", false, ["mystery"]),
    (error: unknown) => error instanceof AgentError &&
      error.message === "unsupported strict network profile: mystery",
  );
  assert.deepEqual(finishTargetOnly(ID, false), {primary: ID, environment: ID});
  assert.throws(
    () => finishTargetOnly(ID, true),
    (error: unknown) => error instanceof AgentError &&
      error.message === "target-only networking is incompatible with Gateway access",
  );
});

test("network policy RPC dispatches all operations and error shapes", () => {
  const engine = new RpcEngine();
  assert.deepEqual(engine.handle("ping", {}), {ok: true});
  assert.throws(() => engine.handle("reject_proxy_env", {
    profile: "offline",
    names: ["HTTP_PROXY"],
  }), AgentError);
  assert.throws(
    () => engine.handle("reject_proxy_env", {profile: "offline", names: ["http_proxy"]}),
    AgentError,
  );
  assert.equal(
    engine.handle("reject_proxy_env", {profile: "offline", names: "not-a-list"}),
    null,
  );
  assert.throws(() => engine.handle("reject_proxy_env", {
    profile: "custom",
    names: ["X"],
    strict_profiles: ["custom"],
    proxy_env_names: ["x"],
  }), AgentError);
  assert.equal(
    engine.handle("reject_proxy_env", {
      profile: "custom",
      names: ["Y"],
      strict_profiles: ["custom"],
      proxy_env_names: ["x"],
    }),
    null,
  );
  assert.deepEqual(engine.handle("proxy_overrides", {profile: "offline"}), [
    "-e", "HTTP_PROXY=", "-e", "HTTPS_PROXY=", "-e", "NO_PROXY=",
    "-e", "FTP_PROXY=", "-e", "ALL_PROXY=", "-e", "http_proxy=",
    "-e", "https_proxy=", "-e", "no_proxy=", "-e", "ftp_proxy=",
    "-e", "all_proxy=",
  ]);
  assert.deepEqual(engine.handle("proxy_overrides", null), []);
  assert.equal(engine.handle("validate_inspect", {
    name: "task",
    purpose: "target-only",
    returncode: 0,
    stdout: `${ID} true`,
  }), ID);
  assert.throws(
    () => engine.handle("validate_inspect", {
      name: "task",
      purpose: "target-only",
      returncode: 1,
      stdout: "",
    }),
    AgentError,
  );
  assert.throws(() => engine.handle("validate_inspect", null), AgentError);
  assert.deepEqual(engine.handle("plan", {
    profile: "offline",
    environment_network: null,
    gateway_enabled: false,
  }), {kind: "networks", primary: "none", environment: null});
  assert.deepEqual(engine.handle("plan", {
    profile: "target-only",
    environment_network: "task",
    gateway_enabled: false,
  }), {kind: "inspect", network: "task", purpose: "target-only"});
  assert.deepEqual(engine.handle("plan", null), {kind: "advisory"});
  assert.deepEqual(engine.handle("finish_target_only", {
    environment_id: ID,
    gateway_enabled: false,
  }), {primary: ID, environment: ID});
  assert.throws(
    () => engine.handle("finish_target_only", {environment_id: ID, gateway_enabled: true}),
    AgentError,
  );
  assert.throws(() => engine.handle("bogus", {}), /unknown operation/);
  assert.deepEqual(encodeError(new Error("plain")), {name: "Error", message: "plain"});
  assert.deepEqual(encodeError("string"), {name: "Error", message: "string"});
  assert.deepEqual(encodeError(new AgentError("a")), {name: "AgentError", message: "a"});
});
