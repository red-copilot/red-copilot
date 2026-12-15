import {randomUUID} from "node:crypto";

export type Fields = Record<string, unknown>;

export const PHASE_TRANSITIONS: Record<string, readonly string[]> = {
  created: ["started", "crashed", "closed"],
  started: ["prompting", "settled", "crashed", "closed"],
  prompting: ["settled", "crashed", "closed"],
  settled: ["prompting", "crashed", "closed"],
  crashed: ["closed"],
  closed: [],
};

function fail(message: string): never {
  const error = new Error(message);
  error.name = "ValueError";
  throw error;
}

export function validateTransition(from: string, to: string): null {
  if (!Object.prototype.hasOwnProperty.call(PHASE_TRANSITIONS, from)) {
    fail(`invalid session phase transition: ${from} -> ${to}`);
  }
  const allowed = PHASE_TRANSITIONS[from] ?? [];
  if (!allowed.includes(to)) {
    fail(`invalid session phase transition: ${from} -> ${to}`);
  }
  return null;
}

function isRecord(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function feedbackRecord(observationType: unknown, data: unknown): string {
  const payload = {
    id: `feedback_${randomUUID().replaceAll("-", "")}`,
    type: String(observationType ?? ""),
    data: isRecord(data) ? data : {},
  };
  return JSON.stringify(payload) + "\n";
}

export function controlRecord(reason: unknown): string {
  const payload = {
    type: "session.close_requested",
    data: {reason: String(reason ?? "")},
  };
  return JSON.stringify(payload) + "\n";
}
