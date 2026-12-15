import {
  composeCommand,
  composeError,
  projectName,
  providerPlan,
  stopPlan,
  validateResume,
} from "./logic.mts";

export class RpcError extends Error {
  readonly errorName: string;

  constructor(name: string, message: string) {
    super(message);
    this.name = name;
    this.errorName = name;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? (value as unknown[]).map(String) : [];
}

export class RpcEngine {
  handle(op: string, args: unknown): unknown {
    const data = isRecord(args) ? args : {};
    switch (op) {
      case "ping":
        return {ok: true};
      case "provider_plan":
        return providerPlan(String(data["provider"] ?? ""));
      case "project_name":
        return projectName(String(data["run_id"] ?? ""));
      case "compose_command":
        return composeCommand(
          String(data["project_name"] ?? ""),
          String(data["manifest"] ?? ""),
          stringList(data["args"]),
        );
      case "compose_error":
        return composeError(stringList(data["args"]), String(data["stderr"] ?? ""));
      case "validate_resume":
        return validateResume(
          String(data["expected"] ?? ""),
          String(data["existing"] ?? ""),
        );
      case "stop_plan":
        return stopPlan(Boolean(data["preserve_state"] ?? false));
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
