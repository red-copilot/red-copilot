import assert from "node:assert/strict";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {test} from "node:test";
import * as command from "../../src/harness/agent/command.mts";
import * as environment from "../../src/harness/agent/environment.mts";
import * as mounts from "../../src/harness/agent/mounts.mts";
import {RpcEngine, encodeError} from "../../src/harness/agent/rpc.mts";
import * as util from "../../src/harness/agent/util.mts";
import type {BuildContainerInput} from "../../src/harness/agent/command.mts";
import type {Fields} from "../../src/harness/agent/util.mts";

function temp(t: {after(fn: () => void): void}): string {
  const dir = mkdtempSync(join(tmpdir(), "agent-ts-"));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  return dir;
}

test("agent util covers path, record and error helpers", () => {
  assert.equal(util.isRecord({}), true);
  assert.equal(util.isRecord(null), false);
  assert.equal(util.isRecord([]), false);
  assert.equal(util.agentError("x").name, "AgentError");
  assert.equal(util.valueError("y").name, "ValueError");
  assert.equal(util.errorWithName("Custom", "z").name, "Custom");
  assert.equal(util.joinPath("", "x"), "x");
  assert.equal(util.joinPath(".", "x"), "x");
  assert.equal(util.joinPath("/", "x"), "/x");
  assert.equal(util.joinPath("//", "x"), "//x");
  assert.equal(util.joinPath("/a/", "x"), "/a/x");
  assert.equal(util.joinPath("a", "/abs", "", "y"), "/abs/y");
  assert.equal(util.joinPath("a", "b"), "a/b");
  assert.equal(util.normalizePosixPath(""), ".");
  assert.equal(util.normalizePosixPath("."), ".");
  assert.equal(util.normalizePosixPath("/"), "/");
  assert.equal(util.normalizePosixPath("//"), "//");
  assert.equal(util.normalizePosixPath("///"), "/");
  assert.equal(util.normalizePosixPath("/a//b/"), "/a/b");
  assert.equal(util.normalizePosixPath("a/./b"), "a/b");
  assert.equal(util.normalizePosixPath("./a"), "a");
  assert.equal(util.normalizePosixPath("a/.."), "a/..");
  assert.equal(util.normalizePosixPath("a/../b"), "a/../b");
  assert.equal(util.pythonPathName("payloads/"), "payloads");
  assert.equal(util.pythonPathName("."), "");
  assert.equal(util.pythonPathName("/"), "");
  assert.equal(util.pythonPathName("//"), "");
  assert.equal(util.pythonPathName("a/b"), "b");
});

test("agent util resolves existing and missing paths", (t) => {
  const root = temp(t);
  const nested = join(root, "nested");
  mkdirSync(nested);
  assert.equal(util.resolvePath(join(root, "missing")), join(root, "missing"));
  assert.equal(util.resolvePath(root), root);
});

test("agent environment maps the task and gateway contract", () => {
  const env = environment.taskEnvironment({
    task_id: "task",
    objective: "desc",
    task_dir: "/task",
    run_dir: "/run/harness",
    environment_project: "project",
    seed: 7,
    network_profile: "benchmark-only",
    knowledge_dirs: ["/knowledge/a", "/knowledge/b"],
    shared_findings_file: "/run/harness-shared/shared-findings.md",
  });
  assert.deepEqual(env, {
    HARNESS_TASK_ID: "task",
    HARNESS_TASK_DIR: "/task",
    HARNESS_RUN_DIR: "/run/harness",
    HARNESS_OBJECTIVE: "desc",
    HARNESS_ENV_PROJECT: "project",
    HARNESS_EVENT_FILE: "/run/harness/agent.events.jsonl",
    HARNESS_WORLD_INBOX: "/run/harness/world.inbox.jsonl",
    HARNESS_WORLD_CONTEXT: "/run/harness/world.context.txt",
    HARNESS_SUBMISSION_INBOX: "/run/harness/submission.inbox.jsonl",
    HARNESS_FEEDBACK_FILE: "/run/harness/agent.feedback.jsonl",
    HARNESS_SUMMARY_FILE: "/run/harness/agent.summary.md",
    HARNESS_PROGRESS_FILE: "/run/harness/progress.json",
    HARNESS_NOTES_DIR: "/run/harness/notes",
    HARNESS_KNOWLEDGE_DIRS: "/knowledge/a:/knowledge/b",
    HARNESS_NETWORK_PROFILE: "benchmark-only",
    HARNESS_SEED: "7",
    HARNESS_SHARED_FINDINGS: "/run/harness-shared/shared-findings.md",
  });
  assert.deepEqual(env.HARNESS_RUN_DIR, "/run/harness");
  const plain = environment.taskEnvironment({
    task_id: "task",
    objective: "desc",
    task_dir: "/task",
    run_dir: "/run/harness",
    environment_project: null,
    seed: 1,
    network_profile: "unrestricted",
    knowledge_dirs: [],
    shared_findings_file: null,
  });
  assert.equal(plain.HARNESS_ENV_PROJECT, "");
  assert.equal(plain.HARNESS_KNOWLEDGE_DIRS, "");
  assert.equal("HARNESS_SHARED_FINDINGS" in plain, false);
  assert.deepEqual(environment.gatewayEnvironment("http://gateway", "token"), {
    HARNESS_GATEWAY_URL: "http://gateway",
    HARNESS_GATEWAY_TOKEN: "token",
    OPENAI_BASE_URL: "http://gateway/v1",
    OPENAI_API_KEY: "token",
  });
  assert.deepEqual(environment.passthroughEnvironment(["A"], {A: "1", B: "2"}), {A: "1"});
  assert.throws(
    () => environment.passthroughEnvironment(["MISSING"], {}),
    (error: unknown) => error instanceof Error &&
      error.name === "AgentError" &&
      error.message === "requested Pi environment variable is missing: MISSING",
  );
});

