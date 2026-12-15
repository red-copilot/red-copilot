import {
  finishedEvent,
  runtimeLabels,
  runtimePlan,
  startedEvent,
  startupState,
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

function nullableString(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

export class RpcEngine {
  handle(op: string, args: unknown): unknown {
    const data = isRecord(args) ? args : {};
    switch (op) {
      case "ping":
        return {ok: true};
      case "runtime_plan":
        return runtimePlan({
          run_dir: String(data["run_dir"] ?? ""),
          input_price: Number(data["input_price"] ?? 0),
          output_price: Number(data["output_price"] ?? 0),
        });
      case "runtime_labels":
        return runtimeLabels(Number(data["port"] ?? 0));
      case "startup_state":
        return startupState({
          alive: Boolean(data["alive"] ?? false),
          elapsed: Number(data["elapsed"] ?? 0),
        });
      case "started_event":
        return startedEvent({
          url: String(data["url"] ?? ""),
          listen_host: String(data["listen_host"] ?? ""),
          model_upstream: nullableString(data["model_upstream"]),
          policy_path: nullableString(data["policy_path"]),
        });
      case "finished_event":
        return finishedEvent(String(data["url"] ?? ""));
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
