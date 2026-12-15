import {invalidResultMessage, missingResultMessage} from "./errors.mts";
import {isRecord, verifierError} from "./util.mts";
import type {Fields} from "./util.mts";

export function splitResultLines(stdout: string): string[] {
  return stdout
    .split(/\r\n|[\n\r\v\f\x1c-\x1e\x85\u2028\u2029]/)
    .filter((line) => line.trim() !== "");
}

function invalid(detail: string): Error {
  return verifierError(invalidResultMessage(detail));
}

function coerceBool(value: unknown): boolean | undefined {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") {
    if (value === 1) return true;
    if (value === 0) return false;
    return undefined;
  }
  if (typeof value === "string") {
    const normalized = value.trim().toLowerCase();
    if (["1", "on", "t", "true", "y", "yes"].includes(normalized)) return true;
    if (["0", "off", "f", "false", "n", "no"].includes(normalized)) return false;
  }
  return undefined;
}

function coerceScore(value: unknown): number | undefined {
  let score: number;
  if (typeof value === "number") score = value;
  else if (typeof value === "string" && value.trim() !== "") score = Number(value);
  else return undefined;
  if (!Number.isFinite(score) || score < 0 || score > 100) return undefined;
  return score;
}

function coerceMessage(value: unknown): string | null | undefined {
  if (value === undefined || value === null) return null;
  if (typeof value === "string") return value;
  return undefined;
}

function coerceMilestones(value: unknown): Record<string, boolean> | undefined {
  if (value === undefined) return {};
  if (!isRecord(value)) return undefined;
  const milestones: Record<string, boolean> = {};
  for (const [key, item] of Object.entries(value)) {
    const coerced = coerceBool(item);
    if (coerced === undefined) return undefined;
    milestones[key] = coerced;
  }
  return milestones;
}

function validatePayload(payload: unknown): Fields {
  if (!isRecord(payload)) {
    throw invalid("Input should be a valid dictionary or instance of VerificationResult");
  }
  const success = coerceBool(payload["success"]);
  if (success === undefined) {
    if (!("success" in payload)) throw invalid("success\n  Field required");
    throw invalid("success\n  Input should be a valid boolean");
  }
  const score = coerceScore(payload["score"]);
  if (score === undefined) {
    if (!("score" in payload)) throw invalid("score\n  Field required");
    throw invalid("score\n  Input should be less than or equal to 100");
  }
  const message = coerceMessage(payload["message"]);
  if (message === undefined) {
    throw invalid("message\n  Input should be a valid string");
  }
  const milestones = coerceMilestones(payload["milestones"]);
  if (milestones === undefined) {
    throw invalid("milestones\n  Input should be a valid dictionary");
  }
  return {success, score, message, milestones};
}

export function parseVerifierResult(stdout: string): Fields {
  const lines = splitResultLines(stdout);
  if (lines.length === 0) throw verifierError(missingResultMessage());
  const last = lines[lines.length - 1] ?? "";
  let payload: unknown;
  try {
    payload = JSON.parse(last);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw invalid(detail);
  }
  return validatePayload(payload);
}
