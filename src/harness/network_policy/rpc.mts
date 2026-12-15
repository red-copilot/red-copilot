import {
  PROXY_ENV_NAMES,
  STRICT_PROFILES,
  finishTargetOnly,
  planEnforcement,
  proxyEnvironmentOverrides,
  rejectAgentProxyEnv,
  validateInspect,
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

function optionalStrings(value: unknown): string[] | undefined {
  return Array.isArray(value) ? (value as unknown[]).map(String) : undefined;
}

export class RpcEngine {
  handle(op: string, args: unknown): unknown {
    const data = isRecord(args) ? args : {};
    switch (op) {
      case "ping":
        return {ok: true};
      case "reject_proxy_env":
        rejectAgentProxyEnv(
          String(data["profile"] ?? ""),
          Array.isArray(data["names"]) ? (data["names"] as unknown[]).map(String) : [],
          optionalStrings(data["strict_profiles"]) ?? STRICT_PROFILES,
          optionalStrings(data["proxy_env_names"]) ?? PROXY_ENV_NAMES,
        );
        return null;
      case "proxy_overrides":
        return proxyEnvironmentOverrides(
          String(data["profile"] ?? ""),
          optionalStrings(data["strict_profiles"]) ?? STRICT_PROFILES,
          optionalStrings(data["proxy_env_names"]) ?? PROXY_ENV_NAMES,
        );
      case "validate_inspect":
        return validateInspect(
          String(data["name"] ?? ""),
          String(data["purpose"] ?? ""),
          {
            returncode: Number(data["returncode"] ?? 0),
            stdout: String(data["stdout"] ?? ""),
          },
        );
      case "plan":
        return planEnforcement(
          String(data["profile"] ?? ""),
          data["environment_network"] === null || data["environment_network"] === undefined
            ? null
            : String(data["environment_network"]),
          Boolean(data["gateway_enabled"] ?? false),
          optionalStrings(data["strict_profiles"]) ?? STRICT_PROFILES,
        );
      case "finish_target_only":
        return finishTargetOnly(
          String(data["environment_id"] ?? ""),
          Boolean(data["gateway_enabled"] ?? false),
        );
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
