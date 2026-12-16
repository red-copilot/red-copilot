import {buildReport} from "./logic.mts";
import {collectFacts} from "./collect.mts";
import type {CollectInput} from "./collect.mts";
import type {PreflightFacts} from "./logic.mts";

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

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.map((entry) => String(entry)) : [];
}

function collectInput(data: Record<string, unknown>): CollectInput {
  return {
    task_path: String(data["task_path"] ?? ""),
    task_root: String(data["task_root"] ?? ""),
    environment_provider: String(data["environment_provider"] ?? ""),
    environment_manifest: nullableString(data["environment_manifest"]),
    manifest_path: nullableString(data["manifest_path"]),
    verification_type: String(data["verification_type"] ?? ""),
    verification_entrypoint: String(data["verification_entrypoint"] ?? ""),
    verifier_path: nullableString(data["verifier_path"]),
    verifier_image: String(data["verifier_image"] ?? ""),
    require_tsec: Boolean(data["require_tsec"] ?? false),
    tsec_sdk_available: Boolean(data["tsec_sdk_available"] ?? false),
    tsec_base_url_env: String(data["tsec_base_url_env"] ?? ""),
    tsec_token_env: String(data["tsec_token_env"] ?? ""),
    agent_image: String(data["agent_image"] ?? ""),
    agent_task_inputs_error: nullableString(data["agent_task_inputs_error"]),
    gateway_enabled: Boolean(data["gateway_enabled"] ?? false),
    model_upstream: nullableString(data["model_upstream"]),
    pi_provider: nullableString(data["pi_provider"]),
    agent_env_nonempty: stringList(data["agent_env_nonempty"]),
    pi_env_passthrough: stringList(data["pi_env_passthrough"]),
    network_profile: String(data["network_profile"] ?? ""),
    agent_network: String(data["agent_network"] ?? ""),
  };
}

export class RpcEngine {
  handle(op: string, args: unknown): unknown {
    const data = isRecord(args) ? args : {};
    switch (op) {
      case "ping":
        return {ok: true};
      case "report":
        return buildReport(data as unknown as PreflightFacts);
      case "collect_report":
        return buildReport(collectFacts(collectInput(data)));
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
