import {lstatSync, realpathSync, statSync} from "node:fs";
import {
  isRelativeTo,
  joinPath,
  normalizePosixPath,
  relativeTo,
  resolvePath,
  valueError,
} from "./util.mts";

export const TASK_INPUT_DIRNAME = "agent-task-input";
export const TASK_INPUT_STAGE_PREFIX = ".agent-task-input-";

function isEnoent(error: unknown): boolean {
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error as {code?: unknown}).code === "ENOENT"
  );
}

export function resolveTaskSource(taskDir: string): string {
  const sourceArg = normalizePosixPath(taskDir);
  let symlink = false;
  try {
    symlink = lstatSync(sourceArg).isSymbolicLink();
  } catch {
    symlink = false;
  }
  if (symlink) {
    throw valueError("task directory cannot be a symlink");
  }
  let resolved: string;
  try {
    resolved = realpathSync(sourceArg);
  } catch {
    throw valueError("task directory is unavailable");
  }
  let isDirectory = false;
  try {
    isDirectory = statSync(resolved).isDirectory();
  } catch {
    isDirectory = false;
  }
  if (!isDirectory) {
    throw valueError("task directory must be a real directory");
  }
  return resolved;
}

export function validateVerifierEntrypointRelative(entrypointInput: string): string {
  const entrypoint = normalizePosixPath(entrypointInput);
  const parts = entrypoint === "." ? [] : entrypoint.split("/").filter((part) => part !== "");
  if (entrypoint.startsWith("/") || parts.includes("..")) {
    throw valueError("verifier entrypoint must be task-relative");
  }
  return entrypoint;
}

export function rejectSymlinkedVerifierPath(source: string, entrypoint: string): null {
  const normalizedSource = normalizePosixPath(source);
  const normalizedEntry = normalizePosixPath(entrypoint);
  const parts = normalizedEntry === "."
    ? []
    : normalizedEntry.split("/").filter((part) => part !== "");
  let current = normalizedSource;
  for (let index = 0; index < parts.length; index += 1) {
    const part = parts[index];
    if (part === undefined) continue;
    current = joinPath(current, part);
    let info;
    try {
      info = lstatSync(current);
    } catch (error) {
      if (isEnoent(error)) return null;
      throw valueError("verifier entrypoint is unavailable");
    }
    if (info.isSymbolicLink()) {
      throw valueError("verifier entrypoint cannot contain symlinks");
    }
    if (index < parts.length - 1 && !info.isDirectory()) {
      return null;
    }
  }
  return null;
}

export interface TaskPaths {
  source: string;
  entrypoint: string;
}

export function validateAgentTaskPaths(
  taskDir: string,
  verifierEntrypoint: string,
): TaskPaths {
  const source = resolveTaskSource(taskDir);
  const entrypoint = validateVerifierEntrypointRelative(verifierEntrypoint);
  rejectSymlinkedVerifierPath(source, entrypoint);
  return {source, entrypoint};
}

export interface TaskViewPathPlan {
  destination: string;
  exclude_subtree: string | null;
  stage_prefix: string;
}

export function planTaskViewPaths(
  sourceInput: string,
  runRootInput: string,
): TaskViewPathPlan {
  const source = normalizePosixPath(sourceInput);
  const runRoot = normalizePosixPath(runRootInput);
  let symlink = false;
  try {
    symlink = lstatSync(runRoot).isSymbolicLink();
  } catch {
    symlink = false;
  }
  if (symlink) {
    throw valueError("run root must be a real directory");
  }
  let isDirectory = false;
  try {
    isDirectory = statSync(runRoot).isDirectory();
  } catch {
    isDirectory = false;
  }
  if (!isDirectory) {
    throw valueError("run root must be a real directory");
  }
  const resolvedRunRoot = resolvePath(runRoot);
  if (resolvedRunRoot === source || isRelativeTo(source, resolvedRunRoot)) {
    throw valueError("task directory cannot contain authoritative run state");
  }
  const excludeSubtree = isRelativeTo(resolvedRunRoot, source)
    ? relativeTo(resolvedRunRoot, source)
    : null;
  const destination = joinPath(runRoot, TASK_INPUT_DIRNAME);
  let destinationSymlink = false;
  try {
    destinationSymlink = lstatSync(destination).isSymbolicLink();
  } catch {
    destinationSymlink = false;
  }
  if (destinationSymlink) {
    throw valueError("Agent task input view cannot be a symlink");
  }
  return {
    destination,
    exclude_subtree: excludeSubtree,
    stage_prefix: TASK_INPUT_STAGE_PREFIX,
  };
}

export function inspectTaskViewDestination(pathInput: string): "absent" | "directory" {
  const path = normalizePosixPath(pathInput);
  let info;
  try {
    info = statSync(path);
  } catch {
    return "absent";
  }
  if (!info.isDirectory()) {
    throw valueError("task input view does not match source");
  }
  return "directory";
}
