import assert from "node:assert/strict";
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {test} from "node:test";
import * as docker from "../../src/harness/verifier/docker.mts";
import * as errors from "../../src/harness/verifier/errors.mts";
import * as result from "../../src/harness/verifier/result.mts";
import {RpcEngine, encodeError} from "../../src/harness/verifier/rpc.mts";
import * as sandbox from "../../src/harness/verifier/sandbox.mts";
import * as util from "../../src/harness/verifier/util.mts";
import type {Fields} from "../../src/harness/verifier/util.mts";

function temp(t: {after(fn: () => void): void}): string {
  const dir = mkdtempSync(join(tmpdir(), "verifier-ts-"));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  return dir;
}

test("verifier util covers path and error helpers", () => {
  assert.equal(util.isRecord({}), true);
  assert.equal(util.isRecord([]), false);
  assert.equal(util.verifierError("x").name, "VerifierError");
  assert.equal(util.valueError("x").name, "ValueError");
  assert.equal(util.errorWithName("N", "m").name, "N");
  assert.equal(util.normalizePosixPath(""), ".");
  assert.equal(util.normalizePosixPath("/"), "/");
  assert.equal(util.normalizePosixPath("//"), "//");
  assert.equal(util.normalizePosixPath("///"), "/");
  assert.equal(util.normalizePosixPath("/a//b/"), "/a/b");
  assert.equal(util.normalizePosixPath("a/./"), "a");
  assert.equal(util.joinPath("", "x"), "x");
  assert.equal(util.joinPath(".", "x"), "x");
  assert.equal(util.joinPath("/", "x"), "/x");
  assert.equal(util.joinPath("//", "x"), "//x");
  assert.equal(util.joinPath("/a/", "x"), "/a/x");
  assert.equal(util.joinPath("a", "/abs"), "/abs");
  assert.equal(util.joinPath("a", "b"), "a/b");
  assert.equal(util.resolvePath("/missing-verifier-path"), "/missing-verifier-path");
  assert.equal(util.absolutePath("relative/path"), join(process.cwd(), "relative/path"));
  assert.equal(util.isRelativeTo("/a/b", "/a"), true);
  assert.equal(util.isRelativeTo("/a", "/a"), true);
  assert.equal(util.isRelativeTo("/a/b", "/"), true);
  assert.equal(util.isRelativeTo("/", "/"), true);
  assert.equal(util.isRelativeTo("/a", "/a/b"), false);
  assert.equal(util.relativeTo("/a/b/c", "/a"), "b/c");
  assert.equal(util.relativeTo("/a", "/a"), ".");
  assert.equal(util.relativeTo("/a/b", "/"), "a/b");
  assert.equal(util.relativeTo("/a", "//"), "a");
  assert.throws(() => util.relativeTo("/b", "/a"), (error: unknown) =>
    error instanceof Error && error.name === "ValueError");
  assert.equal(util.isSameOrUnder("/a/b", "/a"), true);
  assert.equal(util.isStrictlyUnder("/a", "/a"), false);
  assert.equal(util.isStrictlyUnder("/a/b", "/a"), true);
});

test("verifier errors select modes and format messages", () => {
  assert.equal(errors.selectVerifier("python", "none"), "python");
  assert.equal(errors.selectVerifier("docker", "environment"), "docker");
  assert.throws(
    () => errors.selectVerifier("python", "environment"),
    /Python verifiers cannot receive environment networking/,
  );
  assert.throws(() => errors.selectVerifier("other", "none"), /unsupported verifier type: other/);
  assert.equal(errors.pythonTimeoutMessage(), "Python verifier timed out");
  assert.equal(errors.dockerTimeoutMessage(), "Docker verifier timed out");
  assert.equal(errors.runtimeUnavailableMessage("Python", "OSError"), "Python verifier runtime unavailable: OSError");
  assert.equal(errors.exitMessage(2, " bad \n"), "verifier exited with 2: bad");
  assert.equal(errors.missingResultMessage(), "verifier produced no JSON result");
  assert.equal(errors.invalidResultMessage("bad"), "invalid verifier result: bad");
});

