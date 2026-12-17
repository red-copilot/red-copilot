import {createLogger, MAX_SOLVER_RESPONSE_BYTES, SOLVER_PREFIX} from "./config.mts";
import type {Logger} from "./config.mts";
import {httpRequestText} from "./http.mts";
import {
  errorDescription,
  errorName,
  isRecord,
  isSystemError,
  pyTruthy,
  quotePython,
  requiredEnv,
  toInteger,
} from "./util.mts";
import type {Entry} from "./util.mts";

const FORBIDDEN_CODES: ReadonlySet<string> = new Set([
  ".",
  "..",
  "_board",
  "_commander",
  "_families",
  "_blackboard",
  "_retrospective",
  "_retrospective_audit",
  "_subagents",
  "_lifecycle",
  "final-report",
]);

export class SolverError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SolverError";
  }
}

export interface SolverLike {
  challenges(signal?: AbortSignal): Promise<Entry[]>;
  start(code: string): Promise<Entry>;
  close(code: string): Promise<void>;
  finish(): Promise<string>;
}

export function firstField(entry: Entry, ...keys: string[]): unknown {
  for (const key of keys) {
    const value = entry[key];
    if (value !== undefined && value !== null) return value;
  }
  return undefined;
}

export function codeOf(entry: Entry): string {
  const value = firstField(entry, "unique_code", "uniqueCode", "id");
  return pyTruthy(value) ? String(value) : "";
}

export function nameOf(entry: Entry): string {
  const value = firstField(entry, "name", "title");
  return pyTruthy(value) ? String(value) : codeOf(entry);
}

export function pointsOf(entry: Entry): number {
  const raw = firstField(entry, "points", "score", "total_score", "totalScore");
  const value = pyTruthy(raw) ? raw : 0;
  return Math.max(0, toInteger(value, 0));
}

export function flagTotal(entry: Entry): number {
  const raw = firstField(
    entry,
    "flag_count",
    "flagCount",
    "total_flag_count",
    "totalFlagCount",
    "flags",
  );
  const value = raw === undefined || raw === null ? 1 : (pyTruthy(raw) ? raw : 1);
  return Math.max(1, toInteger(value, 1));
}

export function correctCount(entry: Entry): number {
  const raw = firstField(entry, "correct_flag_count", "correctFlagCount");
  const value = pyTruthy(raw) ? raw : 0;
  return Math.max(0, toInteger(value, 0));
}

function asciiDigits(value: unknown): boolean {
  if (typeof value === "boolean" || value === null || value === undefined) return false;
  if (typeof value === "number") return Number.isInteger(value) && value >= 0;
  if (typeof value === "string") return /^[0-9]+$/.test(value);
  return false;
}

export function completed(entry: Entry): boolean {
  // Conflicting fields and display defaults cannot establish completion.
  const value = firstField(entry, "is_completed", "isCompleted");
  const declared = value !== undefined && value !== null &&
    ["true", "1"].includes(String(value).trim().toLowerCase());
  if (value !== undefined && value !== null && !declared) return false;
  const total = firstField(entry, "flag_count", "flagCount", "flags");
  const correct = firstField(entry, "correct_flag_count", "correctFlagCount");
  if ((correct === undefined || correct === null) &&
      (total === undefined || total === null)) {
    return declared;
  }
  if (!asciiDigits(total) || !asciiDigits(correct)) return false;
  const totalNumber = Number.parseInt(String(total), 10);
  const correctNumber = Number.parseInt(String(correct), 10);
  return totalNumber > 0 && totalNumber === correctNumber;
}

export function entryList(body: unknown): unknown[] {
  if (Array.isArray(body)) return body;
  if (isRecord(body)) {
    for (const key of ["items", "challenges", "data", "results"]) {
      const value = body[key];
      if (Array.isArray(value)) return value;
    }
  }
  return [];
}

export function entriesOf(body: unknown): Entry[] {
  return entryList(body).filter(isRecord);
}

function isPrintableCode(code: string): boolean {
  for (const char of code) {
    const point = char.codePointAt(0);
    if (point === 0x20) continue;
    if (/[\p{C}\p{Z}]/u.test(char)) return false;
  }
  return true;
}

export function validatedSnapshot(body: unknown): Entry[] {
  // Silently dropping a malformed row can make a live attempt look complete.
  const rawList = entryList(body);
  const entries = entriesOf(body);
  if (entries.length === 0 || entries.length !== rawList.length) {
    throw new SolverError("empty or malformed challenge list");
  }
  const seen = new Set<string>();
  for (const entry of entries) {
    const raw = firstField(entry, "unique_code", "uniqueCode", "id");
    const code = codeOf(entry);
    const rawTypeOk = typeof raw === "string" ||
      (typeof raw === "number" && Number.isInteger(raw));
    if (
      !rawTypeOk ||
      !code ||
      seen.has(code) ||
      !isPrintableCode(code) ||
      code.trim() !== code ||
      code.includes("/") ||
      code.includes("\\") ||
      FORBIDDEN_CODES.has(code)
    ) {
      throw new SolverError("invalid or duplicate challenge code");
    }
    seen.add(code);
  }
  return entries;
}

