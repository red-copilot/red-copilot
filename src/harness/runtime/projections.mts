import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  writeFileSync,
} from "node:fs";
import {basename, join} from "node:path";
import {
  asNumber,
  codePointLength,
  codePointSlice,
  isRecord,
  pythonRepr,
  wrapOsError,
} from "./util.mts";
import type {Fields} from "./util.mts";

export const MAX_SUMMARY_ITEMS = 40;
export const MAX_SUMMARY_TEXT = 200;
export const MAX_AGENT_REPORT_CHARS = 4000;
export const MAX_AGENT_REPORT_READ_BYTES = 256 * 1024;

const BOOKKEEPING_TYPES = new Set(["tool.execution"]);

function pythonTruthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false) return false;
  if (value === 0 || value === "") return false;
  if (Array.isArray(value)) return value.length > 0;
  if (isRecord(value)) return Object.keys(value).length > 0;
  return true;
}

function bounded(value: unknown, limit = MAX_SUMMARY_TEXT): string {
  const raw = pythonTruthy(value)
    ? typeof value === "string"
      ? value
      : pythonRepr(value)
    : "";
  const text = raw.trim().split(/\s+/).filter(Boolean).join(" ");
  if (codePointLength(text) <= limit) return text;
  return codePointSlice(text, limit) + "…";
}

export function networkResult(profile: string): Fields {
  const strictProfile = profile === "offline" || profile === "target-only" ||
    profile === "fully-offline";
  const enforcement: Record<string, string> = {
    "fully-offline": "docker-none",
    "offline": "docker-none",
    "target-only": "docker-internal-network",
  };
  const mapped = enforcement[profile];
  return {
    profile,
    enforcement: mapped ?? (profile === "benchmark-only" || strictProfile
      ? "advisory"
      : "unrestricted"),
  };
}

export interface WorldResultInput {
  revision: number;
  events: Fields[];
  agent_ids: string[];
  loops: Fields[];
}

export function worldResult(input: WorldResultInput): Fields {
  const actors = new Set(input.agent_ids.map((id) => `agent:${id}`));
  const loops = input.loops;
  return {
    revision: input.revision,
    agent_authored_records: input.events.filter((event) => actors.has(String(event["actor"]))).length,
    aci: {
      accepted_events: loops.reduce(
        (total, loop) => total + asNumber(loop["aci_accepted"] ?? 0),
        0,
      ),
      rejected_events: loops.reduce(
        (total, loop) => total + asNumber(loop["aci_rejected"] ?? 0),
        0,
      ),
      world_mutations: loops.reduce(
        (total, loop) => total + asNumber(loop["aci_world_mutations"] ?? 0),
        0,
      ),
    },
    legacy_inbox: {
      accepted: loops.reduce(
        (total, loop) => total + asNumber(loop["inbox_accepted"] ?? 0),
        0,
      ),
      rejected: loops.reduce(
        (total, loop) => total + asNumber(loop["inbox_rejected"] ?? 0),
        0,
      ),
    },
  };
}

function readReportPrefix(path: string): string {
  let info;
  try {
    info = openSync(
      path,
      constants.O_RDONLY |
        (constants.O_NOFOLLOW ?? 0) |
        (constants.O_NONBLOCK ?? 0),
    );
  } catch {
    return "";
  }
  try {
    if (!fstatSync(info).isFile()) return "";
    const buffer = Buffer.alloc(MAX_AGENT_REPORT_READ_BYTES);
    let total = 0;
    while (total < buffer.length) {
      const read = readSync(info, buffer, total, buffer.length - total, null);
      if (read <= 0) break;
      total += read;
    }
    return buffer.subarray(0, total).toString("utf8");
  } catch {
    return "";
  } finally {
    closeSync(info);
  }
}

export interface RunSummaryInput {
  world: {
    observations: Fields;
    capabilities: Fields;
    artifacts: Fields;
    actions: Fields;
  };
  progress: {
    model_calls: number;
    tool_calls: number;
    failed_skill_counts: Fields;
    accepted_submissions: number;
    rejected_submissions: number;
    blocked_subgoals: unknown[];
    no_progress_count: number;
    wall_time_expired: boolean;
  };
  run_dir: string;
  outcome: Fields;
  agent_report_path: string | null;
}

export function runSummary(input: RunSummaryInput): Fields {
  const facts: Fields[] = [];
  const collections: Array<[string, Fields]> = [
    ["observation", input.world.observations],
    ["capability", input.world.capabilities],
    ["artifact", input.world.artifacts],
  ];
  for (const [kind, store] of collections) {
    for (const record of Object.values(store)) {
      if (facts.length >= MAX_SUMMARY_ITEMS) break;
      if (!isRecord(record)) continue;
      const type = record["type"];
      if (typeof type === "string" && BOOKKEEPING_TYPES.has(type)) continue;
      const provenance = isRecord(record["provenance"]) ? record["provenance"] : {};
      const detailValue = pythonTruthy(record["statement"])
        ? record["statement"]
        : pythonTruthy(record["content"])
          ? record["content"]
          : pythonTruthy(record["uri"])
            ? record["uri"]
            : pythonTruthy(record["scope"])
              ? record["scope"]
              : "";
      facts.push({
        kind,
        id: record["id"] ?? null,
        type: record["type"] ?? null,
        trust: provenance["epistemic_status"] ?? "unclassified",
        detail: bounded(detailValue),
      });
    }
  }
  const intents: Fields[] = [];
  for (const record of Object.values(input.world.actions)) {
    if (intents.length >= MAX_SUMMARY_ITEMS) break;
    if (!isRecord(record)) continue;
    intents.push({
      id: record["id"] ?? null,
      type: record["type"] ?? null,
      status: record["status"] ?? null,
      target: record["target"] ?? null,
      skill_id: record["skill_id"] ?? null,
    });
  }
  const reportPath = input.agent_report_path ?? join(input.run_dir, "agent.summary.md");
  let reportText = "";
  try {
    const link = lstatSync(reportPath);
    if (!link.isSymbolicLink() && link.isFile()) {
      reportText = readReportPrefix(reportPath);
    }
  } catch {
    reportText = "";
  }
  reportText = codePointSlice(reportText, MAX_AGENT_REPORT_CHARS);
  const progress = input.progress;
  const summary: Fields = {
    schema_version: "harness/summary/v1",
    outcome: input.outcome,
    facts,
    intents,
    exploration: {
      model_calls: progress.model_calls,
      tool_calls: progress.tool_calls,
      failed_skills: isRecord(progress.failed_skill_counts)
        ? {...progress.failed_skill_counts}
        : {},
      submissions_accepted: progress.accepted_submissions,
      submissions_rejected: progress.rejected_submissions,
      blocked_subgoals: Array.isArray(progress.blocked_subgoals)
        ? progress.blocked_subgoals.slice(0, MAX_SUMMARY_ITEMS)
        : [],
      no_progress_count: progress.no_progress_count,
      wall_time_expired: progress.wall_time_expired,
    },
    agent_report: {
      path: basename(reportPath),
      present: reportText.length > 0,
      text: reportText,
    },
  };
  try {
    writeFileSync(
      join(input.run_dir, "summary.json"),
      `${JSON.stringify(summary, null, 2)}\n`,
      "utf8",
    );
  } catch (error) {
    throw wrapOsError(error);
  }
  return summary;
}