test("verifier result parser validates payloads", () => {
  assert.deepEqual(result.splitResultLines("a\r\n\n b\rc\vd"), ["a", " b", "c", "d"]);
  assert.deepEqual(result.parseVerifierResult('{"success": true, "score": 1}'), {
    success: true,
    score: 1,
    message: null,
    milestones: {},
  });
  assert.deepEqual(result.parseVerifierResult("log\n{\"success\":\"true\",\"score\":\"50\",\"message\":\"ok\",\"milestones\":{\"a\":1,\"b\":\"false\"}}\n"), {
    success: true,
    score: 50,
    message: "ok",
    milestones: {a: true, b: false},
  });
  assert.deepEqual(result.parseVerifierResult('{"success":0,"score":0,"milestones":{"z":0},"extra":1}'), {
    success: false,
    score: 0,
    message: null,
    milestones: {z: false},
  });
  assert.deepEqual(result.parseVerifierResult('{"success":false,"score":100,"milestones":{"x":"yes","y":"off","z":true,"w":"n"}}'), {
    success: false,
    score: 100,
    message: null,
    milestones: {x: true, y: false, z: true, w: false},
  });
  assert.throws(
    () => result.parseVerifierResult(" \n\n"),
    (error: unknown) => error instanceof Error &&
      error.name === "VerifierError" &&
      error.message === "verifier produced no JSON result",
  );
  for (const invalid of [
    "not-json",
    "[]",
    "null",
    "{}",
    '{"success":2,"score":1}',
    '{"success":"maybe","score":1}',
    '{"success":true}',
    '{"success":true,"score":101}',
    '{"success":true,"score":"abc"}',
    '{"success":true,"score":true}',
    '{"success":true,"score":1e999}',
    '{"success":true,"score":1,"message":3}',
    '{"success":true,"score":1,"milestones":[]}',
    '{"success":true,"score":1,"milestones":{"a":"maybe"}}',
  ]) {
    assert.throws(
      () => result.parseVerifierResult(invalid),
      (error: unknown) => error instanceof Error &&
        error.name === "VerifierError" &&
        error.message.startsWith("invalid verifier result: "),
      invalid,
    );
  }
});

test("verifier environment and resource limits stay deterministic", () => {
  assert.deepEqual(
    sandbox.pythonVerifierEnvironment({task_id: "t", environment_project: null, seed: -1}),
    {
      PATH: "/usr/local/bin:/usr/bin:/bin",
      HOME: "/tmp",
      TMPDIR: "/tmp",
      TMP: "/tmp",
      TEMP: "/tmp",
      PYTHONUTF8: "1",
      PYTHONIOENCODING: "utf-8",
      PYTHONDONTWRITEBYTECODE: "1",
      PYTHONHASHSEED: "4294967295",
      HARNESS_TASK_ID: "t",
      HARNESS_TASK_DIR: "/task",
      HARNESS_RUN_DIR: "/run/harness",
      HARNESS_ENV_PROJECT: "",
      HARNESS_SEED: "-1",
    },
  );
  assert.equal(
    sandbox.pythonVerifierEnvironment({task_id: "t", environment_project: "p", seed: 4294967297})
      .PYTHONHASHSEED,
    "1",
  );
  assert.deepEqual(sandbox.resourceLimits(0), [
    {name: "RLIMIT_CPU", soft: 1, hard: 2},
    {name: "RLIMIT_CORE", soft: 0, hard: 0},
    {name: "RLIMIT_FSIZE", soft: 64 * 1024 * 1024, hard: 64 * 1024 * 1024},
    {name: "RLIMIT_NOFILE", soft: 128, hard: 128},
  ]);
  assert.equal(sandbox.resourceLimits(12)[0]?.soft, 12);
});

