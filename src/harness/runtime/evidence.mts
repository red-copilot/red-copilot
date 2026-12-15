import {createHash} from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  mkdirSync,
  openSync,
  readFileSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import {join} from "node:path";
import {
  OsError,
  RuntimeError,
  ValueError,
  canonicalJson,
  codePointLength,
  isRecord,
  wrapOsError,
} from "./util.mts";
import type {Fields} from "./util.mts";

export const MAX_EVIDENCE_BYTES = 1024 * 1024;

export interface ObjectiveEvidenceInput {
  run_dir: string;
  run_id: string;
  world_revision: number;
  producer: string;
  captured_at: string;
  success: boolean | null;
  score: number;
  milestones: Fields | null;
  status: string | null;
  failure_type: string | null;
}

export interface ObjectiveEvidenceResult {
  status: string;
  digest: string;
  evidence: Fields;
  verdict: Fields;
}

function openDirectory(path: string): number {
  const directoryFlag = (constants as Record<string, number>)["O_DIRECTORY"] ?? 0;
  try {
    const descriptor = openSync(
      path,
      constants.O_RDONLY | directoryFlag | (constants.O_NOFOLLOW ?? 0),
    );
    if (!fstatSync(descriptor).isDirectory()) {
      closeSync(descriptor);
      throw new OsError(`${path} is not a directory`);
    }
    return descriptor;
  } catch (error) {
    throw wrapOsError(error);
  }
}

function openEvidenceDirectory(runDir: string): number {
  let directoryFd = openDirectory(runDir);
  let current = runDir;
  try {
    for (const component of ["evidence", "sha256"]) {
      current = join(current, component);
      try {
        mkdirSync(current, {mode: 0o700});
      } catch (error) {
        const code = isRecord(error) ? error["code"] : undefined;
        if (code !== "EEXIST") throw wrapOsError(error);
      }
      const nextFd = openDirectory(current);
      closeSync(directoryFd);
      directoryFd = nextFd;
    }
    return directoryFd;
  } catch (error) {
    try {
      closeSync(directoryFd);
    } catch {
      // Nothing else to release.
    }
    throw error;
  }
}

function unsafeFailureType(value: unknown): boolean {
  if (typeof value !== "string" || value.length === 0) return true;
  if (codePointLength(value) > 128) return true;
  const cleaned = value.replace(/_/g, "");
  if (cleaned.length === 0) return true;
  return !/^[\p{L}\p{N}]+$/u.test(cleaned);
}

export function persistObjectiveEvidence(input: ObjectiveEvidenceInput): ObjectiveEvidenceResult {
  const producer = input.producer;
  if (producer !== "task_verifier" && producer !== "benchmark_evaluator") {
    throw new ValueError("objective verdict requires a task or benchmark evaluator authority");
  }
  if (typeof input.score !== "number" || !Number.isFinite(input.score)) {
    throw new ValueError("objective score must be finite");
  }
  let status = input.status;
  if (status === null) {
    if (input.success === null) {
      throw new ValueError("objective outcome requires success or status");
    }
    status = input.success ? "verified" : "contradicted";
  } else if (
    input.success !== null &&
    input.success !== (status === "verified")
  ) {
    throw new ValueError("objective success and status disagree");
  }
  if (status === "unavailable" && unsafeFailureType(input.failure_type)) {
    throw new ValueError("unavailable objective outcome requires a safe failure type");
  }
  if (status !== "unavailable" && input.failure_type !== null) {
    throw new ValueError("failure type is only valid for unavailable outcomes");
  }
  const actionId = `objective-evaluation:${input.run_id}`;
  const milestones: Fields = {};
  if (isRecord(input.milestones)) {
    for (const key of Object.keys(input.milestones).sort()) {
      milestones[key] = input.milestones[key];
    }
  }
  const payload: Fields = {
    schema_version: "harness/objective-evidence/v1",
    run_id: input.run_id,
    action_id: actionId,
    producer,
    captured_at: input.captured_at,
    world_revision: input.world_revision,
    status,
    score: input.score,
    milestones,
  };
  if (input.failure_type !== null) payload["failure_type"] = input.failure_type;
  const artifactBytes = Buffer.from(`${canonicalJson(payload)}\n`, "utf8");
  if (artifactBytes.length > MAX_EVIDENCE_BYTES) {
    throw new ValueError("objective evidence exceeds the 1 MiB artifact limit");
  }
  const digest = createHash("sha256").update(artifactBytes).digest("hex");
  const directoryFd = openEvidenceDirectory(input.run_dir);
  const filename = `${digest}.json`;
  const artifactPath = join(input.run_dir, "evidence", "sha256", filename);
  try {
    let descriptor: number | null = null;
    try {
      descriptor = openSync(
        artifactPath,
        constants.O_WRONLY |
          constants.O_CREAT |
          constants.O_EXCL |
          (constants.O_NOFOLLOW ?? 0),
        0o600,
      );
    } catch (error) {
      const code = isRecord(error) ? error["code"] : undefined;
      if (code !== "EEXIST") throw wrapOsError(error);
    }
    if (descriptor !== null) {
      try {
        let offset = 0;
        while (offset < artifactBytes.length) {
          offset += writeSync(
            descriptor,
            artifactBytes,
            offset,
            artifactBytes.length - offset,
          );
        }
        fsyncSync(descriptor);
      } catch (error) {
        closeSync(descriptor);
        descriptor = null;
        try {
          unlinkSync(artifactPath);
        } catch {
          // Best-effort rollback; the original write error is what matters.
        }
        throw wrapOsError(error);
      } finally {
        if (descriptor !== null) closeSync(descriptor);
      }
    } else {
      let existingFd: number;
      try {
        existingFd = openSync(
          artifactPath,
          constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0),
        );
      } catch (readError) {
        throw wrapOsError(readError);
      }
      try {
        const info = fstatSync(existingFd);
        if (!info.isFile() || info.size > MAX_EVIDENCE_BYTES) {
          throw new RuntimeError("unsafe content-addressed objective evidence artifact");
        }
        const existing = readFileSync(existingFd);
        if (!existing.equals(artifactBytes)) {
          throw new RuntimeError("content-addressed objective evidence collision");
        }
      } finally {
        closeSync(existingFd);
      }
    }
    fsyncSync(directoryFd);
  } finally {
    closeSync(directoryFd);
  }
  const evidence: Fields = {
    evidence_id: `sha256:${digest}`,
    run_id: input.run_id,
    action_id: actionId,
    producer,
    captured_at: input.captured_at,
    world_revision: input.world_revision,
    artifact_ref: `evidence/sha256/${digest}.json`,
    artifact_hash: digest,
  };
  const verdict: Fields = {
    run_id: input.run_id,
    producer,
    captured_at: input.captured_at,
    world_revision: input.world_revision,
    status,
    evidence: [evidence],
  };
  return {status, digest, evidence, verdict};
}
