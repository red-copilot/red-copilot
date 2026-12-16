import assert from "node:assert/strict";
import {mkdtempSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {test} from "node:test";
import {
  finishedEvent,
  runtimeLabels,
  runtimePlan,
  startedEvent,
  startupState,
} from "../../src/harness/gateway_runtime/logic.mts";
import {RpcEngine as RuntimeRpc, encodeError as runtimeError} from "../../src/harness/gateway_runtime/rpc.mts";
import {buildReport} from "../../src/harness/preflight/logic.mts";
import * as collectModule from "../../src/harness/preflight/collect.mts";
import type {PreflightFacts} from "../../src/harness/preflight/logic.mts";
import {RpcEngine as PreflightRpc, encodeError as preflightError} from "../../src/harness/preflight/rpc.mts";
import {
  AgentError,
  assistantText,
  finalizeText,
  stubTask,
  validateSpec,
} from "../../src/harness/subagent/logic.mts";
import {RpcEngine as SubagentRpc, encodeError as subagentError} from "../../src/harness/subagent/rpc.mts";
import {
  EnvironmentError,
  composeCommand,
  composeError,
  projectName,
  providerPlan,
  stopPlan,
  validateResume,
} from "../../src/harness/environment/logic.mts";
import {RpcEngine as EnvRpc, encodeError as envError} from "../../src/harness/environment/rpc.mts";
import {capabilities} from "../../src/harness/execution/logic.mts";
import {RpcEngine as ExecRpc, encodeError as execError} from "../../src/harness/execution/rpc.mts";

function anyCall(engine: {handle(op: string, args: unknown): unknown}, op: string, args: unknown): any {
  return engine.handle(op, args);
}

test("gateway runtime plans paths, labels, startup state, and trace events", () => {
  assert.deepEqual(runtimePlan({
    run_dir: "/tmp/runs/run-1",
    input_price: 1,
    output_price: 2,
  }), {
    event_file: "/tmp/runs/run-1/events.jsonl",
    usage_event_path: "/tmp/runs/gateway.events.jsonl",
    listen_host: "0.0.0.0",
    pricing: {input_per_million_usd: 1, output_per_million_usd: 2},
  });
  assert.deepEqual(runtimePlan({run_dir: "run", input_price: 0, output_price: 0}), {
    event_file: "run/events.jsonl",
    usage_event_path: "gateway.events.jsonl",
    listen_host: "0.0.0.0",
    pricing: {input_per_million_usd: 0, output_per_million_usd: 0},
  });
  assert.deepEqual(runtimeLabels(8765), {
    url: "http://host.docker.internal:8765",
    thread_name: "harness-gateway-8765",
  });
  assert.deepEqual(startupState({alive: false, elapsed: 0}), {
    error: "gateway server exited during startup",
    sleep: 0.02,
  });
  assert.deepEqual(startupState({alive: true, elapsed: 5}), {
    error: "gateway server startup timed out",
    sleep: 0.02,
  });
  assert.deepEqual(startupState({alive: true, elapsed: 1}), {error: null, sleep: 0.02});
  assert.deepEqual(startedEvent({
    url: "http://host:1",
    listen_host: "0.0.0.0",
    model_upstream: "https://model.example",
    policy_path: "/tmp/policy.yaml",
  }), {
    type: "gateway.started",
    data: {
      url: "http://host:1",
      listen_host: "0.0.0.0",
      model_proxy: true,
      policy: "/tmp/policy.yaml",
    },
  });
  assert.deepEqual(startedEvent({
    url: "http://host:1",
    listen_host: "0.0.0.0",
    model_upstream: null,
    policy_path: null,
  }).data, {
    url: "http://host:1",
    listen_host: "0.0.0.0",
    model_proxy: false,
    policy: "default",
  });
  assert.deepEqual(finishedEvent("http://host:1"), {
    type: "gateway.finished",
    data: {url: "http://host:1"},
  });
  const engine = new RuntimeRpc();
  assert.deepEqual(anyCall(engine, "ping", {}), {ok: true});
  assert.equal(anyCall(engine, "runtime_plan", {run_dir: "/tmp/run"}).listen_host, "0.0.0.0");
  assert.equal(anyCall(engine, "runtime_labels", {port: 12}).url, "http://host.docker.internal:12");
  assert.equal(anyCall(engine, "startup_state", {alive: true, elapsed: 1}).error, null);
  assert.equal(anyCall(engine, "started_event", {
    url: "u",
    listen_host: "h",
    model_upstream: "m",
    policy_path: null,
  }).type, "gateway.started");
  assert.equal(anyCall(engine, "finished_event", {url: "u"}).type, "gateway.finished");
  for (const op of [
    "runtime_plan", "runtime_labels", "startup_state", "started_event", "finished_event",
  ]) {
    anyCall(engine, op, null);
  }
  assert.throws(() => anyCall(engine, "bogus", null), /unknown operation/);
  try {
    anyCall(engine, "bogus", null);
  } catch (error) {
    assert.equal(runtimeError(error).name, "ValueError");
  }
  assert.deepEqual(runtimeError(new Error("boom")), {name: "Error", message: "boom"});
  assert.deepEqual(runtimeError("text"), {name: "Error", message: "text"});
});

function facts(overrides: Partial<PreflightFacts> = {}): PreflightFacts {
  return {
    task_path: "/tmp/task/task.yaml",
    task_root: "/tmp/task",
    task_input_ok: true,
    environment_provider: "none",
    environment_manifest: null,
    environment_manifest_path: null,
    environment_manifest_is_file: false,
    verification_type: "python",
    verification_entrypoint: "verifier.py",
    verifier_path: "/tmp/task/verifier.py",
    verifier_is_file: true,
    verifier_image: "",
    verifier_image_available: false,
    require_tsec: false,
    tsec_sdk_available: false,
    tsec_base_url_env: "BENCHMARK_BASE_URL",
    tsec_base_url_present: false,
    tsec_token_env: "BENCHMARK_TOKEN",
    tsec_token_present: false,
    agent_image: "pi:test",
    agent_image_available: true,
    agent_task_inputs_error: null,
    gateway_enabled: false,
    model_upstream: null,
    pi_provider: null,
    agent_env_nonempty: [],
    pi_env_passthrough: [],
    passthrough_host_nonempty: [],
    network_profile: "unrestricted",
    agent_network: "none",
    ...overrides,
  };
}

const checkNamed = (
  report: ReturnType<typeof buildReport>,
  name: string,
): {name: string; ok: boolean; detail: string} => {
  const found = report.checks.find((check) => check.name === name);
  assert.ok(found, `missing check ${name}`);
  return found;
};

test("preflight report validates task inputs, images, tsec env, and credentials", () => {
  const baseline = buildReport(facts());
  assert.equal(baseline.ready, true);
  assert.deepEqual(baseline.checks.map((check) => check.name), [
    "task_input", "verifier", "agent_image", "agent_task_inputs", "network_policy",
  ]);
  assert.equal(checkNamed(baseline, "task_input").detail, "/tmp/task/task.yaml");

  const compose = facts({
    environment_provider: "docker-compose",
    environment_manifest: "compose.yaml",
    environment_manifest_path: "/tmp/task/sub/compose.yaml",
    environment_manifest_is_file: true,
  });
  const composeReport = buildReport(compose);
  assert.equal(checkNamed(composeReport, "environment_manifest").ok, true);
  assert.equal(
    checkNamed(composeReport, "environment_manifest").detail,
    "/tmp/task/sub/compose.yaml",
  );
  for (const bad of [
    facts({environment_provider: "docker-compose", environment_manifest: "compose.yaml",
      environment_manifest_path: "/tmp/task/compose.yaml", environment_manifest_is_file: false}),
    facts({environment_provider: "docker-compose", environment_manifest: "compose.yaml",
      environment_manifest_path: "/tmp/other/compose.yaml", environment_manifest_is_file: true}),
    facts({environment_provider: "docker-compose", environment_manifest: "",
      environment_manifest_path: "/tmp/task", environment_manifest_is_file: true}),
    facts({environment_provider: "docker-compose", environment_manifest: "compose.yaml",
      environment_manifest_path: null, environment_manifest_is_file: true}),
  ]) {
    const report = buildReport(bad);
    assert.equal(checkNamed(report, "environment_manifest").ok, false);
    assert.equal(
      checkNamed(report, "environment_manifest").detail,
      "environment manifest is missing or outside task directory",
    );
  }

  const missingVerifier = buildReport(facts({verifier_is_file: false}));
  assert.equal(checkNamed(missingVerifier, "verifier").ok, false);
  const outsideVerifier = buildReport(facts({verifier_path: "/tmp/other/verifier.py"}));
  assert.equal(checkNamed(outsideVerifier, "verifier").ok, false);
  const dockerVerifier = buildReport(facts({
    verification_type: "docker",
    verifier_image: "verifier:test",
    verifier_image_available: true,
  }));
  assert.equal(checkNamed(dockerVerifier, "verifier_image").ok, true);
  assert.equal(
    checkNamed(dockerVerifier, "verifier_image").detail,
    "local image available: verifier:test",
  );
  const missingImage = buildReport(facts({
    verification_type: "docker",
    verifier_image: "verifier:test",
    verifier_image_available: false,
  }));
  assert.equal(
    checkNamed(missingImage, "verifier_image").detail,
    "local image unavailable: verifier:test; build or load it before running",
  );
  const missingAgent = buildReport(facts({agent_image_available: false}));
  assert.match(checkNamed(missingAgent, "agent_image").detail, /local image unavailable: pi:test/);

  const tsecOk = buildReport(facts({
    require_tsec: true,
    tsec_sdk_available: true,
    tsec_base_url_env: "ALT_BASE_URL",
    tsec_base_url_present: true,
    tsec_token_env: "ALT_TOKEN",
    tsec_token_present: true,
  }));
  assert.equal(checkNamed(tsecOk, "tsec_sdk").ok, true);
  assert.equal(checkNamed(tsecOk, "tsec_base_url").detail, "ALT_BASE_URL is configured");
  assert.equal(
    checkNamed(tsecOk, "tsec_credential").detail,
    "ALT_TOKEN is configured (value is not displayed)",
  );
  const tsecMissing = buildReport(facts({require_tsec: true}));
  assert.match(checkNamed(tsecMissing, "tsec_sdk").detail, /install red-harness/);
  assert.match(checkNamed(tsecMissing, "tsec_base_url").detail, /BENCHMARK_BASE_URL is missing/);
  assert.match(checkNamed(tsecMissing, "tsec_credential").detail, /is missing/);

  const unsafe = buildReport(facts({agent_task_inputs_error: "bad link"}));
  assert.equal(checkNamed(unsafe, "agent_task_inputs").ok, false);
  assert.match(checkNamed(unsafe, "agent_task_inputs").detail, /bad link/);

  for (const [provider, key, present] of [
    ["OpenAI", "OPENAI_API_KEY", true],
    ["anthropic", "ANTHROPIC_API_KEY", true],
    ["google", "GEMINI_API_KEY", true],
    ["unknown", "NONE", false],
  ] as const) {
    const report = buildReport(facts({
      pi_provider: provider,
      agent_env_nonempty: [key],
    }));
    if (present) {
      assert.equal(checkNamed(report, "model_credential").ok, true);
      assert.match(checkNamed(report, "model_credential").detail, new RegExp(key));
    } else {
      assert.equal(report.checks.some((check) => check.name === "model_credential"), false);
    }
  }
  const passthrough = buildReport(facts({
    pi_provider: "openai",
    pi_env_passthrough: ["OPENAI_API_KEY"],
    passthrough_host_nonempty: ["OPENAI_API_KEY"],
  }));
  assert.equal(checkNamed(passthrough, "model_credential").ok, true);
  const passthroughMissing = buildReport(facts({
    pi_provider: "openai",
    pi_env_passthrough: ["OPENAI_API_KEY"],
    passthrough_host_nonempty: [],
  }));
  assert.equal(checkNamed(passthroughMissing, "model_credential").ok, false);
  assert.match(
    checkNamed(passthroughMissing, "model_credential").detail,
    /configure OPENAI_API_KEY in pi.env_passthrough/,
  );
  const gatewaySkipsCredential = buildReport(facts({
    gateway_enabled: true,
    model_upstream: "https://model.example",
    pi_provider: "openai",
  }));
  assert.equal(
    gatewaySkipsCredential.checks.some((check) => check.name === "model_credential"),
    false,
  );
});

test("preflight network policy reports topology errors and advisory profiles", () => {
  const offline = buildReport(facts({
    network_profile: "fully-offline",
    gateway_enabled: true,
    model_upstream: "https://model.example",
  }));
  const offlineCheck = checkNamed(offline, "network_policy");
  assert.equal(offlineCheck.ok, false);
  assert.match(offlineCheck.detail, /effective_agent_network=none/);
  assert.match(offlineCheck.detail, /fully-offline networking cannot use a Gateway/);

  const target = buildReport(facts({
    network_profile: "target-only",
    environment_provider: "none",
    gateway_enabled: true,
    model_upstream: null,
  }));
  const targetCheck = checkNamed(target, "network_policy");
  assert.equal(targetCheck.ok, false);
  assert.match(targetCheck.detail, /effective_agent_network=environment \(must be Docker-internal\)/);
  assert.match(targetCheck.detail, /target-only requires a Docker Compose environment network/);
  assert.match(targetCheck.detail, /target-only networking cannot use a Gateway/);
  assert.match(targetCheck.detail, /requires --model-upstream/);

  const targetOk = buildReport(facts({
    network_profile: "target-only",
    environment_provider: "docker-compose",
    agent_network: "environment",
  }));
  assert.equal(checkNamed(targetOk, "network_policy").ok, true);

  const advisory = buildReport(facts({network_profile: "benchmark-only"}));
  assert.equal(checkNamed(advisory, "network_policy").ok, true);
  assert.match(checkNamed(advisory, "network_policy").detail, /legacy profile is advisory/);

  const gatewayNoUpstream = buildReport(facts({gateway_enabled: true, model_upstream: ""}));
  assert.equal(checkNamed(gatewayNoUpstream, "network_policy").ok, false);
  assert.match(
    checkNamed(gatewayNoUpstream, "network_policy").detail,
    /Pi Gateway mode requires --model-upstream/,
  );

  const engine = new PreflightRpc();
  assert.deepEqual(anyCall(engine, "ping", {}), {ok: true});
  assert.equal(anyCall(engine, "report", facts()).ready, true);
  anyCall(engine, "report", null);
  assert.throws(() => anyCall(engine, "bogus", {}), /unknown operation/);
  try {
    anyCall(engine, "bogus", {});
  } catch (error) {
    assert.equal(preflightError(error).name, "ValueError");
  }
  assert.deepEqual(preflightError(new Error("e")), {name: "Error", message: "e"});
  assert.deepEqual(preflightError("s"), {name: "Error", message: "s"});
});

test("subagent parsing, validation, task payloads, and timeout text", () => {
  const raw = [
    "",
    JSON.stringify({type: "session", id: "s1"}),
    "not json",
    JSON.stringify({type: "message_end", message: {role: "user", content: []}}),
    JSON.stringify({type: "message_end", message: {role: "assistant", content: "bad"}}),
    JSON.stringify({
      type: "message_end",
      message: {
        role: "assistant",
        content: [
          {type: "toolCall", name: "bash"},
          {type: "text", text: "  first reply  "},
          {type: "text", text: "   "},
          {type: "text", text: 1},
          "not-a-block",
        ],
      },
    }),
    JSON.stringify({
      type: "message_end",
      message: {role: "assistant", content: [{type: "text", text: "FINDINGS: done"}]},
    }),
  ].join("\r\n");
  assert.equal(assistantText(raw), "first reply\n\nFINDINGS: done");
  assert.equal(assistantText(""), "");
  assert.equal(
    assistantText(JSON.stringify({
      type: "message_end",
      message: {role: "assistant", content: [{type: "text", text: "x"}]},
    })),
    "x",
  );

  assert.equal(validateSpec({has_pi: true, image: "pi:test"}), null);
  assert.throws(
    () => validateSpec({has_pi: false, image: "pi:test"}),
    (error: unknown) => error instanceof AgentError &&
      error.name === "AgentError" && error.message === "sub-agent requires a pi configuration",
  );
  assert.throws(
    () => validateSpec({has_pi: true, image: null}),
    (error: unknown) => error instanceof AgentError &&
      error.message === "sub-agent requires a container image",
  );
  assert.throws(() => validateSpec({has_pi: true, image: ""}), AgentError);

  const payload = stubTask({prompt: "PROMPT", objective: "task", timeout: 10.2});
  assert.deepEqual(payload, {
    apiVersion: "harness/v1",
    id: "subagent",
    name: "subagent",
    objective: {description: "PROMPT\n\nTask:\ntask\n\nWork in the current directory (/workspace)."},
    budgets: {wall_time: 11},
  });
  assert.deepEqual(stubTask({prompt: "P", objective: "o", timeout: 0.1}).budgets, {wall_time: 1});
  assert.equal(finalizeText({text: " partial ", timed_out: false}), " partial ");
  assert.equal(
    finalizeText({text: " partial ", timed_out: true}),
    "partial \n\n[sub-agent was killed at its time limit]",
  );
  assert.equal(
    finalizeText({text: "partial", timed_out: true}),
    "partial\n\n[sub-agent was killed at its time limit]",
  );

  const engine = new SubagentRpc();
  assert.deepEqual(anyCall(engine, "ping", {}), {ok: true});
  assert.equal(anyCall(engine, "assistant_text", {stdout: raw}), "first reply\n\nFINDINGS: done");
  assert.equal(anyCall(engine, "validate_spec", {has_pi: true, image: "img"}), null);
  assert.throws(
    () => anyCall(engine, "validate_spec", {has_pi: true, image: null}),
    AgentError,
  );
  assert.equal(anyCall(engine, "stub_task", {prompt: "P", objective: "o", timeout: 1}).id, "subagent");
  assert.equal(anyCall(engine, "finalize_text", {text: "x", timed_out: true}),
    "x\n\n[sub-agent was killed at its time limit]");
  for (const op of ["assistant_text", "stub_task", "finalize_text"]) {
    anyCall(engine, op, null);
  }
  assert.throws(() => anyCall(engine, "validate_spec", null), AgentError);
  assert.throws(() => anyCall(engine, "bogus", {}), /unknown operation/);
  try {
    anyCall(engine, "bogus", {});
  } catch (error) {
    assert.equal(subagentError(error).name, "ValueError");
  }
  assert.deepEqual(subagentError(new Error("e")), {name: "Error", message: "e"});
  assert.deepEqual(subagentError("s"), {name: "Error", message: "s"});
});

test("environment provider planning, compose commands, resume checks, and stop plans", () => {
  assert.deepEqual(providerPlan("none"), {kind: "none"});
  assert.deepEqual(providerPlan("docker-compose"), {kind: "docker-compose"});
  assert.throws(
    () => providerPlan("unknown"),
    (error: unknown) => error instanceof EnvironmentError &&
      error.message === "unsupported environment provider: unknown",
  );
  assert.equal(projectName("Run-Abc"), "rh_run_abc");
  assert.equal(projectName("A".repeat(60)).length, 48);
  assert.deepEqual(composeCommand("rh_x", "/tmp/compose.yaml", ["up", "-d"]), [
    "docker", "compose", "-p", "rh_x", "-f", "/tmp/compose.yaml", "up", "-d",
  ]);
  assert.equal(composeError(["up", "-d"], "  boom \n"), "docker compose up -d failed: boom");
  assert.equal(composeError([], ""), "docker compose  failed: ");
  assert.equal(validateResume("web\napi\n", "web\napi\nworker\n"), null);
  assert.throws(() => validateResume("", "web"), EnvironmentError);
  assert.throws(() => validateResume("web\napi\n", "web\n"), EnvironmentError);
  assert.equal(validateResume("web\r\n", "web\n"), null);
  assert.deepEqual(stopPlan(true), {args: ["stop"], timeout: 180});
  assert.deepEqual(stopPlan(false), {args: ["down", "-v", "--remove-orphans"], timeout: 180});

  const engine = new EnvRpc();
  assert.deepEqual(anyCall(engine, "ping", {}), {ok: true});
  assert.deepEqual(anyCall(engine, "provider_plan", {provider: "none"}), {kind: "none"});
  assert.equal(anyCall(engine, "project_name", {run_id: "A-B"}), "rh_a_b");
  assert.deepEqual(anyCall(engine, "compose_command", {
    project_name: "p",
    manifest: "m",
    args: ["up"],
  }), ["docker", "compose", "-p", "p", "-f", "m", "up"]);
  assert.equal(anyCall(engine, "compose_error", {args: ["x"], stderr: " err "}), "docker compose x failed: err");
  assert.equal(anyCall(engine, "validate_resume", {expected: "a", existing: "a\nb"}), null);
  assert.throws(
    () => anyCall(engine, "validate_resume", {expected: "", existing: "a"}),
    EnvironmentError,
  );
  assert.deepEqual(anyCall(engine, "stop_plan", {preserve_state: true}), {
    args: ["stop"],
    timeout: 180,
  });
  for (const op of ["project_name", "compose_command", "compose_error", "stop_plan"]) {
    anyCall(engine, op, null);
  }
  assert.throws(() => anyCall(engine, "provider_plan", null), EnvironmentError);
  assert.throws(() => anyCall(engine, "validate_resume", null), EnvironmentError);
  assert.throws(() => anyCall(engine, "provider_plan", {provider: "bad"}), EnvironmentError);
  assert.throws(() => anyCall(engine, "bogus", {}), /unknown operation/);
  try {
    anyCall(engine, "bogus", {});
  } catch (error) {
    assert.equal(envError(error).name, "ValueError");
  }
  assert.deepEqual(envError(new Error("e")), {name: "Error", message: "e"});
  assert.deepEqual(envError("s"), {name: "Error", message: "s"});
});

test("execution capabilities map probed executables and dispatch RPC calls", () => {
  assert.deepEqual(capabilities({docker: true, runsc: true, bwrap: false}), {
    docker: true,
    gvisor_runsc: true,
    pi: true,
    bwrap: false,
  });
  assert.deepEqual(capabilities({}), {
    docker: false,
    gvisor_runsc: false,
    pi: false,
    bwrap: false,
  });
  const engine = new ExecRpc();
  assert.deepEqual(anyCall(engine, "ping", {}), {ok: true});
  assert.deepEqual(anyCall(engine, "capabilities", {
    available: {docker: true, runsc: false, bwrap: true},
  }), {docker: true, gvisor_runsc: false, pi: true, bwrap: true});
  assert.deepEqual(anyCall(engine, "capabilities", null), {
    docker: false,
    gvisor_runsc: false,
    pi: false,
    bwrap: false,
  });
  assert.deepEqual(anyCall(engine, "capabilities", {available: {docker: true}}), {
    docker: true,
    gvisor_runsc: false,
    pi: true,
    bwrap: false,
  });
  assert.throws(() => anyCall(engine, "bogus", {}), /unknown operation/);
  try {
    anyCall(engine, "bogus", {});
  } catch (error) {
    assert.equal(execError(error).name, "ValueError");
  }
  assert.deepEqual(execError(new Error("e")), {name: "Error", message: "e"});
  assert.deepEqual(execError("s"), {name: "Error", message: "s"});
});

test("preflight collect probes files, env, and images through TS", () => {
  const {collectFacts, imageAvailableFromResult, localImageAvailable} = collectModule;
  assert.equal(imageAvailableFromResult({status: 0}), true);
  assert.equal(imageAvailableFromResult({status: 1}), false);
  assert.equal(imageAvailableFromResult({error: new Error("missing"), status: 0}), false);
  assert.equal(localImageAvailable("unlikely-image:never"), false);
  const root = mkdtempSync(join(tmpdir(), "preflight-collect-"));
  try {
    const taskFile = join(root, "task.yaml");
    writeFileSync(taskFile, "apiVersion: harness/v1\n", "utf8");
    const input = {
      task_path: taskFile,
      task_root: root,
      environment_provider: "docker-compose",
      environment_manifest: "compose.yaml",
      manifest_path: taskFile,
      verification_type: "docker",
      verification_entrypoint: "verifier.py",
      verifier_path: taskFile,
      verifier_image: "image:one",
      require_tsec: true,
      tsec_sdk_available: true,
      tsec_base_url_env: "ALT_BASE_URL",
      tsec_token_env: "ALT_TOKEN",
      agent_image: "agent:image",
      agent_task_inputs_error: null,
      gateway_enabled: false,
      model_upstream: null,
      pi_provider: "openai",
      agent_env_nonempty: ["OPENAI_API_KEY"],
      pi_env_passthrough: ["HOST_TOKEN", "EMPTY", "MISSING"],
      network_profile: "unrestricted",
      agent_network: "environment",
    };
    const probed: string[] = [];
    const collected = collectFacts(input, {
      env: {ALT_BASE_URL: "https://tsec", ALT_TOKEN: "tok", HOST_TOKEN: " set ", EMPTY: " "},
      imageProbe: (image) => {
        probed.push(image);
        return image.startsWith("agent");
      },
    });
    assert.equal(collected.task_input_ok, true);
    assert.equal(collected.environment_manifest_is_file, true);
    assert.equal(collected.verifier_is_file, true);
    assert.equal(collected.verifier_image_available, false);
    assert.equal(collected.agent_image_available, true);
    assert.equal(collected.tsec_base_url_present, true);
    assert.equal(collected.tsec_token_present, true);
    assert.deepEqual(collected.passthrough_host_nonempty, ["HOST_TOKEN"]);
    assert.deepEqual(probed, ["image:one", "agent:image"]);
    const missing = collectFacts({
      ...input,
      task_path: join(root, "absent"),
      manifest_path: null,
      verifier_path: join(root, "absent"),
      verification_type: "python",
      require_tsec: false,
      agent_task_inputs_error: "bad link",
    }, {env: {}, imageProbe: () => false});
    assert.equal(missing.task_input_ok, false);
    assert.equal(missing.environment_manifest_is_file, false);
    assert.equal(missing.verifier_is_file, false);
    assert.equal(missing.verifier_image_available, false);
    assert.equal(missing.tsec_sdk_available, false);
    assert.equal(missing.tsec_base_url_present, false);
    assert.equal(missing.tsec_token_present, false);
    const oldPath = process.env["PATH"];
    try {
      process.env["PATH"] = "";
      const defaults = collectFacts({...input, task_path: join(root, "absent"), manifest_path: null, verifier_path: root}, {env: {ALT_BASE_URL: "x"}});
      assert.equal(defaults.verifier_image_available, false);
      const noOptions = collectFacts({...input, task_path: taskFile, manifest_path: null, verifier_path: root});
      assert.equal(noOptions.task_input_ok, true);
    } finally {
      if (oldPath === undefined) delete process.env["PATH"];
      else process.env["PATH"] = oldPath;
    }
    const engine = new PreflightRpc();
    const rpcReport = anyCall(engine, "collect_report", {
      task_path: taskFile,
      task_root: root,
      verification_type: "python",
      verifier_path: taskFile,
      agent_task_inputs_error: null,
      pi_provider: null,
    });
    assert.equal(rpcReport.checks.some((check: {name: string; ok: boolean}) => check.name === "verifier" && check.ok), true);
    assert.equal(rpcReport.ready, false);
    const emptyReport = anyCall(engine, "collect_report", null);
    assert.equal(emptyReport.ready, false);
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
});
