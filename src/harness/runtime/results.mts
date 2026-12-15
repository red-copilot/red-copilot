import {randomBytes} from "node:crypto";
import {
  closeSync,
  constants,
  fsyncSync,
  linkSync,
  lstatSync,
  openSync,
  readdirSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import {join} from "node:path";
import {
  RuntimeError,
  asNumber,
  fsyncDirectory,
  intOrNull,
  isRecord,
  pythonRound,
} from "./util.mts";
import type {Fields} from "./util.mts";

export const STEER_BUCKETS: Readonly<Record<string, string>> = {
  "solver.hint": "hint",
  "solver.finalize": "finalize",
  "solver.submission_due": "submission",
  "solver.verification": "verification",
  "benchmark.feedback": "verification",
};
export const STEER_BUCKET_NAMES = ["hint", "finalize", "submission", "verification"] as const;
export const SLOW_TOOL_CALLS = 5;

export function emptySteerCounts(): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const name of STEER_BUCKET_NAMES) counts[name] = 0;
  return counts;
}

function containsFile(root: string): boolean {
  let entries;
  try {
    entries = readdirSync(root, {withFileTypes: true});
  } catch {
    throw new Error("unreadable directory");
  }
  for (const entry of entries) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) {
      if (containsFile(path)) return true;
    } else if (entry.isFile()) {
      return true;
    } else if (entry.isSymbolicLink()) {
      try {
        if (statSync(path).isFile()) return true;
      } catch {
        // A dangling or unreadable link protects nothing we can verify.
      }
    }
  }
  return false;
}

export function findEmptyRunDirs(runsRoot: string): string[] {
  let rootStat;
  try {
    rootStat = statSync(runsRoot);
  } catch {
    return [];
  }
  if (!rootStat.isDirectory()) return [];
  const empty: string[] = [];
  const entries = readdirSync(runsRoot, {withFileTypes: true}).sort((left, right) =>
    left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
  );
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const path = join(runsRoot, entry.name);
    try {
      if (!containsFile(path)) empty.push(path);
    } catch {
      continue;
    }
  }
  return empty;
}

export function steerCounts(records: unknown): Record<string, number> {
  const counts = emptySteerCounts();
  if (!Array.isArray(records)) return counts;
  for (const record of records) {
    if (!isRecord(record)) continue;
    const kind = record["type"];
    if (typeof kind !== "string") continue;
    const bucket = STEER_BUCKETS[kind];
    if (bucket !== undefined) counts[bucket] = (counts[bucket] ?? 0) + 1;
  }
  return counts;
}

export function deriveRunMetrics(trace: unknown, feedback: unknown): Fields {
  let toolCalls = 0;
  let toolFailures = 0;
  let toolTimeMs = 0;
  let contextTokensFinal = 0;
  let refusalCount = 0;
  let consecutiveRefusals = 0;
  let lastRefusalReason: string | null = null;
  const slow: Fields[] = [];
  const rows = Array.isArray(trace) ? trace : [];
  for (const event of rows) {
    if (!isRecord(event)) continue;
    const data = event["data"];
    if (!isRecord(data)) continue;
    const eventType = event["type"];
    if (eventType === "tool.result") {
      toolCalls += 1;
      const duration = intOrNull(data["duration_ms"]) ?? 0;
      const exitCode = intOrNull(data["exit_code"]);
      const failed = Boolean(data["is_error"]) || (exitCode !== 0 && exitCode !== null);
      if (failed) toolFailures += 1;
      toolTimeMs += duration;
      slow.push({
        tool: data["tool"] ?? null,
        tool_call_id: data["tool_call_id"] ?? null,
        duration_ms: duration,
        is_error: Boolean(data["is_error"]),
      });
    } else if (eventType === "model.usage") {
      const prompt = (intOrNull(data["input_tokens"]) ?? 0) +
        (intOrNull(data["cache_read_tokens"]) ?? 0);
      contextTokensFinal = prompt;
    } else if (eventType === "model.response") {
      if (data["refusal"] === true) {
        refusalCount += 1;
        consecutiveRefusals += 1;
        const reason = data["refusal_reason"];
        lastRefusalReason = typeof reason === "string" && reason ? reason : "refusal";
      } else {
        consecutiveRefusals = 0;
      }
    }
  }
  slow.sort((left, right) => asNumber(right["duration_ms"]) - asNumber(left["duration_ms"]));
  return {
    steer_counts: steerCounts(feedback),
    tool_calls: toolCalls,
    tool_failures: toolFailures,
    tool_time_ms: toolTimeMs,
    slow_tool_calls: slow.slice(0, SLOW_TOOL_CALLS),
    context_tokens_final: contextTokensFinal,
    refusal_count: refusalCount,
    consecutive_refusals: consecutiveRefusals,
    last_refusal_reason: lastRefusalReason,
  };
}

export function submissionFraction(
  firstSubmissionMs: number | null,
  durationMs: number | null,
): number | null {
  if (firstSubmissionMs === null || durationMs === null || durationMs <= 0) return null;
  const fraction = firstSubmissionMs / durationMs;
  return pythonRound(Math.min(1.0, Math.max(0.0, fraction)), 3);
}

export function writeResultFile(runDir: string, payload: string): boolean {
  const path = join(runDir, "result.json");
  const temporary = join(runDir, `.result-${randomBytes(8).toString("hex")}`);
  const descriptor = openSync(
    temporary,
    constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | (constants.O_NOFOLLOW ?? 0),
    0o600,
  );
  try {
    const bytes = Buffer.from(payload, "utf8");
    let offset = 0;
    while (offset < bytes.length) {
      offset += writeSync(descriptor, bytes, offset, bytes.length - offset);
    }
    fsyncSync(descriptor);
    closeSync(descriptor);
    let created = false;
    try {
      linkSync(temporary, path);
      created = true;
    } catch (error) {
      const code = isRecord(error) ? error["code"] : undefined;
      if (code !== "EEXIST") throw error;
      let info;
      try {
        info = lstatSync(path);
      } catch {
        throw new RuntimeError("terminal result path is not a regular file");
      }
      if (!info.isFile()) {
        throw new RuntimeError("terminal result path is not a regular file");
      }
      if (!readFileSync(path).equals(bytes)) {
        throw new RuntimeError("terminal result already exists with different content");
      }
    }
    if (created) fsyncDirectory(runDir);
    return created;
  } finally {
    try {
      closeSync(descriptor);
    } catch {
      // Already closed on the normal path.
    }
    try {
      unlinkSync(temporary);
    } catch {
      // The temporary link is gone after publication or best-effort cleanup.
    }
  }
}