test("agent mounts plan knowledge roots and validate directories", (t) => {
  const root = temp(t);
  const first = join(root, "one", "payloads");
  const second = join(root, "two", "payloads");
  mkdirSync(first, {recursive: true});
  mkdirSync(second, {recursive: true});
  const plans = mounts.planKnowledgeMounts([first, second]);
  assert.deepEqual(plans, [
    [first, "/knowledge/payloads"],
    [second, "/knowledge/payloads-1"],
  ]);
  const custom = mounts.planKnowledgeMounts([first], "/custom");
  assert.deepEqual(custom, [[first, "/custom/payloads"]]);
  assert.deepEqual(mounts.planKnowledgeMounts([]), []);
  const file = join(root, "file.txt");
  writeFileSync(file, "x");
  assert.throws(
    () => mounts.planKnowledgeMounts([file]),
    (error: unknown) => error instanceof Error &&
      error.message === `knowledge root is not a directory: ${file}`,
  );
  assert.throws(
    () => mounts.planKnowledgeMounts([join(root, "missing")]),
    (error: unknown) => error instanceof Error &&
      error.message.startsWith("knowledge root is not a directory: "),
  );

  const extra = join(root, "extra");
  mkdirSync(extra);
  assert.deepEqual(
    mounts.validateExtraMounts([[extra, "/mnt/extra"]]),
    [[extra, "/mnt/extra"]],
  );
  assert.throws(
    () => mounts.validateExtraMounts([[extra, "relative"]]),
    (error: unknown) => error instanceof Error &&
      error.message === "extra container mount target must be absolute",
  );
  assert.throws(
    () => mounts.validateExtraMounts([[file, "/mnt"]]),
    (error: unknown) => error instanceof Error &&
      error.message === "extra container mount must be a real directory",
  );
  assert.throws(
    () => mounts.validateExtraMounts([[join(root, "missing"), "/mnt"]]),
    (error: unknown) => error instanceof Error &&
      error.message === "extra container mount must be a real directory",
  );
  const link = join(root, "link");
  symlinkSync(extra, link);
  assert.throws(
    () => mounts.validateExtraMounts([[link, "/mnt"]]),
    (error: unknown) => error instanceof Error &&
      error.message === "extra container mount must be a real directory",
  );
  assert.equal(mounts.validateSharedFindingsDir(extra), extra);
  assert.throws(
    () => mounts.validateSharedFindingsDir(file),
    (error: unknown) => error instanceof Error &&
      error.message === "shared findings directory must be a real directory",
  );
  assert.throws(
    () => mounts.validateSharedFindingsDir(link),
    (error: unknown) => error instanceof Error &&
      error.message === "shared findings directory must be a real directory",
  );
  assert.throws(
    () => mounts.validateSharedFindingsDir(join(root, "missing")),
    (error: unknown) => error instanceof Error &&
      error.message === "shared findings directory must be a real directory",
  );
});

