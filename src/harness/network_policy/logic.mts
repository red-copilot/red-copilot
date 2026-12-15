export const STRICT_PROFILES = ["offline", "target-only", "fully-offline"] as const;

export const PROXY_ENV_NAMES = [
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
] as const;

export class AgentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AgentError";
  }
}

export interface InspectResult {
  returncode: number;
  stdout: string;
}

export interface EnforcementPlan {
  kind: "advisory" | "networks" | "inspect";
  primary?: string;
  environment?: string | null;
  network?: string;
  purpose?: string;
}

export interface EnforcedNetworksResult {
  primary: string;
  environment: string | null;
}

function isStrictProfile(profile: string, strictProfiles: readonly string[]): boolean {
  return strictProfiles.includes(profile);
}

export function rejectAgentProxyEnv(
  profile: string,
  names: readonly string[],
  strictProfiles: readonly string[] = STRICT_PROFILES,
  proxyNames: readonly string[] = PROXY_ENV_NAMES,
): void {
  const proxyNameSet = new Set(proxyNames.map((name) => name.toLowerCase()));
  if (isStrictProfile(profile, strictProfiles) &&
      names.some((name) => proxyNameSet.has(name.toLowerCase()))) {
    throw new AgentError("strict network profiles cannot pass Agent-configured proxy variables");
  }
}

export function proxyEnvironmentOverrides(
  profile: string,
  strictProfiles: readonly string[] = STRICT_PROFILES,
  proxyNames: readonly string[] = PROXY_ENV_NAMES,
): string[] {
  if (!isStrictProfile(profile, strictProfiles)) return [];
  const arguments_: string[] = [];
  for (const name of proxyNames) {
    arguments_.push("-e", `${name}=`);
  }
  return arguments_;
}

function pyRepr(value: string): string {
  const useDouble = value.includes("'") && !value.includes('"');
  const quote = useDouble ? '"' : "'";
  let out = quote;
  for (const character of value) {
    if (character === "\\") {
      out += "\\\\";
    } else if (character === quote) {
      out += `\\${quote}`;
    } else if (character === "\n") {
      out += "\\n";
    } else if (character === "\r") {
      out += "\\r";
    } else if (character === "\t") {
      out += "\\t";
    } else {
      const code = character.codePointAt(0) ?? 0;
      if (code < 0x20 || code === 0x7f) {
        out += `\\x${code.toString(16).padStart(2, "0")}`;
      } else {
        out += character;
      }
    }
  }
  return `${out}${quote}`;
}

export function validateInspect(
  name: string,
  purpose: string,
  inspect: InspectResult,
): string {
  const fields = inspect.stdout.split(/\s+/).filter((field) => field.length > 0);
  const identifier = fields[0];
  const internal = fields[1];
  if (
    inspect.returncode !== 0 ||
    fields.length !== 2 ||
    identifier === undefined ||
    !/^[0-9a-fA-F]{64}$/.test(identifier) ||
    internal === undefined ||
    internal.toLowerCase() !== "true"
  ) {
    throw new AgentError(
      `${purpose} requires Docker network ${pyRepr(name)} to have Internal=true`,
    );
  }
  return identifier;
}

export function planEnforcement(
  profile: string,
  environmentNetwork: string | null,
  gatewayEnabled: boolean,
  strictProfiles: readonly string[] = STRICT_PROFILES,
): EnforcementPlan {
  if (!isStrictProfile(profile, strictProfiles)) return {kind: "advisory"};
  if (profile === "offline" || profile === "fully-offline") {
    if (gatewayEnabled) {
      throw new AgentError("fully-offline networking is incompatible with Gateway access");
    }
    return {kind: "networks", primary: "none", environment: null};
  }
  if (profile === "target-only") {
    if (!environmentNetwork) {
      throw new AgentError("network profile 'target-only' requires an environment network");
    }
    return {kind: "inspect", network: environmentNetwork, purpose: profile};
  }
  throw new AgentError(`unsupported strict network profile: ${profile}`);
}

export function finishTargetOnly(
  environmentId: string,
  gatewayEnabled: boolean,
): EnforcedNetworksResult {
  if (gatewayEnabled) {
    throw new AgentError("target-only networking is incompatible with Gateway access");
  }
  return {primary: environmentId, environment: environmentId};
}
