import {createHash} from "node:crypto";
import {mkdirSync, mkdtempSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {dirname, join} from "node:path";

import type {PrefetchedEntry} from "../../src/harness/audit/legacy.mts";

export interface TempContext {
  after(fn: () => void): void;
}

export function tempDir(t: TempContext): string {
  const directory = mkdtempSync(join(tmpdir(), "harness-legacy-audit-"));
  t.after(() => rmSync(directory, {recursive: true, force: true}));
  return directory;
}

export function event(
  kind: string,
  data: unknown,
  eventId: string,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  return {event_id: eventId, type: kind, data, ...extra};
}

export interface RunFiles {
  result?: unknown;
  events?: unknown[];
  progress?: unknown;
  snapshot?: unknown;
  raw?: Record<string, Buffer | string>;
  extraFiles?: Record<string, Buffer | string>;
}

export function writeRun(directory: string, options: RunFiles = {}): void {
  mkdirSync(directory, {recursive: true});
  const result = options.result ?? {
    run_id: "run_audit",
    status: "finished",
    success: true,
    score: 1.0,
  };
  const events = options.events ?? [
    event("run.finished", {status: "finished", success: true, score: 1.0}, "end"),
  ];
  const files = new Map<string, Buffer | string>();
  files.set("result.json", options.raw?.["result.json"] ?? JSON.stringify(result));
  files.set(
    "trace.jsonl",
    options.raw?.["trace.jsonl"] ??
      events.map((item) => JSON.stringify(item)).join("\n") + (events.length ? "\n" : ""),
  );
  if (options.progress !== undefined) {
    files.set(
      "progress.json",
      options.raw?.["progress.json"] ?? JSON.stringify(options.progress),
    );
  }
  if (options.snapshot !== undefined) {
    files.set(
      "world.snapshot.json",
      options.raw?.["world.snapshot.json"] ?? JSON.stringify(options.snapshot),
    );
  }
  for (const [name, content] of Object.entries(options.raw ?? {})) {
    if (!files.has(name)) files.set(name, content);
  }
  for (const [name, content] of Object.entries(options.extraFiles ?? {})) {
    files.set(name, content);
  }
  for (const [name, content] of files) {
    writeFileSync(join(directory, name), content);
  }
}

export interface V2Overrides {
  captured_at_trace?: string;
  captured_at_artifact?: string;
  world_revision?: unknown;
  status?: string;
  run_id?: string;
  actor?: string;
  producer?: string;
  artifact_content?: string;
  artifact_world_revision?: unknown;
  artifact_run_id?: string;
  artifact_producer?: string;
  artifact_captured_at?: string;
  artifact_status?: string;
  artifact_action_id?: string;
  artifact_schema?: string;
  projection?: unknown;
  result_run_id?: string;
  result_success?: boolean;
  trace_verdict?: boolean;
  terminal_event?: boolean;
  artifact_ref?: string;
  artifact_write?: boolean;
  evidence_id?: string;
  artifact_hash?: string;
  include_evidence?: boolean;
  evidence_run_id?: string;
  evidence_producer?: string;
  evidence_world_revision?: unknown;
  evidence_captured_at?: string;
  result_progress?: unknown;
  result_extra?: Record<string, unknown>;
  terminal_data?: unknown;
}

export interface V2RunInfo {
  artifactPath: string;
  digest: string;
  verdictData: Record<string, unknown>;
  directory: string;
}

export function writeVerifiedV2Run(
  directory: string,
  overrides: V2Overrides = {},
): V2RunInfo {
  mkdirSync(directory, {recursive: true});
  const runId = overrides.run_id ?? "run_verified";
  const capturedTrace = overrides.captured_at_trace ?? "2026-01-01T00:00:00.123456Z";
  const capturedArtifact =
    overrides.captured_at_artifact ?? "2026-01-01T00:00:00.123456+00:00";
  const worldRevision = overrides.world_revision ?? 3;
  const status = overrides.status ?? "verified";
  const producer = overrides.producer ?? "task_verifier";
  const actionId = overrides.artifact_action_id ?? `objective-evaluation:${runId}`;
  const artifactObject: Record<string, unknown> = {
    schema_version: overrides.artifact_schema ?? "harness/objective-evidence/v1",
    run_id: overrides.artifact_run_id ?? runId,
    action_id: actionId,
    producer: overrides.artifact_producer ?? producer,
    captured_at: overrides.artifact_captured_at ?? capturedArtifact,
    world_revision: overrides.artifact_world_revision ?? worldRevision,
    status: overrides.artifact_status ?? status,
    score: 100,
    milestones: {proof: true},
  };
  const artifactContent = overrides.artifact_content ?? JSON.stringify(artifactObject) + "\n";
  const artifactBytes = Buffer.from(artifactContent, "utf8");
  const digest = createHash("sha256").update(artifactBytes).digest("hex");
  const artifactRef = overrides.artifact_ref ?? `evidence/sha256/${digest}.json`;
  const artifactPath = join(directory, artifactRef);
  const safeRef =
    artifactRef.length > 0 &&
    !artifactRef.startsWith("/") &&
    !artifactRef.includes("\\") &&
    !artifactRef.split("/").includes("..");
  if (safeRef && overrides.artifact_write !== false) {
    mkdirSync(dirname(artifactPath), {recursive: true});
    writeFileSync(artifactPath, artifactBytes);
  }
  const evidenceRef: Record<string, unknown> = {
    schema_version: "harness/evidence-ref/v1",
    evidence_id: overrides.evidence_id ?? `sha256:${digest}`,
    run_id: overrides.evidence_run_id ?? runId,
    action_id: actionId,
    producer: overrides.evidence_producer ?? producer,
    captured_at: overrides.evidence_captured_at ?? capturedTrace,
    world_revision: overrides.evidence_world_revision ?? worldRevision,
    artifact_ref: artifactRef,
    artifact_hash: overrides.artifact_hash ?? digest,
  };
  const verdictData: Record<string, unknown> = {
    schema_version: "harness/objective-verdict/v1",
    run_id: runId,
    producer,
    captured_at: capturedTrace,
    world_revision: worldRevision,
    status,
    evidence: overrides.include_evidence === false ? [] : [evidenceRef],
  };
  const events: unknown[] = [];
  if (overrides.trace_verdict !== false) {
    events.push(
      event("objective.verdict", verdictData, "verdict", {
        actor: overrides.actor ?? "harness",
      }),
    );
  }
  if (overrides.terminal_event !== false) {
    events.push(
      event(
        "run.finished",
        overrides.terminal_data ?? {
          status: "objective_completed",
          success: overrides.result_success ?? true,
          score: 100.0,
        },
        "end",
      ),
    );
  }
  const progress = {
    schema_version: "harness/progress/v4",
    objective_verdict: overrides.projection ?? verdictData,
    objective_completed: overrides.result_success ?? true,
  };
  const result = {
    schema_version: "harness/result/v2",
    run_id: overrides.result_run_id ?? runId,
    status: "objective_completed",
    success: overrides.result_success ?? true,
    score: 100.0,
    progress: overrides.result_progress ?? progress,
    ...(overrides.result_extra ?? {}),
  };
  writeRun(directory, {
    result,
    events,
    progress,
  });
  return {artifactPath, digest, verdictData, directory};
}

export function prefetchedData(
  name: string,
  raw: Buffer | string,
  summary: Record<string, unknown> = {},
): PrefetchedEntry {
  const bytes = typeof raw === "string" ? Buffer.from(raw, "utf8") : raw;
  return {
    name,
    kind: "data",
    raw: bytes.toString("base64"),
    summary: {
      size_bytes: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      changed_during_read: false,
      ...summary,
    },
  };
}
