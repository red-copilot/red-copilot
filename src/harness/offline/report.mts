import {closeSync, constants, fstatSync, lstatSync, openSync, readSync} from "node:fs";
import {join, resolve} from "node:path";
import {record, ReportError, summarize, TEXT_MEASUREMENT, validateResult} from "./metrics.mts";
import type {Fields, SavedResult} from "./metrics.mts";

const maxResultBytes = 16 * 1024 * 1024;

export function readResult(directory: string) {
  const root = resolve(directory);
  if (!lstatSync(root).isDirectory()) throw new ReportError("Expected a run directory");
  const path = join(root, "result.json");
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const before = fstatSync(fd, {bigint:true});
    if (!before.isFile() || before.size > maxResultBytes) {
      throw new ReportError("Expected a regular result.json of at most 16 MiB");
    }
    const bytes = Buffer.alloc(Number(before.size));
    let used = 0;
    while (used < bytes.length) {
      const count = readSync(fd, bytes, used, bytes.length - used, null);
      if (!count) throw new ReportError("Result changed during read");
      used += count;
    }
    const after = lstatSync(path, {bigint:true});
    if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size ||
        before.mtimeNs !== after.mtimeNs || before.ctimeNs !== after.ctimeNs) {
      throw new ReportError("Result changed during read");
    }
    const raw = new TextDecoder("utf-8", {fatal:true}).decode(bytes);
    const result: unknown = JSON.parse(raw);
    validateResult(result);
    return {result, raw};
  } finally {
    closeSync(fd);
  }
}

// Preserve the Python CLI's full report layout. Escape control characters in
// the human-readable header and keep the original JSON numeric literals.
function label(value: unknown, fallback = "-") {
  if (typeof value === "number" && Number.isFinite(value)) return String(value);
  if (typeof value !== "string" || !value) return fallback;
  return value.slice(0, 256).replace(/\p{C}/gu, "?");
}

export function fullReport({result, raw}: ReturnType<typeof readResult>) {
  const lines: string[] = [];
  const attribution = result.executor_summary;
  if (Array.isArray(attribution) && attribution.length) {
    lines.push("executor attribution (prompt / provider / model):");
    for (const entry of attribution.slice(0, 64)) {
      if (!record(entry)) continue;
      const names = [entry.prompt, entry.provider, entry.model].map(v => label(v)).join(" / ");
      lines.push(`- ${names}: sessions=${label(entry.sessions, "0")} ` +
        `submissions=${label(entry.submissions, "0")} completed=${label(entry.completed_sessions, "0")} ` +
        `tokens=${label(entry.total_tokens, "0")}`);
    }
  }
  if (result.schema_version === TEXT_MEASUREMENT) {
    const stats = summarize(result);
    lines.push(`Local digest matches: ${stats.verified} / ${stats.total}`);
  } else if (record(result.metrics)) {
    lines.push(...formatMetrics(result, result.metrics));
  }
  return [...lines, raw].join("\n");
}

function formatMetrics(result: SavedResult, m: Fields) {
  const stats = summarize(result);
  const attempted = stats.submissions_attempted;
  let submitted = attempted === 0 ? "never" : "time unknown";
  if (typeof m.first_submission_ms === "number") {
    submitted = `first at ${m.first_submission_ms} ms`;
    if (typeof m.submitted_at_fraction === "number") {
      submitted += ` (${m.submitted_at_fraction.toFixed(2)} of the run)`;
    }
  }
  const steers = record(m.steer_counts) ? Object.entries(m.steer_counts)
    .slice(0, 32).sort(([a], [b]) => a.localeCompare(b, "en"))
    .map(([k, v]) => `${label(k)}=${label(v)}`).join(", ") : "";
  const lines = [
    "run metrics:",
    `- candidates attempted: ${attempted ?? "unknown"}`,
    `- submitted: ${submitted}`,
    `- steers delivered: ${steers || "none recorded"}`,
    `- tool time: ${label(m.tool_time_ms, "unknown")} ms over ${stats.tool_calls ?? "unknown"} calls (${stats.tool_failures ?? "unknown"} failed)`,
    `- final prompt size: ${stats.context_tokens_final ?? "unknown"} tokens`,
  ];
  if (m.refusal_count) {
    lines.push(`- provider refusals: ${label(m.refusal_count)} (last: ${label(m.last_refusal_reason, "unknown")})`);
  }
  if (Array.isArray(m.slow_tool_calls) && m.slow_tool_calls.length) {
    lines.push("- slowest calls:");
    for (const entry of m.slow_tool_calls.slice(0, 5)) {
      if (record(entry)) lines.push(`  - ${label(entry.tool, "?")} ${label(entry.duration_ms, "0")} ms`);
    }
  }
  return lines;
}
