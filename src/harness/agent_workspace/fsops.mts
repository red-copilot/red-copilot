import {createHash, randomBytes, randomUUID} from "node:crypto";
import {
  closeSync,
  constants,
  fchmodSync,
  fchownSync,
  fstatSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readSync,
  renameSync,
  rmSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import type {BigIntStats} from "node:fs";
import {dirname} from "node:path";
import {
  createWorkspacePlan,
  syncViewPlan,
  workspaceIdentity,
  workspacePermissionActions,
} from "./layout.mts";
import {
  finalizeTreeManifest,
  planTaskCopy,
  planTreeManifest,
  validateCopiedFile,
  verifyTaskViewManifest,
} from "./manifest.mts";
import type {ManifestEntry, ManifestPair} from "./manifest.mts";
import {
  organizeSeedNoteNames,
  seedAttemptPlan,
  seedNoteTarget,
  seedSummaryPlan,
  seedTemporaryName,
  validateSeedBytes,
} from "./seed.mts";
import {
  inspectTaskViewDestination,
  planTaskViewPaths,
  validateAgentTaskPaths,
} from "./taskview.mts";
import {errorWithName, joinPath, normalizePosixPath, valueError} from "./util.mts";

const flag = (name: string): number =>
  (constants as Record<string, number | undefined>)[name] ?? 0;

const O_CLOEXEC = flag("O_CLOEXEC");
const O_NONBLOCK = flag("O_NONBLOCK");

function requireFlag(name: string): number {
  const value = flag(name);
  if (value === 0) throw errorWithName("OSError", `platform does not support ${name}`);
  return value;
}

function dirFlags(): number {
  return constants.O_RDONLY | requireFlag("O_DIRECTORY") |
    requireFlag("O_NOFOLLOW") | O_CLOEXEC;
}

function readFlags(): number {
  return constants.O_RDONLY | requireFlag("O_NOFOLLOW") | O_NONBLOCK | O_CLOEXEC;
}

function writeFlags(): number {
  return constants.O_WRONLY | constants.O_CREAT | requireFlag("O_NOFOLLOW") | O_CLOEXEC;
}

function errnoCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    const code = (error as {code?: unknown}).code;
    if (typeof code === "string") return code;
  }
  return undefined;
}

function errorName(error: unknown): string {
  return error instanceof Error ? error.name : "";
}

function isMissing(error: unknown): boolean {
  return errnoCode(error) === "ENOENT" || errorName(error) === "FileNotFoundError";
}

function isSeedFailure(error: unknown): boolean {
  const code = errnoCode(error);
  if (code !== undefined && /^E[A-Z0-9]+$/.test(code)) return true;
  const name = errorName(error);
  return (
    isMissing(error) ||
    name === "OSError" ||
    name === "ValueError" ||
    name === "FileExistsError" ||
    name === "PermissionError" ||
    name === "NotADirectoryError" ||
    name === "IsADirectoryError"
  );
}

const ERRNO_ERROR_NAMES: Record<string, string> = {
  ENOENT: "FileNotFoundError",
  EEXIST: "FileExistsError",
  EACCES: "PermissionError",
  EPERM: "PermissionError",
  ENOTDIR: "NotADirectoryError",
  EISDIR: "IsADirectoryError",
};

function mapError(error: unknown): never {
  const name = errorName(error);
  if (error instanceof Error && (
    name === "ValueError" || name === "TypeError" || name === "FileNotFoundError" ||
    name === "FileExistsError" || name === "PermissionError" ||
    name === "NotADirectoryError" || name === "IsADirectoryError" || name === "OSError"
  )) {
    throw error;
  }
  const code = errnoCode(error);
  const mappedName = (code !== undefined ? ERRNO_ERROR_NAMES[code] : undefined) ??
    (isMissing(error) ? "FileNotFoundError" : "OSError");
  const message = error instanceof Error ? error.message : String(error);
  throw errorWithName(mappedName, message);
}

function guard<T>(fn: () => T): T {
  try {
    return fn();
  } catch (error) {
    mapError(error);
  }
}

