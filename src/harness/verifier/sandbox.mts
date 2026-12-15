import {
  absolutePath,
  isRelativeTo,
  isSameOrUnder,
  isStrictlyUnder,
  joinPath,
  relativeTo,
  resolvePath,
  verifierError,
} from "./util.mts";

export interface PythonEnvironmentInput {
  task_id: string;
  environment_project: string | null;
  seed: number;
}

export function pythonVerifierEnvironment(input: PythonEnvironmentInput): Record<string, string> {
  return {
    PATH: "/usr/local/bin:/usr/bin:/bin",
    HOME: "/tmp",
    TMPDIR: "/tmp",
    TMP: "/tmp",
    TEMP: "/tmp",
    PYTHONUTF8: "1",
    PYTHONIOENCODING: "utf-8",
    PYTHONDONTWRITEBYTECODE: "1",
    PYTHONHASHSEED: String(input.seed >>> 0),
    HARNESS_TASK_ID: input.task_id,
    HARNESS_TASK_DIR: "/task",
    HARNESS_RUN_DIR: "/run/harness",
    HARNESS_ENV_PROJECT: input.environment_project ?? "",
    HARNESS_SEED: String(input.seed),
  };
}

export interface PythonSandboxInput {
  bwrap: string;
  entrypoint: string;
  task_dir: string;
  run_dir: string;
  prefix: string;
  base_prefix: string;
  executable: string;
}

export function pythonVerifierSandboxCommand(input: PythonSandboxInput): string[] {
  const prefix = resolvePath(input.prefix);
  const basePrefix = resolvePath(input.base_prefix);
  const executable = absolutePath(input.executable);
  if (!isRelativeTo(executable, prefix)) {
    throw verifierError(
      "Python executable must be contained by its installation prefix",
    );
  }
  const executableRelative = relativeTo(executable, prefix);

  const command = [
    input.bwrap,
    "--die-with-parent",
    "--new-session",
    "--unshare-user",
    "--unshare-pid",
    "--unshare-net",
    "--unshare-ipc",
    "--unshare-uts",
    "--cap-drop",
    "ALL",
    "--ro-bind",
    "/usr",
    "/usr",
    "--ro-bind-try",
    "/lib",
    "/lib",
    "--ro-bind-try",
    "/lib64",
    "/lib64",
    "--ro-bind-try",
    "/etc/ld.so.cache",
    "/etc/ld.so.cache",
    "--tmpfs",
    "/tmp",
    "--tmpfs",
    "/run",
  ];

  let sandboxExecutable: string;
  if (isSameOrUnder(prefix, "/usr")) {
    sandboxExecutable = executable;
  } else if (isStrictlyUnder(prefix, "/opt")) {
    command.push("--ro-bind-try", "/opt", "/opt");
    sandboxExecutable = executable;
  } else if (isStrictlyUnder(basePrefix, "/opt")) {
    throw verifierError(
      "Python virtual environments based under /opt must also live under /opt",
    );
  } else {
    if (basePrefix !== "/usr" && !isStrictlyUnder(basePrefix, "/usr")) {
      throw verifierError(
        "Python verifier sandbox supports base interpreters under /usr or /opt",
      );
    }
    command.push("--dir", "/opt", "--ro-bind", prefix, "/opt/harness-python");
    sandboxExecutable = joinPath("/opt/harness-python", executableRelative);
  }

  const resolvedTaskDir = resolvePath(input.task_dir);
  const resolvedRunDir = resolvePath(input.run_dir);
  const resolvedEntrypoint = resolvePath(input.entrypoint);
  const entrypointRelative = relativeTo(resolvedEntrypoint, resolvedTaskDir);

  command.push(
    "--dev",
    "/dev",
    "--proc",
    "/proc",
    "--tmpfs",
    "/task",
    "--ro-bind",
    resolvedTaskDir,
    "/task",
    "--dir",
    "/run/harness",
    "--ro-bind",
    resolvedRunDir,
    "/run/harness",
    "--chdir",
    "/task",
    "--",
    sandboxExecutable,
    `/task/${entrypointRelative}`,
  );
  return command;
}

export interface ResourceLimit {
  name: string;
  soft: number;
  hard: number;
}

export function resourceLimits(timeout: number): ResourceLimit[] {
  const cpuLimit = Math.max(1, timeout);
  return [
    {name: "RLIMIT_CPU", soft: cpuLimit, hard: cpuLimit + 1},
    {name: "RLIMIT_CORE", soft: 0, hard: 0},
    {name: "RLIMIT_FSIZE", soft: 64 * 1024 * 1024, hard: 64 * 1024 * 1024},
    {name: "RLIMIT_NOFILE", soft: 128, hard: 128},
  ];
}