test("verifier sandbox command covers /usr, /opt and prefix-remapped interpreters", (t) => {
  const root = temp(t);
  const taskDir = join(root, "task");
  const runDir = join(root, "run");
  mkdirSync(taskDir);
  mkdirSync(runDir);
  const entrypoint = join(taskDir, "verifier.py");
  writeFileSync(entrypoint, "print('{}')\n");

  const usr = sandbox.pythonVerifierSandboxCommand({
    bwrap: "/usr/bin/bwrap",
    entrypoint,
    task_dir: taskDir,
    run_dir: runDir,
    prefix: "/usr",
    base_prefix: "/usr",
    executable: "/usr/bin/python3",
  });
  assert.ok(usr.includes("--unshare-net"));
  assert.ok(usr.includes("--ro-bind"));
  assert.equal(usr[usr.length - 2], "/usr/bin/python3");
  assert.equal(usr[usr.length - 1], "/task/verifier.py");

  const optVenv = sandbox.pythonVerifierSandboxCommand({
    bwrap: "bwrap",
    entrypoint,
    task_dir: taskDir,
    run_dir: runDir,
    prefix: "/opt/venv",
    base_prefix: "/usr",
    executable: "/opt/venv/bin/python",
  });
  assert.ok(optVenv.includes("--ro-bind-try"));
  assert.ok(optVenv.includes("/opt/venv/bin/python"));

  const remapped = sandbox.pythonVerifierSandboxCommand({
    bwrap: "bwrap",
    entrypoint,
    task_dir: taskDir,
    run_dir: runDir,
    prefix: join(root, "venv"),
    base_prefix: "/usr",
    executable: join(root, "venv", "bin", "python"),
  });
  assert.ok(remapped.includes("/opt/harness-python"));
  assert.equal(
    remapped[remapped.length - 2],
    `/opt/harness-python/bin/python`,
  );

  assert.throws(
    () => sandbox.pythonVerifierSandboxCommand({
      bwrap: "bwrap",
      entrypoint,
      task_dir: taskDir,
      run_dir: runDir,
      prefix: join(root, "venv"),
      base_prefix: "/opt/base",
      executable: join(root, "venv", "bin", "python"),
    }),
    /virtual environments based under \/opt/,
  );
  assert.throws(
    () => sandbox.pythonVerifierSandboxCommand({
      bwrap: "bwrap",
      entrypoint,
      task_dir: taskDir,
      run_dir: runDir,
      prefix: join(root, "venv"),
      base_prefix: join(root, "base"),
      executable: join(root, "venv", "bin", "python"),
    }),
    /base interpreters under \/usr or \/opt/,
  );
  assert.throws(
    () => sandbox.pythonVerifierSandboxCommand({
      bwrap: "bwrap",
      entrypoint,
      task_dir: taskDir,
      run_dir: runDir,
      prefix: "/usr",
      base_prefix: "/usr",
      executable: "/opt/python",
    }),
    /contained by its installation prefix/,
  );
  assert.throws(
    () => sandbox.pythonVerifierSandboxCommand({
      bwrap: "bwrap",
      entrypoint: join(root, "outside.py"),
      task_dir: taskDir,
      run_dir: runDir,
      prefix: "/usr",
      base_prefix: "/usr",
      executable: "/usr/bin/python3",
    }),
    (error: unknown) => error instanceof Error && error.name === "ValueError",
  );
});

test("verifier docker command builder validates and preserves order", (t) => {
  const root = temp(t);
  const taskDir = join(root, "task");
  const runDir = join(root, "run");
  mkdirSync(taskDir);
  mkdirSync(runDir);
  const base: docker.DockerVerifierInput = {
    task_id: "task-1",
    verification_type: "docker",
    image: "verifier:test",
    verification_network: "environment",
    verification_command: ["--flag"],
    runtime: "runsc",
    task_dir: taskDir,
    run_dir: runDir,
    environment_project: "project",
    environment_network: "internal",
    seed: 9,
    uid: 1000,
    gid: 1001,
    flags: ["--read-only", "--cap-drop", "ALL"],
  };
  const cmd = docker.dockerVerifierCommand(base);
  assert.deepEqual(cmd.slice(0, 12), [
    "docker",
    "run",
    "--rm",
    "--pull=never",
    "--read-only",
    "--cap-drop",
    "ALL",
    "--network",
    "internal",
    "--user",
    "1000:1001",
    "--runtime",
  ]);
  assert.ok(cmd.includes(`${taskDir}:/task:ro`));
  assert.ok(cmd.includes(`${runDir}:/run/harness:ro`));
  assert.ok(cmd.includes("HARNESS_TASK_ID=task-1"));
  assert.ok(cmd.includes("HARNESS_ENV_PROJECT=project"));
  assert.ok(cmd.includes("HARNESS_SEED=9"));
  assert.deepEqual(cmd.slice(-2), ["verifier:test", "--flag"]);
  const noneNetwork = docker.dockerVerifierCommand({
    ...base,
    verification_network: "none",
    environment_network: null,
    runtime: null,
    environment_project: null,
  });
  assert.equal(noneNetwork[noneNetwork.indexOf("--network") + 1], "none");
  assert.equal(noneNetwork.includes("--runtime"), false);
  assert.ok(noneNetwork.includes("HARNESS_ENV_PROJECT="));
  assert.throws(
    () => docker.dockerVerifierCommand({...base, verification_type: "python"}),
    /non-docker verifier/,
  );
  assert.throws(
    () => docker.dockerVerifierCommand({...base, image: ""}),
    /image is missing/,
  );
  const fallbackNetwork = docker.dockerVerifierCommand({
    ...base,
    verification_network: "environment",
    environment_network: "",
    runtime: null,
    environment_project: null,
  });
  assert.equal(fallbackNetwork[fallbackNetwork.indexOf("--network") + 1], "none");
  assert.equal(fallbackNetwork.includes("--runtime"), false);
  assert.ok(fallbackNetwork.includes("HARNESS_ENV_PROJECT="));
});

