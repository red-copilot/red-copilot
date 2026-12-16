import {createHash, randomUUID} from "node:crypto";
import {
  chmodSync,
  closeSync,
  fsyncSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import {dirname, join} from "node:path";
import {notesDir} from "./config.mts";
import {isSystemError} from "./util.mts";

export type BudgetKind = "pane_restart" | "key_rotation" | "task_failure";

export interface CodeBudget {
  pane_restart: number;
  key_rotation: number;
  task_failure: number;
}

export interface RuntimeState {
  version: 1;
  global: CodeBudget;
  codes: Record<string, CodeBudget>;
  updated_at: string;
}

export interface RuntimeEvent {
  seq: number;
  ts: string;
  type: string;
  kind?: string | undefined;
  code?: string | undefined;
  count?: number | undefined;
  reason?: string | undefined;
  prev: string;
  hash: string;
}

export const RUNTIME_GENESIS = "0".repeat(64);

export function stateDir(env: NodeJS.ProcessEnv): string {
  const explicit = (env.ARENA_STATE_DIR ?? "").trim();
  if (explicit) return explicit;
  return join(dirname(notesDir(env)), "run", "state");
}

export function runtimeStatePath(env: NodeJS.ProcessEnv): string {
  return join(stateDir(env), "runtime.json");
}

export function runtimeEventsPath(env: NodeJS.ProcessEnv): string {
  return join(stateDir(env), "runtime-events.jsonl");
}

export function ensureStateDir(env: NodeJS.ProcessEnv): string {
  const dir = stateDir(env);
  mkdirSync(dir, {recursive: true, mode: 0o700});
  const info = lstatSync(dir);
  if (info.isSymbolicLink() || !info.isDirectory()) {
    throw new Error(`state path is not a directory: ${dir}`);
  }
  try {
    chmodSync(dir, 0o700);
  } catch {
    // Permission tightening is best-effort on filesystems without chmod.
  }
  return dir;
}

function assertNotSymlink(path: string, allowMissing = true): void {
  try {
    const info = lstatSync(path);
    if (info.isSymbolicLink()) throw new Error(`refusing symlink state path: ${path}`);
    if (!info.isFile()) throw new Error(`state path is not a regular file: ${path}`);
  } catch (error) {
    if (allowMissing && isSystemError(error) && error.code === "ENOENT") return;
    throw error;
  }
}

function ensureParent(path: string): void {
  mkdirSync(dirname(path), {recursive: true, mode: 0o700});
}

export function atomicWriteText(path: string, text: string, mode = 0o600): void {
  ensureParent(path);
  assertNotSymlink(path);
  const temporary = `${path}.${randomUUID().replaceAll("-", "")}.tmp`;
  let descriptor: number | undefined;
  try {
    descriptor = openSync(temporary, "wx", mode);
    writeSync(descriptor, text);
    fsyncSync(descriptor);
    closeSync(descriptor);
    descriptor = undefined;
    chmodSync(temporary, mode);
    renameSync(temporary, path);
    chmodSync(path, mode);
    try {
      const dirDescriptor = openSync(dirname(path), "r");
      try {
        fsyncSync(dirDescriptor);
      } finally {
        closeSync(dirDescriptor);
      }
    } catch {
      // Directory fsync is best-effort on special filesystems.
    }
  } finally {
    if (descriptor !== undefined) closeSync(descriptor);
    try {
      unlinkSync(temporary);
    } catch {
      // Already renamed or never created.
    }
  }
}

export function readJsonState<T>(path: string, fallback: T): T {
  assertNotSymlink(path);
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    if (isSystemError(error) && error.code === "ENOENT") return fallback;
    throw error;
  }
  return JSON.parse(raw) as T;
}

function emptyBudget(): CodeBudget {
  return {pane_restart: 0, key_rotation: 0, task_failure: 0};
}

export function emptyRuntimeState(): RuntimeState {
  return {
    version: 1,
    global: emptyBudget(),
    codes: {},
    updated_at: new Date().toISOString(),
  };
}

function normalizeBudget(value: unknown): CodeBudget {
  const record = typeof value === "object" && value !== null
    ? value as Record<string, unknown>
    : {};
  const count = (key: string): number => {
    const raw = record[key];
    return typeof raw === "number" && Number.isInteger(raw) && raw >= 0 ? raw : 0;
  };
  return {
    pane_restart: count("pane_restart"),
    key_rotation: count("key_rotation"),
    task_failure: count("task_failure"),
  };
}

export function loadRuntimeState(env: NodeJS.ProcessEnv): RuntimeState {
  const path = runtimeStatePath(env);
  const raw = readJsonState<unknown>(path, null);
  if (raw === null) return emptyRuntimeState();
  if (typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error(`invalid runtime state at ${path}`);
  }
  const record = raw as Record<string, unknown>;
  if (record["version"] !== 1) throw new Error(`invalid runtime state version at ${path}`);
  const codesRaw = record["codes"];
  const codes: Record<string, CodeBudget> = {};
  if (codesRaw && typeof codesRaw === "object" && !Array.isArray(codesRaw)) {
    for (const [code, value] of Object.entries(codesRaw as Record<string, unknown>)) {
      if (code) codes[code] = normalizeBudget(value);
    }
  }
  return {
    version: 1,
    global: normalizeBudget(record["global"]),
    codes,
    updated_at: typeof record["updated_at"] === "string"
      ? record["updated_at"]
      : new Date().toISOString(),
  };
}