test("agent command validates environment and proxy rules", () => {
  assert.equal(command.isReservedCredentialEnv("HARNESS_TOKEN"), true);
  assert.equal(command.isReservedCredentialEnv("tsec_api_key"), true);
  assert.equal(command.isReservedCredentialEnv("BENCHMARK_SECRET"), true);
  assert.equal(command.isReservedCredentialEnv("HARNESS_DEBUG"), false);
  assert.equal(command.isReservedCredentialEnv("MY_PASSWORD"), false);
  assert.equal(command.isReservedCredentialEnv("FOO_API_KEY"), false);
  assert.throws(
    () => command.validateContainerRequest(["HARNESS_API_KEY"], "unrestricted"),
    (error: unknown) => error instanceof Error &&
      error.name === "AgentError" &&
      error.message ===
        "container Agent cannot receive reserved credential environment variables",
  );
  assert.throws(
    () => command.validateContainerRequest(["HTTP_PROXY"], "offline"),
    (error: unknown) => error instanceof Error &&
      error.message ===
        "strict network profiles cannot pass Agent-configured proxy variables",
  );
  assert.doesNotThrow(() => command.validateContainerRequest(["HTTP_PROXY"], "unrestricted"));
  assert.doesNotThrow(() => command.validateContainerRequest(["HARNESS_DEBUG"], "offline"));
  assert.deepEqual(
    command.proxyEnvironmentOverrides("offline").slice(0, 4),
    ["-e", "HTTP_PROXY=", "-e", "HTTPS_PROXY="],
  );
  assert.equal(command.proxyEnvironmentOverrides("offline").length, 20);
  assert.deepEqual(command.proxyEnvironmentOverrides("unrestricted"), []);
});

test("agent hardened flags keep exact order", () => {
  assert.deepEqual(
    command.hardenedDockerFlags(256, "2g", "2"),
    [
      "--read-only",
      "--cap-drop",
      "ALL",
      "--security-opt",
      "no-new-privileges",
      "--pids-limit",
      "256",
      "--memory",
      "2g",
      "--cpus",
      "2",
    ],
  );
  assert.deepEqual(
    command.hardenedDockerFlags(512, "4g", "4", ["/tmp:x"]).slice(-2),
    ["--tmpfs", "/tmp:x"],
  );
});

function buildInput(root: string): BuildContainerInput {
  const taskDir = join(root, "task");
  const runDir = join(root, "run");
  const extraDir = join(root, "extra");
  const sharedDir = join(root, "shared");
  const knowledgeDir = join(root, "knowledge");
  for (const path of [taskDir, runDir, extraDir, sharedDir, knowledgeDir]) {
    mkdirSync(path, {recursive: true});
  }
  return {
    task_id: "task-1",
    objective: "find it",
    agent_task_dir: taskDir,
    run_dir: runDir,
    container_name: "agent-1",
    network: "bridge",
    user: "0:0",
    runtime: "runsc",
    network_profile: "unrestricted",
    environment_project: "proj",
    seed: 42,
    gateway_url: "http://gw:8765",
    gateway_token: "gw-token",
    host_gateway: true,
    spec_env: [["SPEC", "one"]],
    knowledge: [knowledgeDir],
    extra_mounts: [[extraDir, "/mnt/extra"]],
    shared_findings_dir: sharedDir,
    workdir: "/task",
    limits: {pids: 512, memory: "4g", cpus: "4", tmpfs: ["/tmp:rw,size=1m"]},
    extra_cap_add: ["NET_RAW"],
    extra_env: [["PI_TELEMETRY", "0"]],
    env_passthrough: ["PASSTHROUGH"],
    os_env: {PASSTHROUGH: "yes"},
    interactive: true,
    image_command: ["image:test", "pi", "--mode", "rpc"],
  };
}

