import {lstatSync, readdirSync} from "node:fs";
import type {BigIntStats} from "node:fs";
import {joinPath, normalizePosixPath, relativePath, valueError} from "./util.mts";

export const MAX_TREE_FILES = 4096;
export const MAX_TREE_BYTES = 2 * 1024 * 1024 * 1024;
export const CHUNK_BYTES = 1024 * 1024;
const MAX_TREE_BYTES_BIGINT = BigInt(MAX_TREE_BYTES);
const MAX_TREE_FILES_BIGINT = BigInt(MAX_TREE_FILES);

export interface ManifestPlanFile {
  relative: string;
  size: number;
  ino: string;
  mtime_ns: string;
}

export interface TreeManifestPlan {
  files: ManifestPlanFile[];
  chunk_bytes: number;
}

export interface ManifestEntry {
  relative: string;
  digest: string;
  after: {
    ino: string;
    size: string;
    mtime_ns: string;
  };
}

export type ManifestPair = [string, number, string];

function compareCodePoints(left: string, right: string): number {
  const a = Array.from(left);
  const b = Array.from(right);
  const length = Math.min(a.length, b.length);
  for (let index = 0; index < length; index += 1) {
    const ca = a[index]?.codePointAt(0) ?? 0;
    const cb = b[index]?.codePointAt(0) ?? 0;
    if (ca !== cb) return ca - cb;
  }
  return a.length - b.length;
}

function isExcluded(relative: string, exclude: string): boolean {
  if (exclude === ".") return true;
  return relative === exclude || relative.startsWith(exclude + "/");
}

export function planTreeManifest(
  rootInput: string,
  excludeSubtreeInput: string | null,
): TreeManifestPlan {
  const root = normalizePosixPath(rootInput);
  const exclude = excludeSubtreeInput === null
    ? null
    : normalizePosixPath(excludeSubtreeInput);
  const files: ManifestPlanFile[] = [];
  let totalBytes = 0n;

  const walk = (dir: string): void => {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      return;
    }
    const directories: Array<{name: string; relative: string}> = [];
    const regularFiles: Array<{name: string; relative: string; stats: BigIntStats}> = [];
    for (const name of names) {
      const child = joinPath(dir, name);
      let stats: BigIntStats;
      try {
        stats = lstatSync(child, {bigint: true});
      } catch {
        throw valueError("task input view contains an unsafe file");
      }
      if (stats.isSymbolicLink()) continue;
      const relative = relativePath(root, child);
      if (stats.isDirectory()) {
        if (exclude !== null && isExcluded(relative, exclude)) continue;
        directories.push({name, relative});
      } else {
        regularFiles.push({name, relative, stats});
      }
    }
    directories.sort((left, right) => compareCodePoints(left.name, right.name));
    regularFiles.sort((left, right) => compareCodePoints(left.name, right.name));
    for (const entry of regularFiles) {
      if (!entry.stats.isFile()) continue;
      if (entry.stats.nlink !== 1n) {
        throw valueError("hard-linked task input is not safe to expose");
      }
      files.push({
        relative: entry.relative,
        size: Number(entry.stats.size),
        ino: entry.stats.ino.toString(),
        mtime_ns: entry.stats.mtimeNs.toString(),
      });
      totalBytes += entry.stats.size;
      if (BigInt(files.length) > MAX_TREE_FILES_BIGINT) {
        throw valueError("task input view exceeds file-count limit");
      }
      if (totalBytes > MAX_TREE_BYTES_BIGINT) {
        throw valueError("task input view exceeds size limit");
      }
    }
    for (const entry of directories) {
      walk(joinPath(dir, entry.name));
    }
  };

  walk(root);
  return {files, chunk_bytes: CHUNK_BYTES};
}

export function finalizeTreeManifest(
  planFiles: readonly ManifestPlanFile[],
  entries: readonly ManifestEntry[],
): ManifestPair[] {
  if (entries.length !== planFiles.length) {
    throw valueError("task input changed while hashing");
  }
  const pairs: ManifestPair[] = [];
  for (let index = 0; index < planFiles.length; index += 1) {
    const expected = planFiles[index];
    const entry = entries[index];
    if (expected === undefined || entry === undefined) {
      throw valueError("task input changed while hashing");
    }
    if (
      entry.relative !== expected.relative ||
      entry.after.ino !== expected.ino ||
      entry.after.size !== String(expected.size) ||
      entry.after.mtime_ns !== expected.mtime_ns
    ) {
      throw valueError("task input changed while hashing");
    }
    pairs.push([expected.relative, expected.size, entry.digest]);
  }
  return pairs;
}

export function verifyTaskViewManifest(
  expected: readonly ManifestPair[],
  actual: readonly ManifestPair[],
): null {
  if (expected.length !== actual.length) {
    throw valueError("task input view does not match source");
  }
  const actualMap = new Map<string, [string, string]>();
  for (const [relative, size, digest] of actual) {
    actualMap.set(relative, [String(size), digest]);
  }
  for (const [relative, size, digest] of expected) {
    const found = actualMap.get(relative);
    if (found === undefined || found[0] !== String(size) || found[1] !== digest) {
      throw valueError("task input view does not match source");
    }
  }
  return null;
}

export interface TaskCopyPlan {
  entries: ManifestPair[];
  stage_prefix: string;
  chunk_bytes: number;
  max_bytes: number;
  size_error: string;
  changed_error: string;
  file_mode: number;
  dir_mode: number;
}

export function planTaskCopy(manifest: readonly ManifestPair[]): TaskCopyPlan {
  const entries = [...manifest].sort((left, right) =>
    compareCodePoints(left[0], right[0]));
  return {
    entries,
    stage_prefix: ".agent-task-input-",
    chunk_bytes: CHUNK_BYTES,
    max_bytes: MAX_TREE_BYTES,
    size_error: "task input view exceeds size limit",
    changed_error: "task input changed while copying",
    file_mode: 0o444,
    dir_mode: 0o555,
  };
}

export interface CopiedFileInput {
  before: {ino: string; size: string; mtime_ns: string};
  after: {ino: string; size: string; mtime_ns: string};
  copied: number;
  expected_size: number;
  digest: string;
  expected_hash: string;
}

export function validateCopiedFile(input: CopiedFileInput): null {
  if (
    input.before.ino !== input.after.ino ||
    input.before.size !== input.after.size ||
    input.before.mtime_ns !== input.after.mtime_ns ||
    input.copied !== input.expected_size ||
    input.digest !== input.expected_hash
  ) {
    throw valueError("task input changed while copying");
  }
  return null;
}