export function saveRuntimeState(env: NodeJS.ProcessEnv, state: RuntimeState): void {
  ensureStateDir(env);
  state.updated_at = new Date().toISOString();
  atomicWriteText(runtimeStatePath(env), JSON.stringify(state, null, 2) + "\n", 0o600);
}

export function budgetFor(state: RuntimeState, code: string): CodeBudget {
  const existing = state.codes[code];
  if (existing) return existing;
  const created = emptyBudget();
  state.codes[code] = created;
  return created;
}

function canonicalEvent(event: Omit<RuntimeEvent, "hash">): string {
  return JSON.stringify({
    seq: event.seq,
    ts: event.ts,
    type: event.type,
    kind: event.kind ?? null,
    code: event.code ?? null,
    count: event.count ?? null,
    reason: event.reason ?? null,
    prev: event.prev,
  });
}

function lastRuntimeEvent(path: string): RuntimeEvent | null {
  assertNotSymlink(path);
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    if (isSystemError(error) && error.code === "ENOENT") return null;
    throw error;
  }
  const lines = raw.split("\n").filter((line) => line.trim());
  if (lines.length === 0) return null;
  return JSON.parse(lines[lines.length - 1] ?? "") as RuntimeEvent;
}

export function appendRuntimeEvent(
  env: NodeJS.ProcessEnv,
  event: Omit<RuntimeEvent, "seq" | "ts" | "prev" | "hash">,
): RuntimeEvent {
  ensureStateDir(env);
  const path = runtimeEventsPath(env);
  const previous = lastRuntimeEvent(path);
  const seq = (previous?.seq ?? 0) + 1;
  const prev = previous?.hash ?? RUNTIME_GENESIS;
  const base: Omit<RuntimeEvent, "hash"> = {
    seq,
    ts: new Date().toISOString(),
    type: event.type,
    kind: event.kind,
    code: event.code,
    count: event.count,
    reason: event.reason,
    prev,
  };
  const hash = createHash("sha256").update(canonicalEvent(base)).digest("hex");
  const full: RuntimeEvent = {...base, hash};
  assertNotSymlink(path);
  const descriptor = openSync(path, "a", 0o600);
  try {
    writeSync(descriptor, JSON.stringify(full) + "\n");
    fsyncSync(descriptor);
    chmodSync(path, 0o600);
  } finally {
    closeSync(descriptor);
  }
  return full;
}

export function recordBudget(
  env: NodeJS.ProcessEnv,
  kind: BudgetKind,
  options: {code?: string | undefined; reason: string; delta?: number | undefined},
): {global: CodeBudget; code: CodeBudget | null; count: number} {
  const delta = options.delta ?? 1;
  if (!Number.isInteger(delta) || delta <= 0) throw new Error("budget delta must be positive");
  const state = loadRuntimeState(env);
  state.global[kind] += delta;
  let codeBudget: CodeBudget | null = null;
  if (options.code) {
    codeBudget = budgetFor(state, options.code);
    codeBudget[kind] += delta;
  }
  saveRuntimeState(env, state);
  appendRuntimeEvent(env, {
    type: "budget",
    kind,
    code: options.code,
    count: codeBudget ? codeBudget[kind] : state.global[kind],
    reason: options.reason,
  });
  return {
    global: {...state.global},
    code: codeBudget ? {...codeBudget} : null,
    count: codeBudget ? codeBudget[kind] : state.global[kind],
  };
}

export function resetCodeBudget(
  env: NodeJS.ProcessEnv,
  code: string,
  kind: BudgetKind,
  reason: string,
): CodeBudget {
  const state = loadRuntimeState(env);
  const budget = budgetFor(state, code);
  budget[kind] = 0;
  saveRuntimeState(env, state);
  appendRuntimeEvent(env, {
    type: "budget_reset",
    kind,
    code,
    count: 0,
    reason,
  });
  return {...budget};
}

export interface RuntimeEventsCheck {
  valid: boolean;
  count: number;
  head: string;
  errors: string[];
}

export function verifyRuntimeEvents(env: NodeJS.ProcessEnv): RuntimeEventsCheck {
  const path = runtimeEventsPath(env);
  let raw: string;
  try {
    raw = readFileSync(path, "utf8");
  } catch (error) {
    if (isSystemError(error) && error.code === "ENOENT") {
      return {valid: true, count: 0, head: RUNTIME_GENESIS, errors: []};
    }
    throw error;
  }
  const errors: string[] = [];
  let prev = RUNTIME_GENESIS;
  let seq = 0;
  let head = RUNTIME_GENESIS;
  const lines = raw.split("\n");
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index] ?? "";
    if (!line.trim()) continue;
    let event: RuntimeEvent;
    try {
      event = JSON.parse(line) as RuntimeEvent;
    } catch (error) {
      errors.push(`line ${index + 1}: invalid JSON (${String(error)})`);
      continue;
    }
    const expected = seq + 1;
    if (event.seq !== expected) {
      errors.push(`line ${index + 1}: expected seq ${expected}, got ${String(event.seq)}`);
    }
    if (event.prev !== prev) errors.push(`line ${index + 1}: prev hash mismatch`);
    const {hash, ...base} = event;
    const computed = createHash("sha256").update(canonicalEvent(base)).digest("hex");
    if (computed !== hash) errors.push(`line ${index + 1}: hash mismatch`);
    seq = typeof event.seq === "number" ? event.seq : expected;
    prev = typeof hash === "string" ? hash : computed;
    head = prev;
  }
  return {valid: errors.length === 0, count: seq, head, errors};
}