test("agent command builder assembles full hardened Docker command", (t) => {
  const root = temp(t);
  const input = buildInput(root);
  const built = command.buildContainerCommand(input);
  assert.equal(built.shared_findings_dir, root + "/shared");
  const cmd = built.command;
  assert.deepEqual(cmd.slice(0, 15), [
    "docker",
    "create",
    "--rm",
    "--pull=never",
    "--name",
    "agent-1",
    "--user",
    "0:0",
    "--read-only",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--pids-limit",
    "512",
  ]);
  assert.equal(cmd[cmd.indexOf("--memory") + 1], "4g");
  assert.equal(cmd[cmd.indexOf("--cpus") + 1], "4");
  assert.deepEqual(cmd.slice(cmd.indexOf("--network") - 2, cmd.indexOf("--network") + 2), [
    "--tmpfs",
    "/tmp:rw,size=1m",
    "--network",
    "bridge",
  ]);
  assert.equal(cmd[cmd.indexOf("--runtime") + 1], "runsc");
  assert.deepEqual(
    cmd.filter((_value, index) => index > 0 && cmd[index - 1] === "--cap-add"),
    ["DAC_OVERRIDE", "FOWNER", "NET_RAW"],
  );
  assert.ok(cmd.includes("host.docker.internal:host-gateway"));
  assert.ok(cmd.includes(`${input.agent_task_dir}:/task:ro`));
  assert.ok(cmd.includes(`${input.run_dir}:/run/harness:rw`));
  assert.ok(cmd.includes(`${join(root, "extra")}:/mnt/extra:rw`));
  assert.ok(cmd.includes(`${join(root, "shared")}:/run/harness-shared:rw`));
  assert.ok(cmd.includes(`${join(root, "knowledge")}:/knowledge/knowledge:ro`));
  assert.deepEqual(cmd.slice(cmd.indexOf("-w"), cmd.indexOf("-w") + 2), ["-w", "/task"]);
  assert.ok(cmd.includes("HARNESS_KNOWLEDGE_DIRS=/knowledge/knowledge"));
  assert.ok(cmd.includes("HARNESS_SHARED_FINDINGS=/run/harness-shared/shared-findings.md"));
  assert.ok(cmd.includes("HARNESS_GATEWAY_URL=http://gw:8765"));
  assert.ok(cmd.includes("OPENAI_BASE_URL=http://gw:8765/v1"));
  assert.ok(cmd.includes("PI_TELEMETRY=0"));
  assert.ok(cmd.includes("SPEC=one"));
  assert.equal(cmd.includes("PASSTHROUGH=yes"), false);
  assert.ok(cmd.includes("-i"));
  assert.deepEqual(cmd.slice(-4), ["image:test", "pi", "--mode", "rpc"]);
  assert.equal(cmd.filter((item) => item === "PASSTHROUGH=yes").length, 0);
});

test("agent command builder handles minimal options and passthrough", (t) => {
  const root = temp(t);
  const input = buildInput(root);
  const minimal: BuildContainerInput = {
    ...input,
    runtime: null,
    gateway_url: null,
    gateway_token: null,
    host_gateway: false,
    extra_mounts: [],
    shared_findings_dir: null,
    extra_env: null,
    extra_cap_add: [],
    env_passthrough: ["PASSTHROUGH"],
    os_env: {PASSTHROUGH: "yes"},
    interactive: false,
    image_command: ["image:test"],
  };
  const built = command.buildContainerCommand(minimal);
  assert.equal(built.shared_findings_dir, null);
  assert.equal(built.command.includes("--runtime"), false);
  assert.equal(built.command.includes("-i"), false);
  assert.equal(built.command.includes("--add-host"), false);
  assert.equal(built.command.some((part) => part.endsWith("/run/harness-shared:rw")), false);
  assert.ok(built.command.includes("PASSTHROUGH=yes"));
  const strict: BuildContainerInput = {
    ...minimal,
    network_profile: "target-only",
    env_passthrough: [],
  };
  const strictCommand = command.buildContainerCommand(strict).command;
  assert.ok(strictCommand.includes("HTTP_PROXY="));
  assert.ok(strictCommand.includes("ALL_PROXY="));
  assert.throws(
    () => command.buildContainerCommand({...minimal, env_passthrough: ["MISSING"]}),
    (error: unknown) => error instanceof Error &&
      error.name === "AgentError" &&
      error.message === "requested Pi environment variable is missing: MISSING",
  );
});

test("agent command builder validates mounts and knowledge", (t) => {
  const root = temp(t);
  const input = buildInput(root);
  assert.throws(
    () => command.buildContainerCommand({...input, extra_mounts: [[join(root, "no"), "/x"]]}),
    (error: unknown) => error instanceof Error &&
      error.message === "extra container mount must be a real directory",
  );
  assert.throws(
    () => command.buildContainerCommand({...input, shared_findings_dir: join(root, "no")}),
    (error: unknown) => error instanceof Error &&
      error.message === "shared findings directory must be a real directory",
  );
  assert.throws(
    () => command.buildContainerCommand({...input, knowledge: [join(root, "no")]}),
    (error: unknown) => error instanceof Error &&
      error.message.startsWith("knowledge root is not a directory: "),
  );
});

