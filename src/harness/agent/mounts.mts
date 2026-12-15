import {lstatSync, statSync} from "node:fs";
import {agentError, pythonPathName, resolvePath} from "./util.mts";

function isRealDirectory(path: string): boolean {
  let symlink = false;
  try {
    symlink = lstatSync(path).isSymbolicLink();
  } catch {
    symlink = false;
  }
  if (symlink) return false;
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

export function planKnowledgeMounts(
  roots: readonly string[],
  containerRoot = "/knowledge",
): Array<[string, string]> {
  const mounts: Array<[string, string]> = [];
  const used = new Set<string>();
  roots.forEach((entry, index) => {
    let isDirectory = false;
    try {
      isDirectory = statSync(entry).isDirectory();
    } catch {
      isDirectory = false;
    }
    if (!isDirectory) {
      throw agentError(`knowledge root is not a directory: ${entry}`);
    }
    let name = pythonPathName(entry) || `root-${index}`;
    while (used.has(name)) {
      name = `${name}-${index}`;
    }
    used.add(name);
    mounts.push([entry, `${containerRoot}/${name}`]);
  });
  return mounts;
}

export function validateExtraMounts(
  mounts: readonly (readonly [string, string])[],
): Array<[string, string]> {
  return mounts.map(([hostPath, containerPath]) => {
    if (!isRealDirectory(hostPath)) {
      throw agentError("extra container mount must be a real directory");
    }
    if (!containerPath.startsWith("/")) {
      throw agentError("extra container mount target must be absolute");
    }
    return [resolvePath(hostPath), containerPath];
  });
}

export function validateSharedFindingsDir(path: string): string {
  if (!isRealDirectory(path)) {
    throw agentError("shared findings directory must be a real directory");
  }
  return resolvePath(path);
}
