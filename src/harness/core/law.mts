import {ValueError} from "./events.mts";

export const SolverAction = {
  CONTINUE: "continue",
  STOP: "stop",
} as const;
export type SolverAction = typeof SolverAction[keyof typeof SolverAction];

export interface Bounds {
  remaining_budget_fraction?: number;
  deadline_exceeded?: boolean;
  cancelled?: boolean;
  objective_closed?: boolean;
  unsafe_unknown?: boolean;
  consecutive_refusals?: number;
  max_consecutive_refusals?: number;
}

export interface Decision {
  action: SolverAction;
  reason: string;
}

export const CONTINUE: Decision = {action: SolverAction.CONTINUE, reason: "within_bounds"};

function nonNegativeInt(value: unknown, field: string): number {
  if (typeof value === "boolean" || typeof value !== "number" ||
      !Number.isInteger(value) || value < 0) {
    throw new ValueError(`${field} must be a non-negative integer`);
  }
  return value;
}

export function stopDecision(input: Bounds = {}): Decision {
  const remaining = input.remaining_budget_fraction ?? 1.0;
  const deadline = input.deadline_exceeded ?? false;
  const cancelled = input.cancelled ?? false;
  const objectiveClosed = input.objective_closed ?? false;
  const unsafeUnknown = input.unsafe_unknown ?? false;
  const consecutive = input.consecutive_refusals ?? 0;
  const maximum = input.max_consecutive_refusals ?? 0;
  if (typeof remaining !== "number" || !Number.isFinite(remaining)) {
    throw new ValueError("remaining budget fraction must be finite");
  }
  nonNegativeInt(consecutive, "consecutive_refusals");
  nonNegativeInt(maximum, "max_consecutive_refusals");
  if (cancelled) return {action: SolverAction.STOP, reason: "cancelled"};
  if (objectiveClosed) return {action: SolverAction.STOP, reason: "objective_closed"};
  if (unsafeUnknown) return {action: SolverAction.STOP, reason: "unsafe_unknown"};
  if (deadline) return {action: SolverAction.STOP, reason: "deadline_exceeded"};
  if (remaining <= 0) return {action: SolverAction.STOP, reason: "budget_exhausted"};
  if (maximum > 0 && consecutive >= maximum) {
    return {action: SolverAction.STOP, reason: "provider_refusal"};
  }
  return CONTINUE;
}
