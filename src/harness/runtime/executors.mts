import {createHash} from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  mkdirSync,
  openSync,
  readSync,
  readdirSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import {join} from "node:path";
import {ValueError, asNumber, isRecord} from "./util.mts";
import type {Fields} from "./util.mts";

export const EXECUTOR_DIRNAME = "executors";
export const SHARED_DIRNAME = "executor-shared";
export const SHARED_FINDINGS_NAME = "shared-findings.md";
export const ARCHIVE_DIRNAME = "executor-archive";
export const MAX_FINDINGS_BYTES = 256 * 1024;
export const MAX_FINDINGS_ARCHIVES = 32;

export const SPLIT_BUDGET_FIELDS = [
  "max_tokens",
  "max_model_calls",
  "max_tool_calls",
  "max_cost_usd",
] as const;

export const SESSION_COUNTER_FIELDS = [
  "tool_calls",
  "model_calls",
  "event_count",
  "verified_actions",
  "execution_succeeded",
  "evidence_confirmed",
  "capability_acquired",
  "goal_advanced",
  "contradicted_actions",
  "pending_actions",
  "skipped_verifications",
  "failure_count",
  "accepted_submissions",
  "rejected_submissions",
] as const;

export const SESSION_STREAK_FIELDS = ["no_progress_count", "unconfirmed_progress"] as const;

export const SHARED_FINDINGS_HEADER =
  "# Shared findings\n" +
  "\n" +
  "Append findings other competing sessions should see. The Harness archives\n" +
  "snapshots of this file. Never write credentials or raw target data here.\n";

export function splitBudgets(budgets: Fields, sessions: number): Fields {
  if (sessions < 1) throw new ValueError("sessions must be at least 1");
  if (sessions === 1) return {...budgets};
  const updates: Fields = {};
  for (const field of SPLIT_BUDGET_FIELDS) {
    const value = budgets[field];
    if (value === null || value === undefined) continue;
    if (field === "max_cost_usd") {
      updates[field] = Math.max(asNumber(value) / sessions, 1e-6);
    } else {
      updates[field] = Math.max(Math.floor(asNumber(value) / sessions), 1);
    }
  }
  return {...budgets, ...updates};
}

export function executorSlug(value: string): string {
  const cleaned = value
    .replace(/[^A-Za-z0-9._-]+/g, "-")
    .replace(/^[-.]+|[-.]+$/g, "");
  return (cleaned || "executor").slice(0, 64);
}

export interface ExecutorPlanInput {
  session_ids: string[];
  executor_ids: string[];
  budgets: Fields;
  run_dir: string;
  max_sessions: number;
}

export interface ExecutorPlanResult {
  sessions: Array<{
    index: number;
    executor_id: string;
    session_id: string;
    root: string;
    workspace: string;
  }>;
  shared_dir: string | null;
  findings_path: string | null;
  budget_share: Fields | null;
}

export function planExecutorSessions(input: ExecutorPlanInput): ExecutorPlanResult {
  const specs = input.session_ids;
  if (specs.length > input.max_sessions) {
    throw new ValueError(
      `at most ${input.max_sessions} competing executors are supported per case`,
    );
  }
  if (specs.length === 0) {
    throw new ValueError("at least one session is required");
  }
  if (specs.length === 1) {
    return {
      sessions: [
        {
          index: 0,
          executor_id: input.executor_ids[0] ?? specs[0] ?? "",
          session_id: specs[0] ?? "",
          root: input.run_dir,
          workspace: join(input.run_dir, "agent-workspace"),
        },
      ],
      shared_dir: null,
      findings_path: null,
      budget_share: null,
    };
  }
  const share = splitBudgets(input.budgets, specs.length);
  for (const field of SPLIT_BUDGET_FIELDS) {
    const original = input.budgets[field];
    const perSession = share[field];
    if (original === null || original === undefined) continue;
    if (perSession === null || perSession === undefined) continue;
    const total = asNumber(perSession) * specs.length;
    const declared = asNumber(original);
    const tolerance = field === "max_cost_usd" ? 1e-12 * Math.max(1, Math.abs(declared)) : 0;
    if (total > declared + tolerance) {
      throw new ValueError(
        `${field}=${declared} cannot be split across ${specs.length} executors without exceeding the declared budget`,
      );
    }
  }
  const sessions = specs.map((sessionId, index) => {
    const executorId = input.executor_ids[index] ?? sessionId;
    const root = join(
      input.run_dir,
      EXECUTOR_DIRNAME,
      `${String(index + 1).padStart(2, "0")}-${executorSlug(executorId)}`,
    );
    return {
      index,
      executor_id: executorId,
      session_id: sessionId,
      root,
      workspace: join(root, "agent-workspace"),
    };
  });
  const sharedDir = join(input.run_dir, SHARED_DIRNAME);
  return {
    sessions,
    shared_dir: sharedDir,
    findings_path: join(sharedDir, SHARED_FINDINGS_NAME),
    budget_share: share,
  };
}

function ensureDirectory(path: string): boolean {
  try {
    mkdirSync(path, {recursive: true, mode: 0o700});
    const info = lstatSync(path);
    return !info.isSymbolicLink() && info.isDirectory();
  } catch {
    return false;
  }
}