function procPath(fd: number, name?: string): string {
  return name === undefined ? `/proc/self/fd/${fd}` : `/proc/self/fd/${fd}/${name}`;
}

function relativeParts(relative: string): string[] {
  const normalized = normalizePosixPath(relative);
  if (normalized.startsWith("/")) throw errorWithName("OSError", "workspace path traversal is not allowed");
  if (normalized === ".") return [];
  const parts = normalized.split("/").filter((part) => part !== "");
  if (parts.some((part) => part === "..")) {
    throw errorWithName("OSError", "workspace path traversal is not allowed");
  }
  return parts;
}

function openDirBeneath(root: string, relative: string, create = false): number {
  const parts = relativeParts(relative);
  let fd = openSync(root, dirFlags());
  try {
    for (const part of parts) {
      const childPath = procPath(fd, part);
      let child: number;
      try {
        child = openSync(childPath, dirFlags());
      } catch (error) {
        if (!create || errnoCode(error) !== "ENOENT") throw error;
        mkdirSync(childPath, {mode: 0o700});
        child = openSync(childPath, dirFlags());
      }
      closeSync(fd);
      fd = child;
    }
    return fd;
  } catch (error) {
    try { closeSync(fd); } catch { /* already closed */ }
    throw error;
  }
}

function writeAll(fd: number, data: Buffer): void {
  let offset = 0;
  while (offset < data.length) {
    const written = writeSync(fd, data, offset, data.length - offset);
    if (written <= 0) throw errorWithName("OSError", "short write");
    offset += written;
  }
}

function splitRelative(relative: string): {parent: string; name: string} {
  const normalized = normalizePosixPath(relative);
  const parts = relativeParts(normalized);
  if (parts.length === 0) {
    throw errorWithName("OSError", "workspace path must name a file");
  }
  const name = parts[parts.length - 1]!;
  if (!name || name === "." || name === "..") {
    throw errorWithName("OSError", "workspace path must name a file");
  }
  return {parent: parts.slice(0, -1).join("/") || ".", name};
}

function readSeed(root: string, relative: string, limit: number): string {
  const {parent, name} = splitRelative(relative);
  const dirFd = openDirBeneath(root, parent, false);
  let fd = -1;
  try {
    fd = openSync(procPath(dirFd, name), readFlags());
    if (!fstatSync(fd, {bigint: true}).isFile()) {
      throw errorWithName("OSError", `expected a regular file: ${relative}`);
    }
    const chunks: Buffer[] = [];
    let length = 0;
    const cap = limit + 1;
    while (length < cap) {
      const want = Math.min(1024 * 1024, cap - length);
      const buffer = Buffer.allocUnsafe(want);
      const count = readSync(fd, buffer, 0, want, null);
      if (count === 0) break;
      chunks.push(count === want ? buffer : buffer.subarray(0, count));
      length += count;
    }
    validateSeedBytes(length, limit, relative);
    return (length === 0 ? Buffer.alloc(0) : Buffer.concat(chunks, length)).toString("utf8");
  } finally {
    if (fd >= 0) {
      try { closeSync(fd); } catch { /* already closed */ }
    }
    try { closeSync(dirFd); } catch { /* already closed */ }
  }
}

function readRegularBytes(root: string, relative: string, limit: number | null): Buffer {
  const {parent, name} = splitRelative(relative);
  let dirFd = -1;
  let fd = -1;
  try {
    dirFd = openDirBeneath(root, parent, false);
    fd = openSync(procPath(dirFd, name), readFlags());
    if (!fstatSync(fd, {bigint: true}).isFile()) {
      throw errorWithName("OSError", `expected a regular file: ${relative}`);
    }
    const chunks: Buffer[] = [];
    let length = 0;
    const cap = limit === null ? null : limit + 1;
    while (cap === null || length < cap) {
      const want = cap === null ? 1024 * 1024 : Math.min(1024 * 1024, cap - length);
      if (want <= 0) break;
      const buffer = Buffer.allocUnsafe(want);
      const count = readSync(fd, buffer, 0, want, null);
      if (count === 0) break;
      chunks.push(count === want ? buffer : buffer.subarray(0, count));
      length += count;
    }
    if (limit !== null && length > limit) {
      throw errorWithName("OSError", `file exceeds ${limit} bytes: ${relative}`);
    }
    return length === 0 ? Buffer.alloc(0) : Buffer.concat(chunks, length);
  } finally {
    if (fd >= 0) {
      try { closeSync(fd); } catch { /* already closed */ }
    }
    if (dirFd >= 0) {
      try { closeSync(dirFd); } catch { /* already closed */ }
    }
  }
}

