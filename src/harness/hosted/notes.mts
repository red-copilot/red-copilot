import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readSync,
  readdirSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import {randomUUID} from "node:crypto";
import {basename, join} from "node:path";
import {redact} from "./commander.mts";
import {
  commanderSecrets,
  helpFile,
  MAX_NOTES_CHARS,
  MAX_PLAYBOOK_CHARS,
  MAX_PROMPT_CHARS,
  MAX_SHARED_NOTES,
  notesDir,
  playbookDir,
} from "./config.mts";
import type {Logger} from "./config.mts";
import {
  codePointLength,
  errorName,
  isSystemError,
  sliceCodePoints,
  sliceCodePointsEnd,
} from "./util.mts";

function procPath(directory: number, name: string): string {
  return `/proc/self/fd/${directory}/${name}`;
}

function openNotesDirectory(env: NodeJS.ProcessEnv): number {
  return openSync(
    notesDir(env),
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY,
  );
}

export interface ReadSharedOptions {
  marker?: string;
  completeOnly?: boolean;
  tail?: boolean;
  redactForModel?: boolean;
  env?: NodeJS.ProcessEnv;
}

export function readSharedText(
  name: string,
  limit: number,
  options: ReadSharedOptions = {},
): string {
  const env = options.env ?? process.env;
  if (limit <= 0 || !name || basename(name) !== name || name === "." || name === "..") {
    return "";
  }
  const marker = options.marker ?? "[truncated]";
  const completeOnly = options.completeOnly ?? false;
  const tail = options.tail ?? false;
  const redactForModel = options.redactForModel ?? false;
  let data: Buffer = Buffer.alloc(0);
  let offset = 0;
  let byteLimit = 0;
  try {
    const directory = openNotesDirectory(env);
    try {
      const flags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;
      const descriptor = openSync(procPath(directory, name), flags);
      try {
        const info = fstatSync(descriptor);
        if (!info.isFile() || info.nlink !== 1) return "";
        // Read an extra flag-length of overlap before selecting a tail
        // excerpt, so redaction can see a flag crossing the excerpt edge.
        byteLimit = 4 * limit + (redactForModel ? 1024 : 0);
        offset = tail ? Math.max(0, info.size - byteLimit) : 0;
        const capacity = byteLimit + 1;
        const buffer = Buffer.alloc(capacity);
        let total = 0;
        while (total < capacity) {
          const count = readSync(
            descriptor,
            buffer,
            total,
            capacity - total,
            offset + total,
          );
          if (count <= 0) break;
          total += count;
        }
        data = buffer.subarray(0, total);
      } finally {
        closeSync(descriptor);
      }
    } finally {
      closeSync(directory);
    }
  } catch {
    return "";
  }
  let text = data.subarray(0, byteLimit).toString("utf8").trim();
  let truncated = offset > 0 || data.length > byteLimit ||
    codePointLength(text) > limit;
  if (redactForModel) {
    text = redact(text, commanderSecrets(env));
    truncated = truncated || codePointLength(text) > limit;
  }
  if (!truncated) return text;
  if (completeOnly) return "";
  if (!tail) {
    return sliceCodePoints(text, limit).trimEnd() + "\n" + marker;
  }
  const tailMarker = "[earlier content omitted]\n";
  if (limit <= codePointLength(tailMarker)) return "";
  const bodyLimit = limit - codePointLength(tailMarker);
  return tailMarker + sliceCodePointsEnd(text, bodyLimit).trimStart();
}

export function publishNote(name: string, text: string, env: NodeJS.ProcessEnv): void {
  const directory = openNotesDirectory(env);
  try {
    const base = basename(name);
    const dot = base.lastIndexOf(".");
    const stem = dot > 0 ? base.slice(0, dot) : base;
    const cleaned = stem.replace(/^_+/, "");
    const temporary = `.${cleaned}-${randomUUID().replaceAll("-", "")}.tmp`;
    const temporaryPath = procPath(directory, temporary);
    try {
      const flags = constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL |
        constants.O_NOFOLLOW;
      const descriptor = openSync(temporaryPath, flags, 0o600);
      try {
        writeFileSync(descriptor, text, {encoding: "utf8"});
      } finally {
        closeSync(descriptor);
      }
      renameSync(temporaryPath, procPath(directory, name));
    } finally {
      try {
        unlinkSync(temporaryPath);
      } catch (error) {
        if (!(isSystemError(error) && error.code === "ENOENT")) throw error;
      }
    }
  } finally {
    closeSync(directory);
  }
}

export function writeCommanderDigest(digest: string, env: NodeJS.ProcessEnv): void {
  publishNote("_commander.md", digest, env);
}

export function recordLifecycle(
  outcome: string,
  commanderTimeout: boolean,
  env: NodeJS.ProcessEnv,
  log: Logger,
): void {
  // Diagnostic only. Workers share this directory. Never use it to resume,
  // evaluate progress or authorize a platform operation.
  const summary = {outcome, commander_timeout: commanderTimeout};
  try {
    publishNote("_lifecycle.json", JSON.stringify(summary) + "\n", env);
  } catch (error) {
    log(`lifecycle summary unavailable: ${errorName(error)}`);
  }
}

export function readNotes(
  code: string,
  env: NodeJS.ProcessEnv,
  maxChars: number = MAX_NOTES_CHARS,
): string {
  return readSharedText(`${code}.md`, maxChars, {
    marker: "[note truncated for the brief]",
    redactForModel: true,
    env,
  });
}

export function readPlaybook(
  direction: string,
  env: NodeJS.ProcessEnv,
  maxChars: number = MAX_PLAYBOOK_CHARS,
): string {
  let text: string;
  try {
    text = readFileSync(join(playbookDir(env), `${direction}.md`), "utf8").trim();
  } catch {
    return "";
  }
  return sliceCodePoints(text, maxChars);
}

export function readHelpText(
  env: NodeJS.ProcessEnv,
  maxChars: number = MAX_PROMPT_CHARS,
): string {
  let text = "";
  try {
    text = readFileSync(helpFile(env), "utf8").trim();
  } catch {
    text = "";
  }
  if (!text) text = (env.CYBER_ARENA_HELP_MARKDOWN ?? "").trim();
  return sliceCodePoints(text, maxChars);
}

export interface SharedNotes {
  rows: string[];
  families: boolean;
}

export function sharedNotes(
  currentCode: string,
  directions: ReadonlyMap<string, string>,
  env: NodeJS.ProcessEnv,
  maxSharedNotes: number = MAX_SHARED_NOTES,
): SharedNotes {
  const directory = notesDir(env);
  let names: string[];
  try {
    names = readdirSync(directory);
  } catch {
    names = [];
  }
  const rows: string[] = [];
  for (const name of names.filter((item) => item.endsWith(".md")).sort()) {
    const code = name.slice(0, -3);
    if (code === currentCode || code === "_families") continue;
    const direction = directions.get(code);
    if (direction === undefined) continue;
    rows.push(`\`${join(directory, name)}\` (${direction})`);
    if (rows.length >= maxSharedNotes) break;
  }
  let families = false;
  try {
    families = statSync(join(directory, "_families.md")).isFile();
  } catch {
    families = false;
  }
  return {rows, families};
}