export function isCapacityError(error: unknown): boolean {
  const text = error instanceof Error ? error.message.toLowerCase() : String(error).toLowerCase();
  return text.includes("409") || text.includes("environment_limit");
}

export function solverRoots(base: string): string[] {
  const root = base.replace(/\/+$/, "");
  if (root.endsWith(SOLVER_PREFIX)) {
    return [root, root.slice(0, -SOLVER_PREFIX.length)];
  }
  return [root + SOLVER_PREFIX, root];
}

export function solverUrl(base: string, path: string): string {
  const roots = solverRoots(base);
  return (roots[0] ?? "") + path;
}

export interface SolverOptions {
  env?: NodeJS.ProcessEnv;
  log?: Logger;
  maxResponseBytes?: number;
  raw?: (method: string, path: string, signal?: AbortSignal) => Promise<string> | string;
}

/** Attempt-scoped challenge API used to start, poll and release targets. */
export class Solver implements SolverLike {
  root: string | null = null;
  private readonly env: NodeJS.ProcessEnv;
  private readonly log: Logger;
  private readonly maxResponseBytes: number;
  private readonly rawFn: (
    method: string,
    path: string,
    signal?: AbortSignal,
  ) => Promise<string> | string;

  constructor(options: SolverOptions = {}) {
    this.env = options.env ?? process.env;
    this.log = options.log ?? createLogger(this.env);
    this.maxResponseBytes = options.maxResponseBytes ?? MAX_SOLVER_RESPONSE_BYTES;
    this.rawFn = options.raw ??
      ((method, path, signal) => this.request(method, path, signal));
  }

  async raw(
    method: string,
    path: string,
    signal?: AbortSignal,
  ): Promise<string> {
    return await this.rawFn(method, path, signal);
  }

  async challenges(signal?: AbortSignal): Promise<Entry[]> {
    const text = await this.raw("GET", "/challenges", signal);
    const body: unknown = JSON.parse(text || "{}");
    return validatedSnapshot(body);
  }

  async start(code: string): Promise<Entry> {
    // wait=0 returns the current state immediately; the worker polls
    // container_status itself instead of blocking the driver for 30s.
    const path = `/challenges/start?unique_code=${quotePython(code)}&wait=0`;
    const text = await this.raw("POST", path);
    const body: unknown = JSON.parse(text || "{}");
    return isRecord(body) ? body : {};
  }

  async close(code: string): Promise<void> {
    const path = `/challenges/close?unique_code=${quotePython(code)}`;
    try {
      await this.raw("POST", path);
    } catch (error) {
      if (!(error instanceof SolverError)) throw error;
      this.log(`close ${code} failed: ${errorDescription(error)}`);
    }
  }

  async finish(): Promise<string> {
    return await this.raw("POST", "/challenges/finish");
  }

  private async request(
    method: string,
    path: string,
    signal?: AbortSignal,
  ): Promise<string> {
    const token = requiredEnv(this.env, "ARENA_SOLVER_TOKEN");
    const base = requiredEnv(this.env, "ARENA_SOLVER_BASE_URL");
    const roots = this.root !== null ? [this.root] : solverRoots(base);
    const query = path.indexOf("?");
    const endpoint = query >= 0 ? path.slice(0, query) : path;
    let last: SolverError | null = null;
    for (let index = 0; index < roots.length; index++) {
      const root = roots[index];
      if (root === undefined) continue;
      let response;
      try {
        const options: {
          method: string;
          headers: Record<string, string>;
          timeoutMs: number;
          maxBytes: number;
          errorLimit: number;
          signal?: AbortSignal;
        } = {
          method,
          headers: {
            "content-type": "application/json",
            BENCHMARK_TOKEN: token,
            Authorization: `Bearer ${token}`,
          },
          timeoutMs: 30_000,
          maxBytes: this.maxResponseBytes,
          errorLimit: 512,
        };
        if (signal !== undefined) options.signal = signal;
        response = await httpRequestText(root + path, options);
      } catch (error) {
        const label = isSystemError(error) && error.code ? error.code : errorName(error);
        throw new SolverError(`${method} ${endpoint} -> ${label}`);
      }
      if (response.status >= 200 && response.status < 300) {
        if (response.truncated || response.body.length > this.maxResponseBytes) {
          throw new SolverError("solver response too large");
        }
        this.root = root;
        return response.body.toString("utf8");
      }
      const limited = response.body.toString("utf8").toLowerCase().includes(
        "environment_limit",
      );
      const reason = limited ? " environment_limit" : "";
      last = new SolverError(
        `${method} ${endpoint} -> HTTP ${response.status}${reason}`,
      );
      if ((response.status === 404 || response.status === 405) && index + 1 < roots.length) {
        this.log(
          `solver API returned ${response.status} for ${root}${endpoint}; trying the next root`,
        );
        continue;
      }
      throw last;
    }
    throw last ?? new SolverError(`${method} ${endpoint} -> no reachable solver root`);
  }
}