function writeSeed(workspace: string, relative: string, text: string): string {
  const normalized = normalizePosixPath(relative);
  const {parent, name} = splitRelative(normalized);
  const dirFd = openDirBeneath(workspace, parent, true);
  const temporary = seedTemporaryName(randomUUID().replaceAll("-", ""));
  const tempPath = procPath(dirFd, temporary);
  let fd = -1;
  try {
    fd = openSync(tempPath, writeFlags() | constants.O_EXCL, 0o600);
    writeAll(fd, Buffer.from(text, "utf8"));
    fsyncSync(fd);
    closeSync(fd);
    fd = -1;
    renameSync(tempPath, procPath(dirFd, name));
  } catch (error) {
    if (fd >= 0) {
      try { closeSync(fd); } catch { /* already closed */ }
    }
    try { unlinkSync(tempPath); } catch { /* best effort */ }
    throw error;
  } finally {
    try { closeSync(dirFd); } catch { /* already closed */ }
  }
  return joinPath(workspace, normalized);
}

export function createWorkspace(runDir: string): string {
  return guard(() => {
    const plan = createWorkspacePlan(runDir);
    mkdirSync(plan.workspace, {mode: plan.mode});
    try {
      mkdirSync(plan.notes, {mode: plan.mode});
    } catch (error) {
      if (errnoCode(error) !== "EEXIST" || !lstatSync(plan.notes).isDirectory()) throw error;
    }
    return plan.workspace;
  });
}

export function seedSummary(workspace: string, previousRunDir: string): string {
  return guard(() => {
    const plan = seedSummaryPlan(previousRunDir);
    for (const source of plan.sources) {
      let text: string;
      try {
        text = readSeed(previousRunDir, source, plan.limit);
      } catch (error) {
        if (isMissing(error)) continue;
        throw error;
      }
      return writeSeed(workspace, plan.destination, text);
    }
    throw valueError(plan.error);
  });
}

export interface SeedAttemptResult {
  written: string[];
  warned: boolean;
}

export function seedAttempt(workspace: string, previousRunDir: string): SeedAttemptResult {
  return guard(() => {
    const written: string[] = [];
    let warned = false;
    try {
      written.push(seedSummary(workspace, previousRunDir));
    } catch (error) {
      if (!isSeedFailure(error)) throw error;
      warned = true;
    }
    const plan = seedAttemptPlan();
    let source: string | null = null;
    let names: string[] = [];
    for (const candidate of plan.note_sources) {
      try {
        const fd = openDirBeneath(previousRunDir, candidate, false);
        try {
          names = readdirSync(procPath(fd));
        } finally {
          closeSync(fd);
        }
        source = candidate;
        break;
      } catch {
        // Try the next legacy layout candidate.
      }
    }
    if (source === null) return {written, warned};
    let copied = 0;
    for (const name of organizeSeedNoteNames(names)) {
      const target = seedNoteTarget(
        plan.destination_dir,
        copied,
        plan.max_files,
        name,
      );
      if (target === null) break;
      try {
        const text = readSeed(previousRunDir, joinPath(source, name), plan.max_note_bytes);
        written.push(writeSeed(workspace, target, text));
      } catch (error) {
        if (!isSeedFailure(error)) throw error;
        continue;
      }
      copied += 1;
    }
    return {written, warned};
  });
}

function statId(info: BigIntStats): {ino: string; size: string; mtime_ns: string} {
  return {
    ino: info.ino.toString(),
    size: info.size.toString(),
    mtime_ns: info.mtimeNs.toString(),
  };
}

