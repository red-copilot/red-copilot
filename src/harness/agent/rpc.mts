import {buildContainerCommand, hardenedDockerFlags, validateContainerRequest} from "./command.mts";
import type {BuildContainerInput, ContainerLimitsInput} from "./command.mts";
import {gatewayEnvironment, passthroughEnvironment, taskEnvironment} from "./environment.mts";
import {
  planKnowledgeMounts,
  validateExtraMounts,
  validateSharedFindingsDir,
} from "./mounts.mts";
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

function pairs(value: unknown): Array<[string, string]> {
  if (!Array.isArray(value)) return [];
  const output: Array<[string, string]> = [];
  for (const item of value) {
    if (Array.isArray(item) && item.length >= 2) {
      output.push([String(item[0]), String(item[1])]);
    }
  }
  return output;
}

function stringMap(value: unknown): Record<string, string> {
  const output: Record<string, string> = {};
  if (!isRecord(value)) return output;
  for (const [key, item] of Object.entries(value)) {
    if (typeof item === "string") output[key] = item;
  }
  return output;
}

function limitsFrom(value: unknown): ContainerLimitsInput {
  const data = isRecord(value) ? value : {};
  return {
    pids: Number(data["pids"] ?? 0),
    memory: String(data["memory"] ?? ""),
    cpus: String(data["cpus"] ?? ""),
    tmpfs: stringList(data["tmpfs"]),
  };
}

function buildInput(data: Fields): BuildContainerInput {
  const shared = data["shared_findings_dir"];
  const extraEnv = data["extra_env"];
  return {
    task_id: String(data["task_id"] ?? ""),
    objective: String(data["objective"] ?? ""),
    agent_task_dir: String(data["agent_task_dir"] ?? ""),
    run_dir: String(data["run_dir"] ?? ""),
    container_name: String(data["container_name"] ?? ""),
    network: String(data["network"] ?? ""),
    user: String(data["user"] ?? ""),
    runtime: stringOrNull(data["runtime"]),
    network_profile: String(data["network_profile"] ?? ""),
    environment_project: stringOrNull(data["environment_project"]),
    seed: Number(data["seed"] ?? 0),
    gateway_url: stringOrNull(data["gateway_url"]),
    gateway_token: stringOrNull(data["gateway_token"]),
    host_gateway: Boolean(data["host_gateway"]),
    spec_env: pairs(data["spec_env"]),
    knowledge: stringList(data["knowledge"]),
    extra_mounts: pairs(data["extra_mounts"]),
    shared_findings_dir: shared === null || shared === undefined ? null : String(shared),
    workdir: String(data["workdir"] ?? ""),
    limits: limitsFrom(data["limits"]),
    extra_cap_add: stringList(data["extra_cap_add"]),
    extra_env: extraEnv === null || extraEnv === undefined ? null : pairs(extraEnv),
    env_passthrough: stringList(data["env_passthrough"]),
    os_env: stringMap(data["os_env"]),
    interactive: Boolean(data["interactive"]),
    image_command: stringList(data["image_command"]),
  };
}

export class RpcEngine {
  handle(op: string, args: unknown): unknown {
    const data: Fields = isRecord(args) ? args : {};
    switch (op) {
      case "ping":
        return {ok: true};
      case "task_environment":
        return taskEnvironment({
          task_id: String(data["task_id"] ?? ""),
          objective: String(data["objective"] ?? ""),
          task_dir: String(data["task_dir"] ?? ""),
          run_dir: String(data["run_dir"] ?? ""),
          environment_project: stringOrNull(data["environment_project"]),
          seed: Number(data["seed"] ?? 0),
          network_profile: String(data["network_profile"] ?? ""),
          knowledge_dirs: stringList(data["knowledge_dirs"]),
          shared_findings_file: stringOrNull(data["shared_findings_file"]),
        });
      case "plan_knowledge_mounts":
        return planKnowledgeMounts(
          stringList(data["roots"]),
          typeof data["container_root"] === "string" ? data["container_root"] : "/knowledge",
        );
      case "gateway_environment":
        return gatewayEnvironment(
          String(data["gateway_url"] ?? ""),
          String(data["gateway_token"] ?? ""),
        );
      case "passthrough_environment":
        return passthroughEnvironment(stringList(data["keys"]), stringMap(data["available"]));
      case "hardened_docker_flags":
        return hardenedDockerFlags(
          Number(data["pids_limit"] ?? 0),
          String(data["memory"] ?? ""),
          String(data["cpus"] ?? ""),
          stringList(data["tmpfs"]),
        );
      case "validate_container_request":
        validateContainerRequest(stringList(data["reserved"]), String(data["network_profile"] ?? ""));
        return null;
      case "validate_extra_mounts":
        return validateExtraMounts(pairs(data["mounts"]));
      case "validate_shared_findings_dir":
        return validateSharedFindingsDir(String(data["path"] ?? ""));
      case "build_container_command":
        return buildContainerCommand(buildInput(data));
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
