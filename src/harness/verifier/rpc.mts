import {dockerVerifierCommand} from "./docker.mts";
import {
  dockerTimeoutMessage,
  exitMessage,
  pythonTimeoutMessage,
  runtimeUnavailableMessage,
  selectVerifier,
} from "./errors.mts";
import {parseVerifierResult} from "./result.mts";
import {
  pythonVerifierEnvironment,
  pythonVerifierSandboxCommand,
  resourceLimits,
} from "./sandbox.mts";
import {isRecord} from "./util.mts";
import type {Fields} from "./util.mts";

class RpcError extends Error {
  readonly errorName: string;
  constructor(name: string, message: string) {
    super(message);
    this.name = name;
    this.errorName = name;
  }
}

function stringOrNull(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? value.map((item) => String(item)) : [];
}

export class RpcEngine {
  handle(op: string, args: unknown): unknown {
    const data: Fields = isRecord(args) ? args : {};
    switch (op) {
      case "ping":
        return {ok: true};
      case "parse_result":
        return parseVerifierResult(String(data["stdout"] ?? ""));
      case "python_verifier_environment":
        return pythonVerifierEnvironment({
          task_id: String(data["task_id"] ?? ""),
          environment_project: stringOrNull(data["environment_project"]),
          seed: Number(data["seed"] ?? 0),
        });
      case "python_sandbox_command":
        return pythonVerifierSandboxCommand({
          bwrap: String(data["bwrap"] ?? ""),
          entrypoint: String(data["entrypoint"] ?? ""),
          task_dir: String(data["task_dir"] ?? ""),
          run_dir: String(data["run_dir"] ?? ""),
          prefix: String(data["prefix"] ?? ""),
          base_prefix: String(data["base_prefix"] ?? ""),
          executable: String(data["executable"] ?? ""),
        });
      case "resource_limits":
        return resourceLimits(Number(data["timeout"] ?? 0));
      case "docker_verifier_command":
        return dockerVerifierCommand({
          task_id: String(data["task_id"] ?? ""),
          verification_type: String(data["verification_type"] ?? ""),
          image: stringOrNull(data["image"]),
          verification_network: String(data["verification_network"] ?? ""),
          verification_command: stringList(data["verification_command"]),
          runtime: stringOrNull(data["runtime"]),
          task_dir: String(data["task_dir"] ?? ""),
          run_dir: String(data["run_dir"] ?? ""),
          environment_project: stringOrNull(data["environment_project"]),
          environment_network: stringOrNull(data["environment_network"]),
          seed: Number(data["seed"] ?? 0),
          uid: Number(data["uid"] ?? 0),
          gid: Number(data["gid"] ?? 0),
          flags: stringList(data["flags"]),
        });
      case "select_verifier":
        return selectVerifier(
          String(data["type"] ?? ""),
          String(data["network"] ?? ""),
        );
      case "python_timeout_message":
        return pythonTimeoutMessage();
      case "docker_timeout_message":
        return dockerTimeoutMessage();
      case "runtime_unavailable_message":
        return runtimeUnavailableMessage(
          String(data["kind"] ?? ""),
          String(data["error_name"] ?? ""),
        );
      case "exit_message":
        return exitMessage(Number(data["returncode"] ?? 0), String(data["stderr"] ?? ""));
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