function secureReadRegular(path: string, maxBytes: number): Buffer | null {
  let descriptor: number | undefined;
  try {
    descriptor = openSync(
      path,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    const info = fstatSync(descriptor);
    if (!info.isFile() || info.nlink !== 1 || info.size < 0 || info.size > maxBytes) {
      return null;
    }
    const buffer = Buffer.alloc(maxBytes + 1);
    let total = 0;
    while (total < buffer.length) {
      const count = readSync(descriptor, buffer, total, buffer.length - total, total);
      if (count <= 0) break;
      total += count;
    }
    if (total > maxBytes) return null;
    return buffer.subarray(0, total);
  } catch {
    return null;
  } finally {
    if (descriptor !== undefined) {
      try {
        closeSync(descriptor);
      } catch {
        // The descriptor was already closed by the OS.
      }
    }
  }
}

export function prepareSharedFindings(
  sharedDir: string | null,
  findingsPath: string | null,
): string | null {
  if (findingsPath === null || sharedDir === null) return null;
  if (!ensureDirectory(sharedDir)) return null;
  try {
    const info = lstatSync(findingsPath);
    return info.isFile() && !info.isSymbolicLink() ? findingsPath : null;
  } catch {
    // Missing findings are initialized below; other errors fail closed.
  }
  try {
    writeFileSync(findingsPath, SHARED_FINDINGS_HEADER, {
      encoding: "utf8",
      flag: "wx",
      mode: 0o644,
    });
    const info = lstatSync(findingsPath);
    return info.isFile() && !info.isSymbolicLink() ? findingsPath : null;
  } catch {
    try {
      const info = lstatSync(findingsPath);
      return info.isFile() && !info.isSymbolicLink() ? findingsPath : null;
    } catch {
      return null;
    }
  }
}

export function prepareExecutorDirectories(roots: readonly string[]): void {
  for (const root of roots) {
    mkdirSync(root, {recursive: true, mode: 0o700});
    const workspace = join(root, "agent-workspace");
    mkdirSync(workspace, {mode: 0o700});
    mkdirSync(join(workspace, "notes"), {recursive: true, mode: 0o700});
  }
}

export interface FindingsSnapshotInput {
  run_dir: string;
  limit: number;
  sequence: number;
  digest: string | null;
}

export interface FindingsSnapshotResult {
  path: string;
  sequence: number;
  digest: string;
}

export function findingsSnapshot(input: FindingsSnapshotInput): FindingsSnapshotResult | null {
  const findings = join(input.run_dir, SHARED_DIRNAME, SHARED_FINDINGS_NAME);
  const raw = secureReadRegular(findings, MAX_FINDINGS_BYTES);
  if (raw === null) return null;
  const payload = Buffer.from(raw);
  const digest = createHash("sha256").update(payload).digest("hex");
  if (digest === input.digest) return null;
  const limit = Math.max(input.limit, 1);
  const sequence = input.sequence + 1;
  // Archive snapshots stay outside the Agent-writable executor-shared mount.
  const root = join(input.run_dir, ARCHIVE_DIRNAME);
  if (!ensureDirectory(root)) return null;
  const target = join(root, `${String(sequence).padStart(3, "0")}-${digest.slice(0, 8)}.md`);
  try {
    writeFileSync(target, payload, {flag: "wx", mode: 0o600});
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") return null;
    try {
      const existing = secureReadRegular(target, MAX_FINDINGS_BYTES);
      if (existing === null || Buffer.compare(existing, payload) !== 0) return null;
    } catch {
      return null;
    }
  }
  const entries = readdirSync(root)
    .filter((name) => {
      if (!name.endsWith(".md")) return false;
      try {
        const info = lstatSync(join(root, name));
        return info.isFile() && !info.isSymbolicLink();
      } catch {
        return false;
      }
    })
    .sort();
  for (const name of entries.slice(0, Math.max(0, entries.length - limit))) {
    try {
      unlinkSync(join(root, name));
    } catch {
      // Missing archive entries are already pruned.
    }
  }
  return {path: target, sequence, digest};
}

export interface FoldProgressResult {
  updates: Fields;
}

export function foldSessionProgress(
  runFields: Fields,
  sessions: readonly Fields[],
): FoldProgressResult {
  const updates: Fields = {};
  for (const field of [...SESSION_COUNTER_FIELDS, ...SESSION_STREAK_FIELDS]) {
    updates[field] = asNumber(runFields[field] ?? 0);
  }
  const budgetUsed: Record<string, number> = {};
  const runBudget = isRecord(runFields["budget_used"]) ? runFields["budget_used"] : {};
  for (const [key, value] of Object.entries(runBudget)) {
    budgetUsed[key] = asNumber(value);
  }
  const failedSkills: Record<string, number> = {};
  const runSkills = isRecord(runFields["failed_skill_counts"])
    ? runFields["failed_skill_counts"]
    : {};
  for (const [key, value] of Object.entries(runSkills)) {
    failedSkills[key] = asNumber(value);
  }
  for (const ledger of sessions) {
    for (const field of SESSION_COUNTER_FIELDS) {
      updates[field] = asNumber(updates[field]) + asNumber(ledger[field] ?? 0);
    }
    for (const field of SESSION_STREAK_FIELDS) {
      updates[field] = Math.max(asNumber(updates[field]), asNumber(ledger[field] ?? 0));
    }
    const budget = isRecord(ledger["budget_used"]) ? ledger["budget_used"] : {};
    for (const [key, value] of Object.entries(budget)) {
      budgetUsed[key] = (budgetUsed[key] ?? 0) + asNumber(value);
    }
    const skills = isRecord(ledger["failed_skill_counts"])
      ? ledger["failed_skill_counts"]
      : {};
    for (const [key, value] of Object.entries(skills)) {
      failedSkills[key] = (failedSkills[key] ?? 0) + asNumber(value);
    }
  }
  updates["budget_used"] = budgetUsed;
  updates["failed_skill_counts"] = failedSkills;
  return {updates};
}
