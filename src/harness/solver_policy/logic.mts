export type SolverAction = "continue" | "stop";

export interface SolverDecision {
  action: SolverAction;
  reason: string;
}

export interface SolverPolicyInput {
  remaining_budget_fraction?: unknown;
  consecutive_refusals?: unknown;
  max_consecutive_refusals?: unknown;
}

export class ValueError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ValueError";
  }
}

// The core law names "continue" as ``within_bounds``; the solver loop has always
// emitted ``no_control_action_required`` in its trace and tests.
const REASON_ALIASES: Record<string, string> = {
  within_bounds: "no_control_action_required",
};

function nonNegativeInt(value: unknown, field: string): number {
  if (typeof value === "boolean" || typeof value !== "number" ||
      !Number.isInteger(value) || value < 0) {
    throw new ValueError(`${field} must be a non-negative integer`);
  }
  return value;
}

export function decideSolverAction(input: SolverPolicyInput = {}): SolverDecision {
  const remaining = (input.remaining_budget_fraction ?? 1.0) as unknown;
  const consecutive = input.consecutive_refusals ?? 0;
  const maximum = input.max_consecutive_refusals ?? 0;
  if (typeof remaining !== "number" || !Number.isFinite(remaining)) {
    throw new ValueError("remaining budget fraction must be finite");
  }
  const consecutiveCount = nonNegativeInt(consecutive, "consecutive_refusals");
  const maximumCount = nonNegativeInt(maximum, "max_consecutive_refusals");
  if (remaining <= 0) {
    return {action: "stop", reason: "budget_exhausted"};
  }
  if (maximumCount > 0 && consecutiveCount >= maximumCount) {
    return {action: "stop", reason: "provider_refusal"};
  }
  return {
    action: "continue",
    reason: REASON_ALIASES["within_bounds"] ?? "within_bounds",
  };
}