test("agent RPC dispatches every operation and encodes errors", (t) => {
  const root = temp(t);
  const engine = new RpcEngine();
  const handle = (op: string, args?: unknown): unknown => engine.handle(op, args);
  assert.deepEqual(handle("ping", null), {ok: true});
  const taskEnv = handle("task_environment", {
    task_id: "t",
    objective: "o",
    task_dir: "/task",
    run_dir: "/run/harness",
    environment_project: null,
    seed: 1,
    network_profile: "unrestricted",
    knowledge_dirs: [],
    shared_findings_file: null,
  }) as Fields;
  assert.equal(taskEnv["HARNESS_TASK_ID"], "t");
  assert.deepEqual(handle("task_environment", {}), environment.taskEnvironment({
    task_id: "",
    objective: "",
    task_dir: "",
    run_dir: "",
    environment_project: null,
    seed: 0,
    network_profile: "",
    knowledge_dirs: [],
    shared_findings_file: null,
  }));
  const knowledge = join(root, "knowledge");
  mkdirSync(knowledge);
  assert.deepEqual(handle("plan_knowledge_mounts", {
    roots: [knowledge],
    container_root: "/k",
  }), [[knowledge, "/k/knowledge"]]);
  assert.deepEqual(handle("plan_knowledge_mounts", {roots: []}), []);
  assert.deepEqual(handle("gateway_environment", {
    gateway_url: "http://g",
    gateway_token: "t",
  }), {HARNESS_GATEWAY_URL: "http://g", HARNESS_GATEWAY_TOKEN: "t", OPENAI_BASE_URL: "http://g/v1", OPENAI_API_KEY: "t"});
  assert.deepEqual(handle("gateway_environment", {}), {
    HARNESS_GATEWAY_URL: "",
    HARNESS_GATEWAY_TOKEN: "",
    OPENAI_BASE_URL: "/v1",
    OPENAI_API_KEY: "",
  });
  assert.deepEqual(handle("passthrough_environment", {
    keys: ["A"],
    available: {A: "1", B: "2"},
  }), {A: "1"});
  assert.throws(
    () => handle("passthrough_environment", {keys: ["X"], available: {}}),
    /requested Pi environment variable is missing/,
  );
  assert.deepEqual(handle("hardened_docker_flags", {
    pids_limit: 1,
    memory: "1g",
    cpus: "1",
    tmpfs: ["/tmp:x"],
  }), [
    "--read-only",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--pids-limit",
    "1",
    "--memory",
    "1g",
    "--cpus",
    "1",
    "--tmpfs",
    "/tmp:x",
  ]);
  assert.equal(handle("validate_container_request", {
    reserved: [],
    network_profile: "unrestricted",
  }), null);
  assert.throws(
    () => handle("validate_container_request", {reserved: ["HARNESS_TOKEN"]}),
    /reserved credential/,
  );
  const extra = join(root, "extra");
  mkdirSync(extra);
  assert.deepEqual(handle("validate_extra_mounts", {
    mounts: [[extra, "/m"]],
  }), [[extra, "/m"]]);
  assert.equal(handle("validate_shared_findings_dir", {path: extra}), extra);
  const input = buildInput(root);
  input.gateway_url = null;
  input.gateway_token = null;
  input.env_passthrough = [];
  input.os_env = {};
  const built = handle("build_container_command", {
    task_id: input.task_id,
    objective: input.objective,
    agent_task_dir: input.agent_task_dir,
    run_dir: input.run_dir,
    container_name: input.container_name,
    network: input.network,
    user: input.user,
    runtime: input.runtime,
    network_profile: input.network_profile,
    environment_project: input.environment_project,
    seed: input.seed,
    gateway_url: input.gateway_url,
    gateway_token: input.gateway_token,
    host_gateway: input.host_gateway,
    spec_env: input.spec_env,
    knowledge: input.knowledge,
    extra_mounts: input.extra_mounts,
    shared_findings_dir: input.shared_findings_dir,
    workdir: input.workdir,
    limits: input.limits,
    extra_cap_add: input.extra_cap_add,
    extra_env: input.extra_env,
    env_passthrough: input.env_passthrough,
    os_env: input.os_env,
    interactive: input.interactive,
    image_command: input.image_command,
  }) as Fields;
  assert.ok(Array.isArray(built["command"]));
  assert.equal(built["shared_findings_dir"], join(root, "shared"));
  assert.equal(
    (handle("build_container_command", {}) as Fields)["shared_findings_dir"],
    null,
  );
  assert.throws(() => handle("unknown", {}), /unknown operation/);
  const error = encodeError(new Error("boom"));
  assert.deepEqual(error, {name: "Error", message: "boom"});
  assert.deepEqual(encodeError("plain"), {name: "Error", message: "plain"});
  const rpcError = new Error("value");
  rpcError.name = "ValueError";
  assert.deepEqual(encodeError(rpcError), {name: "ValueError", message: "value"});
});
