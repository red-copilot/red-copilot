import {
  isAuthorized,
  newToken,
  validateActionVerdict,
  validateAuthority,
  validateEvidenceRef,
  validateObjectiveVerdict,
  validateObservation,
} from "./logic.mts";
import type {Fields} from "./logic.mts";

export class RpcError extends Error {
  readonly errorName: string;

  constructor(name: string, message: string) {
    super(message);
    this.name = name;
    this.errorName = name;
  }
}

function isRecord(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export class RpcEngine {
  handle(op: string, args: unknown): unknown {
    const data = isRecord(args) ? args : {};
    const payload = isRecord(data["payload"]) ? data["payload"] : {};
    switch (op) {
      case "ping":
        return {ok: true};
      case "new_token":
        return newToken();
      case "validate_evidence_ref":
        return validateEvidenceRef(payload);
      case "validate_observation":
        return validateObservation(payload);
      case "validate_action_verdict":
        return validateActionVerdict(payload);
      case "validate_objective_verdict":
        return validateObjectiveVerdict(payload);
      case "validate_authority":
        return validateAuthority(data);
      case "is_authorized":
        return isAuthorized(data);
      default:
        throw new RpcError("ValueError", `unknown operation: ${op}`);
    }
  }
}

export function encodeError(error: unknown): {name: string; message: string} {
  if (error instanceof RpcError) return {name: error.errorName, message: error.message};
  if (error instanceof Error) return {name: error.name || "Error", message: error.message};
  return {name: "Error", message: String(error)};
}
