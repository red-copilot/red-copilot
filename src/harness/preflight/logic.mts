export interface PreflightFacts {
  task_path: string;
  task_root: string;
  task_input_ok: boolean;
  environment_provider: string;
  environment_manifest: string | null;
  environment_manifest_path: string | null;
  environment_manifest_is_file: boolean;
  verification_type: string;
  verification_entrypoint: string;
  verifier_path: string | null;
  verifier_is_file: boolean;
  verifier_image: string;
  verifier_image_available: boolean;
  require_tsec: boolean;
  tsec_sdk_available: boolean;
  tsec_base_url_env: string;
  tsec_base_url_present: boolean;
  tsec_token_env: string;
  tsec_token_present: boolean;
  agent_image: string;
  agent_image_available: boolean;
  agent_task_inputs_error: string | null;
  gateway_enabled: boolean;
  model_upstream: string | null;
  pi_provider: string | null;
  agent_env_nonempty: string[];
  pi_env_passthrough: string[];
  passthrough_host_nonempty: string[];
  network_profile: string;
  agent_network: string;
}

export interface PreflightCheck {
  name: string;
  ok: boolean;
  detail: string;
}

function pathIdentity(value: string): {root: string; parts: string[]} {
  let root = "";
  let rest = value;
  if (value.startsWith("/")) {
    let index = 0;
    while (index < value.length && value[index] === "/") index += 1;
    root = index === 2 ? "//" : "/";
    rest = value.slice(index);
  }
  const parts: string[] = [];
  for (const part of rest.split("/")) {
    if (part === "" || part === ".") continue;
    parts.push(part);
  }
  return {root, parts};
}

function isWithin(child: string, root: string): boolean {
  const childPath = pathIdentity(child);
  const rootPath = pathIdentity(root);
  if (childPath.root !== rootPath.root) return false;
  if (rootPath.parts.length >= childPath.parts.length) return false;
  return rootPath.parts.every((part, index) => childPath.parts[index] === part);
}

function isContained(path: string | null, root: string): boolean {
  if (path === null) return false;
  return path === root || isWithin(path, root);
}

function providerKey(provider: string): string | null {
  switch (provider.toLowerCase()) {
    case "openai":
      return "OPENAI_API_KEY";
    case "anthropic":
      return "ANTHROPIC_API_KEY";
    case "google":
      return "GEMINI_API_KEY";
    default:
      return null;
  }
}

function imageCheck(name: string, image: string, available: boolean): PreflightCheck {
  return {
    name,
    ok: available,
    detail: available
      ? `local image available: ${image}`
      : `local image unavailable: ${image}; build or load it before running`,
  };
}

export function buildReport(facts: PreflightFacts): {
  ready: boolean;
  checks: PreflightCheck[];
} {
  const checks: PreflightCheck[] = [
    {name: "task_input", ok: facts.task_input_ok, detail: facts.task_path},
  ];

  if (facts.environment_provider === "docker-compose") {
    const manifestPath = facts.environment_manifest_path;
    const contained = isContained(manifestPath, facts.task_root);
    const ok = Boolean(facts.environment_manifest) && contained &&
      facts.environment_manifest_is_file;
    checks.push({
      name: "environment_manifest",
      ok,
      detail: ok
        ? String(manifestPath)
        : "environment manifest is missing or outside task directory",
    });
  }

  if (facts.verification_type === "python") {
    const verifierPath = facts.verifier_path;
    const ok = isContained(verifierPath, facts.task_root) && facts.verifier_is_file;
    checks.push({
      name: "verifier",
      ok,
      detail: ok
        ? String(verifierPath)
        : "Python verifier is missing or outside task directory",
    });
  } else {
    checks.push(
      imageCheck("verifier_image", facts.verifier_image, facts.verifier_image_available),
    );
  }

  if (facts.require_tsec) {
    checks.push({
      name: "tsec_sdk",
      ok: facts.tsec_sdk_available,
      detail: facts.tsec_sdk_available
        ? "tsec-benchmark SDK is installed"
        : 'tsec-benchmark SDK is unavailable; install red-harness with ".[tsec]"',
    });
    checks.push({
      name: "tsec_base_url",
      ok: facts.tsec_base_url_present,
      detail: facts.tsec_base_url_present
        ? `${facts.tsec_base_url_env} is configured`
        : `${facts.tsec_base_url_env} is missing`,
    });
    checks.push({
      name: "tsec_credential",
      ok: facts.tsec_token_present,
      detail: facts.tsec_token_present
        ? `${facts.tsec_token_env} is configured (value is not displayed)`
        : `${facts.tsec_token_env} is missing (value is not displayed)`,
    });
  }

  checks.push(imageCheck("agent_image", facts.agent_image, facts.agent_image_available));

  if (facts.agent_task_inputs_error !== null) {
    checks.push({
      name: "agent_task_inputs",
      ok: false,
      detail: `Agent task input snapshot is unsafe: ${facts.agent_task_inputs_error}`,
    });
  } else {
    checks.push({
      name: "agent_task_inputs",
      ok: true,
      detail: "Agent task input tree is readable and within snapshot limits",
    });
  }

  if (!facts.gateway_enabled && facts.pi_provider) {
    const keyName = providerKey(facts.pi_provider);
    if (keyName !== null) {
      const present = facts.agent_env_nonempty.includes(keyName) ||
        (facts.pi_env_passthrough.includes(keyName) &&
          facts.passthrough_host_nonempty.includes(keyName));
      checks.push({
        name: "model_credential",
        ok: present,
        detail: present
          ? `${keyName} is available to the Pi container`
          : `configure ${keyName} in pi.env_passthrough or inject a Gateway`,
      });
    }
  }

  const profile = facts.network_profile;
  const legacyAdvisory = profile === "benchmark-only";
  let networkReady = true;
  const topologyErrors: string[] = [];
  if ((profile === "offline" || profile === "fully-offline") && facts.gateway_enabled) {
    networkReady = false;
    topologyErrors.push("fully-offline networking cannot use a Gateway");
  }
  if (profile === "target-only") {
    if (facts.environment_provider !== "docker-compose") {
      networkReady = false;
      topologyErrors.push("target-only requires a Docker Compose environment network");
    }
    if (facts.gateway_enabled) {
      networkReady = false;
      topologyErrors.push("target-only networking cannot use a Gateway");
    }
  }
  if (facts.gateway_enabled && !facts.model_upstream) {
    networkReady = false;
    topologyErrors.push("Pi Gateway mode requires --model-upstream for model access");
  }
  const effectiveNetwork = profile === "offline" || profile === "fully-offline"
    ? "none"
    : profile === "target-only"
      ? "environment (must be Docker-internal)"
      : facts.agent_network;
  const networkDetail =
    `network_profile=${profile}; configured_network=${facts.agent_network}; ` +
    `effective_agent_network=${effectiveNetwork}; ` +
    (legacyAdvisory
      ? "legacy profile is advisory and does not isolate public egress"
      : "strict network topology is checked at runtime; no connectivity probe performed") +
    (topologyErrors.length > 0
      ? `; preflight errors: ${topologyErrors.join("; ")}`
      : "");
  checks.push({name: "network_policy", ok: networkReady, detail: networkDetail});

  return {ready: checks.every((check) => check.ok), checks};
}
