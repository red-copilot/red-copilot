import {spawnSync} from "node:child_process";
import {statSync} from "node:fs";
import type {PreflightFacts} from "./logic.mts";

export interface CollectInput {
  task_path: string;
  task_root: string;
  environment_provider: string;
  environment_manifest: string | null;
  manifest_path: string | null;
  verification_type: string;
  verification_entrypoint: string;
  verifier_path: string | null;
  verifier_image: string;
  require_tsec: boolean;
  tsec_sdk_available: boolean;
  tsec_base_url_env: string;
  tsec_token_env: string;
  agent_image: string;
  agent_task_inputs_error: string | null;
  gateway_enabled: boolean;
  model_upstream: string | null;
  pi_provider: string | null;
  agent_env_nonempty: string[];
  pi_env_passthrough: string[];
  network_profile: string;
  agent_network: string;
}

export interface CollectOptions {
  env?: Record<string, string | undefined>;
  imageProbe?: (image: string) => boolean;
}

function isFile(path: string | null): boolean {
  if (path === null) return false;
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

export interface SpawnOutcome {
  error?: unknown;
  status: number | null;
}

export function imageAvailableFromResult(result: SpawnOutcome): boolean {
  return result.error === undefined && result.status === 0;
}

export function localImageAvailable(image: string): boolean {
  return imageAvailableFromResult(
    spawnSync("docker", ["image", "inspect", image], {
      timeout: 10_000,
      stdio: "ignore",
    }),
  );
}

function nonempty(value: string | undefined): boolean {
  return value !== undefined && value.trim().length > 0;
}

export function collectFacts(input: CollectInput, options: CollectOptions = {}): PreflightFacts {
  const env = options.env ?? process.env;
  const probe = options.imageProbe ?? localImageAvailable;
  return {
    task_path: input.task_path,
    task_root: input.task_root,
    task_input_ok: isFile(input.task_path),
    environment_provider: input.environment_provider,
    environment_manifest: input.environment_manifest,
    environment_manifest_path: input.manifest_path,
    environment_manifest_is_file: isFile(input.manifest_path),
    verification_type: input.verification_type,
    verification_entrypoint: input.verification_entrypoint,
    verifier_path: input.verifier_path,
    verifier_is_file: isFile(input.verifier_path),
    verifier_image: input.verifier_image,
    verifier_image_available: input.verification_type !== "python"
      ? probe(input.verifier_image)
      : false,
    require_tsec: input.require_tsec,
    tsec_sdk_available: input.require_tsec && input.tsec_sdk_available,
    tsec_base_url_env: input.tsec_base_url_env,
    tsec_base_url_present: input.require_tsec && Boolean(env[input.tsec_base_url_env]),
    tsec_token_env: input.tsec_token_env,
    tsec_token_present: input.require_tsec && Boolean(env[input.tsec_token_env]),
    agent_image: input.agent_image,
    agent_image_available: probe(input.agent_image),
    agent_task_inputs_error: input.agent_task_inputs_error,
    gateway_enabled: input.gateway_enabled,
    model_upstream: input.model_upstream,
    pi_provider: input.pi_provider,
    agent_env_nonempty: input.agent_env_nonempty,
    pi_env_passthrough: input.pi_env_passthrough,
    passthrough_host_nonempty: input.pi_env_passthrough.filter((name) => nonempty(env[name])),
    network_profile: input.network_profile,
    agent_network: input.agent_network,
  };
}