function hashFile(root: string, relative: string, chunkBytes: number): ManifestEntry["after"] & {
  digest: string;
} {
  const {parent, name} = splitRelative(relative);
  let dirFd = -1;
  let fd = -1;
  try {
    dirFd = openDirBeneath(root, parent, false);
    fd = openSync(procPath(dirFd, name), readFlags());
    if (!fstatSync(fd, {bigint: true}).isFile()) {
      throw errorWithName("OSError", "expected a regular file");
    }
    const hash = createHash("sha256");
    while (true) {
      const buffer = Buffer.allocUnsafe(chunkBytes);
      const count = readSync(fd, buffer, 0, chunkBytes, null);
      if (count === 0) break;
      hash.update(count === chunkBytes ? buffer : buffer.subarray(0, count));
    }
    const after = statId(fstatSync(fd, {bigint: true}));
    return {...after, digest: hash.digest("hex")};
  } finally {
    if (fd >= 0) {
      try { closeSync(fd); } catch { /* already closed */ }
    }
    if (dirFd >= 0) {
      try { closeSync(dirFd); } catch { /* already closed */ }
    }
  }
}

function treeManifest(root: string, excludeSubtree: string | null): ManifestPair[] {
  const plan = planTreeManifest(root, excludeSubtree);
  const entries: ManifestEntry[] = [];
  for (const file of plan.files) {
    let hashed: ManifestEntry["after"] & {digest: string};
    try {
      hashed = hashFile(root, file.relative, plan.chunk_bytes);
    } catch {
      throw valueError("task input view contains an unsafe file");
    }
    entries.push({relative: file.relative, digest: hashed.digest, after: hashed});
  }
  return finalizeTreeManifest(plan.files, entries);
}

export function validateTaskInputs(taskDir: string, entrypoint: string): null {
  return guard(() => {
    const paths = validateAgentTaskPaths(taskDir, entrypoint);
    treeManifest(paths.source, null);
    return null;
  });
}

function chmodTree(root: string, fileMode: number, dirMode: number): void {
  const rootFd = openDirBeneath(root, ".", false);
  const walk = (dirFd: number): void => {
    const names = readdirSync(procPath(dirFd));
    for (const name of names) {
      const child = procPath(dirFd, name);
      let info;
      try {
        info = lstatSync(child);
      } catch (error) {
        if (isMissing(error)) continue;
        throw error;
      }
      if (info.isDirectory()) {
        let childFd = -1;
        try {
          childFd = openSync(child, dirFlags());
          if (!fstatSync(childFd).isDirectory()) continue;
          walk(childFd);
          fchmodSync(childFd, dirMode);
        } catch (error) {
          if (isMissing(error) || errnoCode(error) === "ELOOP") continue;
          throw error;
        } finally {
          if (childFd >= 0) {
            try { closeSync(childFd); } catch { /* already closed */ }
          }
        }
      } else if (info.isFile()) {
        let fileFd = -1;
        try {
          fileFd = openSync(child, readFlags());
          if (!fstatSync(fileFd).isFile()) continue;
          fchmodSync(fileFd, fileMode);
        } catch (error) {
          if (isMissing(error) || errnoCode(error) === "ELOOP") continue;
          throw error;
        } finally {
          if (fileFd >= 0) {
            try { closeSync(fileFd); } catch { /* already closed */ }
          }
        }
      }
    }
    fchmodSync(dirFd, dirMode);
  };
  try {
    walk(rootFd);
  } finally {
    try { closeSync(rootFd); } catch { /* already closed */ }
  }
}

export function makeWritableTree(root: string): void {
  let rootFd = -1;
  try {
    rootFd = openSync(root, dirFlags());
  } catch {
    return;
  }
  const walk = (dirFd: number): void => {
    try { fchmodSync(dirFd, 0o700); } catch { /* best effort */ }
    const names = readdirSync(procPath(dirFd));
    for (const name of names) {
      const child = procPath(dirFd, name);
      const info = lstatSync(child);
      if (info.isDirectory()) {
        const childFd = openSync(child, dirFlags());
        try {
          if (fstatSync(childFd).isDirectory()) walk(childFd);
        } finally {
          closeSync(childFd);
        }
      } else if (info.isFile()) {
        const fileFd = openSync(child, readFlags());
        try {
          if (fstatSync(fileFd).isFile()) fchmodSync(fileFd, 0o600);
        } finally {
          closeSync(fileFd);
        }
      }
    }
  };
  try {
    walk(rootFd);
  } catch {
    // Best-effort cleanup; the caller preserves the original failure.
  } finally {
    try { closeSync(rootFd); } catch { /* already closed */ }
  }
}

