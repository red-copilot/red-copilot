import {ValueError} from "./util.mts";

export type RunStatus =
  | "objective_completed"
  | "timeout"
  | "budget_exceeded"
  | "finished"
  | "error"
  | "cancelled";

export type RunPhase =
  | "created"
  | "running"
  | "paused"
  | "recovering"
  | "verifying"
  | "succeeded"
  | "failed"
  | "exhausted"
  | "cancelled";

export const TERMINAL_PHASES: ReadonlySet<RunPhase> = new Set([
  "succeeded",
  "failed",
  "exhausted",
  "cancelled",
]);

export const TRANSITIONS: Record<RunPhase, ReadonlySet<RunPhase>> = {
  created: new Set(["running", "cancelled", "failed"]),
  running: new Set([
    "paused",
    "recovering",
    "verifying",
    "succeeded",
    "failed",
    "exhausted",
    "cancelled",
  ]),
  paused: new Set(["running", "cancelled", "failed"]),
  recovering: new Set(["running", "failed", "cancelled"]),
  verifying: new Set(["succeeded", "failed", "exhausted", "cancelled"]),
  succeeded: new Set(),
  failed: new Set(),
  exhausted: new Set(),
  cancelled: new Set(),
};

export function isTerminalPhase(phase: string): boolean {
  return TERMINAL_PHASES.has(phase as RunPhase);
}

export function transition(phase: string, target: string): RunPhase {
  const current = phase as RunPhase;
  const next = target as RunPhase;
  const allowed = TRANSITIONS[current];
  if (allowed === undefined) {
    throw new ValueError(`invalid run transition: ${phase} -> ${target}`);
  }
  if (!allowed.has(next)) {
    if (TERMINAL_PHASES.has(current)) {
      throw new ValueError(`terminal run phase ${phase} cannot transition to ${target}`);
    }
    throw new ValueError(`invalid run transition: ${phase} -> ${target}`);
  }
  return next;
}

export function settle(
  phase: string,
  succeeded: boolean,
  exhausted: boolean,
  cancelled: boolean,
): RunPhase {
  const terminal = [succeeded, exhausted, cancelled].filter(Boolean).length;
  if (terminal > 1) {
    throw new ValueError("run outcome cannot be both successful, exhausted, and cancelled");
  }
  const target: RunPhase = succeeded
    ? "succeeded"
    : cancelled
      ? "cancelled"
      : exhausted
        ? "exhausted"
        : "failed";
  return transition(phase, target);
}

export function settleForStatus(
  phase: string,
  status: RunStatus,
  success: boolean,
): RunPhase {
  return transition(phase, resolveRunPhase(status, success));
}

export function resolveRunStatus(
  timed_out: boolean,
  budget_exceeded: boolean,
  objective_completed: boolean,
): RunStatus {
  if (objective_completed) return "objective_completed";
  if (timed_out) return "timeout";
  if (budget_exceeded) return "budget_exceeded";
  return "finished";
}

export function resolveRunPhase(status: RunStatus, success: boolean): RunPhase {
  if (status === "objective_completed") return "succeeded";
  if (status === "cancelled") return "cancelled";
  if (status === "error") return "failed";
  if (status === "timeout" || status === "budget_exceeded") return "exhausted";
  return success ? "succeeded" : "failed";
}