test("verifier RPC exposes every operation", () => {
  const engine = new RpcEngine();
  const handle = (op: string, args?: unknown): unknown => engine.handle(op, args);
  assert.deepEqual(handle("ping", null), {ok: true});
  assert.deepEqual(handle("parse_result", {stdout: '{"success":true,"score":1}'}), {
    success: true,
    score: 1,
    message: null,
    milestones: {},
  });
  assert.throws(() => handle("parse_result", {}), /verifier produced no JSON result/);
  assert.equal(
    (handle("python_verifier_environment", {
      task_id: "t",
      environment_project: null,
      seed: 0,
    }) as Fields)["HARNESS_TASK_ID"],
    "t",
  );
  const root = mkdtempSync(join(tmpdir(), "verifier-rpc-"));
  try {
    const taskDir = join(root, "task");
    const runDir = join(root, "run");
    mkdirSync(taskDir);
    mkdirSync(runDir);
    const entry = join(taskDir, "verifier.py");
    writeFileSync(entry, "");
    assert.ok(Array.isArray(handle("python_sandbox_command", {
      bwrap: "bwrap",
      entrypoint: entry,
      task_dir: taskDir,
      run_dir: runDir,
      prefix: "/usr",
      base_prefix: "/usr",
      executable: "/usr/bin/python",
    })));
    assert.throws(() => handle("python_sandbox_command", {}), /base interpreters under/);
    assert.equal((handle("resource_limits", {timeout: 1}) as unknown[]).length, 4);
    assert.equal((handle("resource_limits", {}) as unknown[]).length, 4);
    assert.equal((handle("docker_verifier_command", {
      task_id: "t",
      verification_type: "docker",
      image: "img",
      verification_network: "none",
      verification_command: [],
      runtime: null,
      task_dir: taskDir,
      run_dir: runDir,
      environment_project: null,
      environment_network: null,
      seed: 1,
      uid: 0,
      gid: 0,
      flags: [],
    }) as string[])[0], "docker");
    assert.equal(handle("select_verifier", {type: "python", network: "none"}), "python");
    assert.equal(handle("select_verifier", {type: "docker", network: "none"}), "docker");
    assert.throws(() => handle("select_verifier", {}), /unsupported verifier type/);
    assert.equal(handle("python_timeout_message", {}), "Python verifier timed out");
    assert.equal(handle("docker_timeout_message", {}), "Docker verifier timed out");
    assert.equal(handle("runtime_unavailable_message", {kind: "Python", error_name: "OSError"}), "Python verifier runtime unavailable: OSError");
    assert.equal(handle("exit_message", {returncode: 1, stderr: " x "}), "verifier exited with 1: x");
  } finally {
    rmSync(root, {recursive: true, force: true});
  }
  assert.throws(() => handle("unknown", {}), /unknown operation/);
  assert.deepEqual(encodeError(new Error("boom")), {name: "Error", message: "boom"});
  assert.deepEqual(encodeError("plain"), {name: "Error", message: "plain"});
  const named = new Error("named");
  named.name = "VerifierError";
  assert.deepEqual(encodeError(named), {name: "VerifierError", message: "named"});
});