export function prepareTaskView(
  taskDir: string,
  runRoot: string,
  entrypoint: string,
): string {
  return guard(() => {
    const paths = validateAgentTaskPaths(taskDir, entrypoint);
    const source = paths.source;
    const excluded = paths.entrypoint;
    mkdirSync(runRoot, {recursive: true, mode: 0o700});
    const pathPlan = planTaskViewPaths(source, runRoot);
    const destination = pathPlan.destination;
    const sourcePairs = treeManifest(source, pathPlan.exclude_subtree)
      .filter(([relative]) => relative !== excluded);
    if (inspectTaskViewDestination(destination) === "directory") {
      verifyTaskViewManifest(sourcePairs, treeManifest(destination, null));
      return destination;
    }
    const copyPlan = planTaskCopy(sourcePairs);
    const stage = mkdtempSync(joinPath(runRoot, copyPlan.stage_prefix));
    let totalBytes = 0;
    try {
      for (const [relative, expectedSize, expectedHash] of copyPlan.entries) {
        const sourceParts = splitRelative(relative);
        const target = joinPath(stage, relative);
        mkdirSync(dirname(target), {recursive: true});
        let dirFd = -1;
        let inputFd = -1;
        let outputFd = -1;
        try {
          dirFd = openDirBeneath(source, sourceParts.parent, false);
          const before = fstatSync(
            (inputFd = openSync(procPath(dirFd, sourceParts.name), readFlags())),
            {bigint: true},
          );
          if (!before.isFile()) throw errorWithName("OSError", "expected a regular file");
          outputFd = openSync(target, writeFlags() | constants.O_EXCL, 0o666);
          const hash = createHash("sha256");
          let copied = 0;
          while (true) {
            const buffer = Buffer.allocUnsafe(copyPlan.chunk_bytes);
            const count = readSync(inputFd, buffer, 0, copyPlan.chunk_bytes, null);
            if (count === 0) break;
            const chunk = count === copyPlan.chunk_bytes
              ? buffer
              : buffer.subarray(0, count);
            copied += count;
            totalBytes += count;
            if (totalBytes > copyPlan.max_bytes) throw valueError(copyPlan.size_error);
            hash.update(chunk);
            writeAll(outputFd, chunk);
          }
          const after = fstatSync(inputFd, {bigint: true});
          validateCopiedFile({
            before: statId(before),
            after: statId(after),
            copied,
            expected_size: expectedSize,
            digest: hash.digest("hex"),
            expected_hash: expectedHash,
          });
        } finally {
          if (outputFd >= 0) {
            try { closeSync(outputFd); } catch { /* already closed */ }
          }
          if (inputFd >= 0) {
            try { closeSync(inputFd); } catch { /* already closed */ }
          }
          if (dirFd >= 0) {
            try { closeSync(dirFd); } catch { /* already closed */ }
          }
        }
      }
      chmodTree(stage, copyPlan.file_mode, copyPlan.dir_mode);
      renameSync(stage, destination);
    } catch (error) {
      try {
        makeWritableTree(stage);
        rmSync(stage, {recursive: true, force: true});
      } catch {
        // Preserve the original failure; cleanup is best effort.
      }
      throw error;
    }
    verifyTaskViewManifest(sourcePairs, treeManifest(destination, null));
    return destination;
  });
}

