import {
  gatewayEnvironment,
  passthroughEnvironment,
  SHARED_FINDINGS_CONTAINER_DIR,
  SHARED_FINDINGS_CONTAINER_FILE,
  taskEnvironment,
} from "./environment.mts";
import {planKnowledgeMounts, validateExtraMounts, validateSharedFindingsDir} from "./mounts.mts";
import {agentError, resolvePath} from "./util.mts";

export const ROOT_AGENT_CAPABILITIES = ["DAC_OVERRIDE", "FOWNER"] as const;
const STRICT_PROFILES = new Set(["offline", "target-only", "fully-offline"]);
const PROXY_ENV_NAMES = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "NO_PROXY",
  "FTP_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "no_proxy",
  "ftp_proxy",
  "all_proxy",
];

export interface ContainerLimitsInput {
  pids: number;
  memory: string;
  cpus: string;
  tmpfs: readonly string[];
}

export function hardenedDockerFlags(
  pidsLimit: number,
  memory: string,
  cpus: string,
  tmpfs: readonly string[] = [],
): string[] {
  const flags = [
    "--read-only",
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--pids-limit",
    String(pidsLimit),
    "--memory",
    memory,
    "--cpus",
    cpus,
  ];
  for (const mount of tmpfs) {
    flags.push("--tmpfs", mount);
  }
  return flags;
}

export function isReservedCredentialEnv(name: string): boolean {
  const normalized = name.toUpperCase();
  const credentialMarker = ["TOKEN", "API_KEY", "SECRET", "PASSWORD", "CREDENTIAL"].some(
    (marker) => normalized.includes(marker),
  );
  return (
    normalized.includes("TOKEN") ||
    (credentialMarker &&
      (normalized.startsWith("HARNESS_") ||
        normalized.startsWith("TSEC_") ||
        normalized.includes("BENCHMARK")))
  );
}

export function validateContainerRequest(
  reserved: readonly string[],
  networkProfile: string,
): void {
  if (reserved.some(isReservedCredentialEnv)) {
    throw agentError("container Agent cannot receive reserved credential environment variables");
  }
  if (!STRICT_PROFILES.has(networkProfile)) return;
  const proxyNames = new Set(PROXY_ENV_NAMES.map((name) => name.toLowerCase()));
  if (reserved.some((name) => proxyNames.has(name.toLowerCase()))) {
    throw agentError("strict network profiles cannot pass Agent-configured proxy variables");
  }
}

export function proxyEnvironmentOverrides(profile: string): string[] {
  if (!STRICT_PROFILES.has(profile)) return [];
  const overrides: string[] = [];
  for (const name of PROXY_ENV_NAMES) {
    overrides.push("-e", `${name}=`);
  }
  return overrides;
}

export interface BuildContainerInput {
  task_id: string;
  objective: string;
  agent_task_dir: string;
  run_dir: string;
  container_name: string;
  network: string;
  user: string;
  runtime: string | null;
  network_profile: string;
  environment_project: string | null;
  seed: number;
  gateway_url: string | null;
  gateway_token: string | null;
  host_gateway: boolean;
  spec_env: readonly (readonly [string, string])[];
  knowledge: readonly string[];
  extra_mounts: readonly (readonly [string, string])[];
  shared_findings_dir: string | null;
  workdir: string;
  limits: ContainerLimitsInput;
  extra_cap_add: readonly string[];
  extra_env: readonly (readonly [string, string])[] | null;
  env_passthrough: readonly string[];
  os_env: Record<string, string>;
  interactive: boolean;
  image_command: readonly string[];
}

export interface BuildContainerResult {
  command: string[];
  shared_findings_dir: string | null;
}

export function buildContainerCommand(input: BuildContainerInput): BuildContainerResult {
  const extraMounts = validateExtraMounts(input.extra_mounts);
  let sharedRoot: string | null = null;
  if (input.shared_findings_dir !== null) {
    sharedRoot = validateSharedFindingsDir(input.shared_findings_dir);
  }
  const knowledgeMounts = planKnowledgeMounts(input.knowledge);
  const flags = hardenedDockerFlags(
    input.limits.pids,
    input.limits.memory,
    input.limits.cpus,
    input.limits.tmpfs,
  );
  const environment = new Map<string, string>();
  const addEntries = (entries: Iterable<readonly [string, string]>): void => {
    for (const [key, value] of entries) environment.set(key, value);
  };
  addEntries(
    Object.entries(
      taskEnvironment({
        task_id: input.task_id,
        objective: input.objective,
        task_dir: "/task",
        run_dir: "/run/harness",
        environment_project: input.environment_project,
        seed: input.seed,
        network_profile: input.network_profile,
        knowledge_dirs: knowledgeMounts.map(([, containerPath]) => containerPath),
        shared_findings_file: sharedRoot !== null ? SHARED_FINDINGS_CONTAINER_FILE : null,
      }),
    ),
  );
  if (input.extra_env) addEntries(input.extra_env);
  const gatewayEnabled = Boolean(input.gateway_url && input.gateway_token);
  if (gatewayEnabled) {
    addEntries(
      Object.entries(
        gatewayEnvironment(String(input.gateway_url), String(input.gateway_token)),
      ),
    );
  }
  addEntries(input.spec_env);
  if (!gatewayEnabled) {
    addEntries(
      Object.entries(passthroughEnvironment(input.env_passthrough, input.os_env)),
    );
  }
  const command = [
    "docker",
    "create",
    "--rm",
    "--pull=never",
    "--name",
    input.container_name,
    "--user",
    input.user,
    ...flags,
    "--network",
    input.network,
  ];
  if (input.runtime) {
    command.push("--runtime", input.runtime);
  }
  for (const capability of [...ROOT_AGENT_CAPABILITIES, ...input.extra_cap_add]) {
    command.push("--cap-add", capability);
  }
  if (input.host_gateway) {
    command.push("--add-host", "host.docker.internal:host-gateway");
  }
  command.push(
    "-v",
    `${resolvePath(input.agent_task_dir)}:/task:ro`,
    "-v",
    `${resolvePath(input.run_dir)}:/run/harness:rw`,
  );
  for (const [hostPath, containerPath] of extraMounts) {
    command.push("-v", `${hostPath}:${containerPath}:rw`);
  }
  if (sharedRoot !== null) {
    command.push("-v", `${sharedRoot}:${SHARED_FINDINGS_CONTAINER_DIR}:rw`);
  }
  for (const [hostPath, containerPath] of knowledgeMounts) {
    command.push("-v", `${resolvePath(hostPath)}:${containerPath}:ro`);
  }
  command.push("-w", input.workdir);
  for (const [key, value] of environment) {
    command.push("-e", `${key}=${value}`);
  }
  command.push(...proxyEnvironmentOverrides(input.network_profile));
  if (input.interactive) {
    command.push("-i");
  }
  command.push(...input.image_command);
  return {command, shared_findings_dir: sharedRoot};
}