export function prepareWorkspaceForContainer(workspace: string): [number, number] {
  return guard(() => {
    let rootFd: number;
    try {
      rootFd = openDirBeneath(workspace, ".", false);
    } catch (error) {
      if (errnoCode(error) === "ENOTDIR" || errnoCode(error) === "ELOOP") {
        throw valueError("agent workspace must be a real directory");
      }
      throw error;
    }
    try {
      const rootInfo = fstatSync(rootFd);
      if (!rootInfo.isDirectory()) {
        throw errorWithName("OSError", "agent workspace must be a real directory");
      }
      const identity = workspaceIdentity(rootInfo.mode);
      const dirMode = (): number | null => {
        const actions = workspacePermissionActions([{path: "", mode: null}]);
        return actions[0]?.mode ?? null;
      };
      const fileMode = (mode: number): number | null => {
        const actions = workspacePermissionActions([{path: "", mode}]);
        return actions[0]?.mode ?? null;
      };
      const walk = (dirFd: number): void => {
        let names: string[];
        try {
          names = readdirSync(procPath(dirFd));
        } catch {
          const mode = dirMode();
          if (mode !== null) {
            try { fchmodSync(dirFd, mode); } catch { /* directory is not ours */ }
          }
          return;
        }
        for (const name of names) {
          const child = procPath(dirFd, name);
          let info;
          try {
            info = lstatSync(child);
          } catch {
            continue;
          }
          if (info.isSymbolicLink()) continue;
          if (info.isDirectory()) {
            let childFd = -1;
            try {
              childFd = openSync(child, dirFlags());
              const actual = fstatSync(childFd);
              if (!actual.isDirectory()) continue;
              const mode = fileMode(actual.mode);
              if (mode !== null) fchmodSync(childFd, mode);
              walk(childFd);
            } catch {
              // Missing, symlinked or unreadable entries are skipped.
            } finally {
              if (childFd >= 0) {
                try { closeSync(childFd); } catch { /* already closed */ }
              }
            }
          } else if (info.isFile()) {
            let fileFd = -1;
            try {
              fileFd = openSync(child, readFlags());
              const actual = fstatSync(fileFd);
              if (!actual.isFile()) continue;
              const mode = fileMode(actual.mode);
              if (mode !== null) fchmodSync(fileFd, mode);
            } catch {
              // Missing, symlinked or unreadable entries are skipped.
            } finally {
              if (fileFd >= 0) {
                try { closeSync(fileFd); } catch { /* already closed */ }
              }
            }
          }
        }
        const mode = dirMode();
        if (mode !== null) fchmodSync(dirFd, mode);
      };
      walk(rootFd);
      return identity;
    } finally {
      try { closeSync(rootFd); } catch { /* already closed */ }
    }
  });
}

export function syncWorkspace(runDir: string, workspace: string): null {
  return guard(() => {
    const rootFd = openDirBeneath(workspace, ".", false);
    try {
      const rootInfo = fstatSync(rootFd);
      if (!rootInfo.isDirectory()) {
        throw errorWithName("OSError", "agent workspace must be a real directory");
      }
      for (const entry of syncViewPlan(runDir, workspace)) {
        const data = readRegularBytes(runDir, entry.name, null);
        let fd = -1;
        let temp = "";
        let created = false;
        try {
          for (let attempt = 0; attempt < 16; attempt += 1) {
            const candidate = `.${entry.name}.${randomBytes(8).toString("hex")}.tmp`;
            const candidatePath = procPath(rootFd, candidate);
            try {
              fd = openSync(candidatePath, writeFlags() | constants.O_EXCL, 0o600);
              temp = candidatePath;
              created = true;
              break;
            } catch (error) {
              if (errnoCode(error) === "EEXIST") continue;
              throw error;
            }
          }
          if (!created) {
            throw errorWithName("OSError", "could not allocate workspace temp file");
          }
          writeAll(fd, data);
          fsyncSync(fd);
          fchownSync(fd, rootInfo.uid, rootInfo.gid);
          fchmodSync(fd, entry.mode);
          closeSync(fd);
          fd = -1;
          renameSync(temp, procPath(rootFd, entry.name));
          created = false;
          fsyncSync(rootFd);
        } finally {
          if (fd >= 0) {
            try { closeSync(fd); } catch { /* already closed */ }
          }
          if (created) {
            try { unlinkSync(temp); } catch { /* best effort */ }
          }
        }
      }
      return null;
    } finally {
      try { closeSync(rootFd); } catch { /* already closed */ }
    }
  });
}
