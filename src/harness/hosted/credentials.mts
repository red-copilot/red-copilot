import {createHash, randomUUID} from "node:crypto";
import {chmodSync, existsSync, readFileSync, renameSync, unlinkSync, writeFileSync} from "node:fs";
import {join} from "node:path";
import {notesDir} from "./config.mts";
import {
  appendRuntimeEvent,
  atomicWriteText,
  ensureStateDir,
  readJsonState,
  stateDir,
} from "./runtime_state.mts";

export const MODEL_PROXY_PLACEHOLDER = "arena-model-proxy-local";
export const DEFAULT_ROTATE_COOLDOWN_SECONDS = 300;
export const DEFAULT_ROTATE_MAX_PER_HOUR = 6;

export interface ModelCredentialEntry {
  base_url: string;
  api_key: string;
  model_name: string;
}

export interface TriedKey {
  hash: string;
  ts: number;
}

export interface CredentialState {
  version: 1;
  generation: number;
  active_index: number;
  credentials: ModelCredentialEntry[];
  tried: TriedKey[];
  last_rotate_at: number;
  rotations_hour: number;
  hour_mark: number;
  updated_at: string;
}

export interface PublicCredentialStatus {
  initialized: boolean;
  generation: number;
  active: {base_url: string; model_name: string} | null;
  pool_size: number;
  tried_count: number;
  rotations_hour: number;
  can_rotate: boolean;
  updated_at: string;
}

export function credentialsPath(env: NodeJS.ProcessEnv): string {
  return join(stateDir(env), "credentials.json");
}

export function keyHash(apiKey: string): string {
  return createHash("sha256").update(apiKey).digest("hex").slice(0, 24);
}

function positiveInt(raw: string | undefined, fallback: number): number {
  if (!raw) return fallback;
  const value = Number.parseInt(raw.trim(), 10);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

function cleanEntry(raw: Record<string, unknown>, env: NodeJS.ProcessEnv): ModelCredentialEntry | null {
  const keyRaw = raw["api_key"] ?? raw["apiKey"] ?? raw["token"] ?? raw["key"];
  const apiKey = typeof keyRaw === "string" ? keyRaw.trim() : "";
  if (!apiKey) return null;
  const baseRaw = raw["base_url"] ?? raw["baseUrl"] ?? env.MODEL_BASE_URL ?? "";
  const baseUrl = typeof baseRaw === "string" ? baseRaw.trim().replace(/\/+$/, "") : "";
  if (!baseUrl) return null;
  const modelRaw = raw["model_name"] ?? raw["modelName"] ?? raw["model"] ?? env.MODEL_NAME ?? "";
  const modelName = typeof modelRaw === "string" ? modelRaw.trim() : "";
  if (!modelName) return null;
  return {base_url: baseUrl, api_key: apiKey, model_name: modelName};
}

/** Read model credentials from the injected environment, including an optional pool. */
export function entriesFromEnv(env: NodeJS.ProcessEnv): ModelCredentialEntry[] {
  const entries: ModelCredentialEntry[] = [];
  const primaryKey = (env.MODEL_API_KEY ?? "").trim();
  const primaryBase = (env.MODEL_BASE_URL ?? "").trim();
  const primaryModel = (env.MODEL_NAME ?? "").trim();
  if (primaryKey && primaryBase && primaryModel) {
    entries.push({
      base_url: primaryBase.replace(/\/+$/, ""),
      api_key: primaryKey,
      model_name: primaryModel,
    });
  }
  for (const name of ["ARENA_MODEL_KEY_POOL", "MODEL_API_KEY_POOL"]) {
    const raw = (env[name] ?? "").trim();
    if (!raw) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      continue;
    }
    if (!Array.isArray(parsed)) continue;
    for (const item of parsed) {
      let entry: ModelCredentialEntry | null = null;
      if (typeof item === "string") {
        if (item.trim() && primaryBase && primaryModel) {
          entry = {
            base_url: primaryBase.replace(/\/+$/, ""),
            api_key: item.trim(),
            model_name: primaryModel,
          };
        }
      } else if (typeof item === "object" && item !== null && !Array.isArray(item)) {
        entry = cleanEntry(item as Record<string, unknown>, env);
      }
      if (entry) entries.push(entry);
    }
  }
  const seen = new Set<string>();
  const deduped: ModelCredentialEntry[] = [];
  for (const entry of entries) {
    const key = `${entry.base_url}\0${entry.api_key}\0${entry.model_name}`;
    if (seen.has(key)) continue;
    seen.add(key);
    deduped.push(entry);
  }
  return deduped;
}

function validateCredentialState(data: unknown, path: string): CredentialState {
  if (typeof data !== "object" || data === null || Array.isArray(data)) {
    throw new Error(`invalid credential state at ${path}`);
  }
  const record = data as Record<string, unknown>;
  if (record["version"] !== 1) throw new Error(`invalid credential state version at ${path}`);
  const credentialsRaw = record["credentials"];
  if (!Array.isArray(credentialsRaw) || credentialsRaw.length === 0) {
    throw new Error(`invalid credential pool at ${path}`);
  }
  const credentials: ModelCredentialEntry[] = [];
  for (const item of credentialsRaw) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      throw new Error(`invalid credential entry at ${path}`);
    }
    const entry = cleanEntry(item as Record<string, unknown>, {});
    if (!entry) throw new Error(`invalid credential entry at ${path}`);
    credentials.push(entry);
  }
  const active = Number(record["active_index"] ?? 0);
  const generation = Number(record["generation"] ?? 1);
  if (!Number.isInteger(active) || active < 0 || active >= credentials.length) {
    throw new Error(`invalid active credential index at ${path}`);
  }
  if (!Number.isInteger(generation) || generation < 1) {
    throw new Error(`invalid credential generation at ${path}`);
  }
  const tried: TriedKey[] = [];
  if (Array.isArray(record["tried"])) {
    for (const item of record["tried"]) {
      if (typeof item !== "object" || item === null) continue;
      const entry = item as Record<string, unknown>;
      if (typeof entry["hash"] === "string" && typeof entry["ts"] === "number") {
        tried.push({hash: entry["hash"], ts: entry["ts"]});
      }
    }
  }
  return {
    version: 1,
    generation,
    active_index: active,
    credentials,
    tried,
    last_rotate_at: typeof record["last_rotate_at"] === "number" ? record["last_rotate_at"] : 0,
    rotations_hour: typeof record["rotations_hour"] === "number" ? record["rotations_hour"] : 0,
    hour_mark: typeof record["hour_mark"] === "number" ? record["hour_mark"] : Date.now(),
    updated_at: typeof record["updated_at"] === "string" ? record["updated_at"] : new Date().toISOString(),
  };
}

export function loadCredentialState(env: NodeJS.ProcessEnv): CredentialState | null {
  const path = credentialsPath(env);
  const raw = readJsonState<unknown>(path, null);
  if (raw === null) return null;
  return validateCredentialState(raw, path);
}

export function saveCredentialState(env: NodeJS.ProcessEnv, state: CredentialState): void {
  ensureStateDir(env);
  state.updated_at = new Date().toISOString();
  atomicWriteText(credentialsPath(env), JSON.stringify(state, null, 2) + "\n", 0o600);
}

/** Create or merge the protected 0600 credential state from the environment. */
export function initializeCredentials(env: NodeJS.ProcessEnv): CredentialState | null {
  const existing = loadCredentialState(env);
  const incoming = entriesFromEnv(env);
  if (!existing && incoming.length === 0) return null;
  if (existing) {
    const seen = new Set(
      existing.credentials.map((entry) => `${entry.base_url}\0${entry.api_key}\0${entry.model_name}`),
    );
    let changed = false;
    for (const entry of incoming) {
      const key = `${entry.base_url}\0${entry.api_key}\0${entry.model_name}`;
      if (seen.has(key)) continue;
      seen.add(key);
      existing.credentials.push(entry);
      changed = true;
    }
    if (changed) saveCredentialState(env, existing);
    return existing;
  }
  const state: CredentialState = {
    version: 1,
    generation: 1,
    active_index: 0,
    credentials: incoming,
    tried: [],
    last_rotate_at: 0,
    rotations_hour: 0,
    hour_mark: Date.now(),
    updated_at: new Date().toISOString(),
  };
  saveCredentialState(env, state);
  appendRuntimeEvent(env, {
    type: "credentials_initialized",
    count: incoming.length,
    reason: "environment credentials moved to protected state",
  });
  return state;
}

export function loadOrCreateCredentials(env: NodeJS.ProcessEnv): CredentialState | null {
  return loadCredentialState(env) ?? initializeCredentials(env);
}

export function activeCredential(state: CredentialState): ModelCredentialEntry {
  const entry = state.credentials[state.active_index];
  if (!entry) throw new Error("active model credential is missing");
  return entry;
}

export function credentialSecretValues(state: CredentialState | null): string[] {
  if (!state) return [];
  return state.credentials
    .map((entry) => entry.api_key.trim())
    .filter(Boolean)
    .sort((left, right) => right.length - left.length);
}

export interface CredentialRotation {
  rotated: boolean;
  reason: string;
  generation: number;
  active: ModelCredentialEntry | null;
}

export function rotateCredential(
  env: NodeJS.ProcessEnv,
  options: {now?: number; force?: boolean} = {},
): CredentialRotation {
  const state = loadOrCreateCredentials(env);
  if (!state) return {rotated: false, reason: "uninitialized", generation: 0, active: null};
  if (state.credentials.length <= 1) {
    return {
      rotated: false,
      reason: "single-key",
      generation: state.generation,
      active: activeCredential(state),
    };
  }
  const now = options.now ?? Date.now();
  const cooldownMs = positiveInt(
    env.ARENA_MODEL_ROTATE_COOLDOWN_SECONDS,
    DEFAULT_ROTATE_COOLDOWN_SECONDS,
  ) * 1000;
  const maxPerHour = positiveInt(
    env.ARENA_MODEL_ROTATE_MAX_PER_HOUR,
    DEFAULT_ROTATE_MAX_PER_HOUR,
  );
  if (now - state.hour_mark > 3_600_000) {
    state.hour_mark = now;
    state.rotations_hour = 0;
  }
  if (!options.force && state.last_rotate_at > 0 && now - state.last_rotate_at < cooldownMs) {
    return {
      rotated: false,
      reason: "cooldown",
      generation: state.generation,
      active: activeCredential(state),
    };
  }
  if (!options.force && state.rotations_hour >= maxPerHour) {
    return {
      rotated: false,
      reason: "rotation-cap",
      generation: state.generation,
      active: activeCredential(state),
    };
  }
  state.tried = state.tried.filter((item) => now - item.ts < 3_600_000);
  const tried = new Set(state.tried.map((item) => item.hash));
  const active = activeCredential(state);
  const activeHash = keyHash(active.api_key);
  let nextIndex = -1;
  for (let offset = 1; offset < state.credentials.length; offset++) {
    const index = (state.active_index + offset) % state.credentials.length;
    const candidate = state.credentials[index];
    if (!candidate) continue;
    const hash = keyHash(candidate.api_key);
    if (hash === activeHash || tried.has(hash)) continue;
    nextIndex = index;
    break;
  }
  if (nextIndex < 0) {
    return {
      rotated: false,
      reason: "no-candidate",
      generation: state.generation,
      active,
    };
  }
  state.tried.push({hash: activeHash, ts: now});
  state.active_index = nextIndex;
  state.last_rotate_at = now;
  state.rotations_hour += 1;
  state.generation += 1;
  saveCredentialState(env, state);
  const next = activeCredential(state);
  appendRuntimeEvent(env, {
    type: "credential_rotated",
    kind: "key_rotation",
    count: state.generation,
    reason: "protected credential pool rotation",
  });
  return {rotated: true, reason: "rotated", generation: state.generation, active: next};
}

export function credentialStatus(env: NodeJS.ProcessEnv): PublicCredentialStatus {
  const state = loadCredentialState(env);
  if (!state) {
    return {
      initialized: false,
      generation: 0,
      active: null,
      pool_size: 0,
      tried_count: 0,
      rotations_hour: 0,
      can_rotate: false,
      updated_at: new Date().toISOString(),
    };
  }
  const active = activeCredential(state);
  const cooldownMs = positiveInt(
    env.ARENA_MODEL_ROTATE_COOLDOWN_SECONDS,
    DEFAULT_ROTATE_COOLDOWN_SECONDS,
  ) * 1000;
  const maxPerHour = positiveInt(
    env.ARENA_MODEL_ROTATE_MAX_PER_HOUR,
    DEFAULT_ROTATE_MAX_PER_HOUR,
  );
  const now = Date.now();
  const cooldownReady = state.last_rotate_at === 0 || now - state.last_rotate_at >= cooldownMs;
  return {
    initialized: true,
    generation: state.generation,
    active: {base_url: active.base_url, model_name: active.model_name},
    pool_size: state.credentials.length,
    tried_count: state.tried.length,
    rotations_hour: state.rotations_hour,
    can_rotate: state.credentials.length > 1 && cooldownReady && state.rotations_hour < maxPerHour,
    updated_at: state.updated_at,
  };
}

/** Point Pi's models.json at the local credential proxy without writing any key. */
export function writeModelConfig(env: NodeJS.ProcessEnv, proxyBaseUrl: string): boolean {
  const agentDir = (env.PI_CODING_AGENT_DIR ?? "/work/pi-agent").trim();
  if (!agentDir) return false;
  const path = join(agentDir, "models.json");
  if (!existsSync(path)) return false;
  let config: Record<string, unknown>;
  try {
    const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return false;
    config = raw as Record<string, unknown>;
  } catch {
    return false;
  }
  const providers = config["providers"];
  if (typeof providers !== "object" || providers === null || Array.isArray(providers)) {
    return false;
  }
  const arena = (providers as Record<string, unknown>)["arena"];
  if (typeof arena !== "object" || arena === null || Array.isArray(arena)) return false;
  const provider = arena as Record<string, unknown>;
  provider["baseUrl"] = proxyBaseUrl;
  if (provider["apiKey"] !== undefined) {
    // Keep the configured env placeholder (${MODEL_API_KEY}); workers receive
    // only MODEL_PROXY_PLACEHOLDER, never the real upstream key.
  } else {
    provider["apiKey"] = "${MODEL_API_KEY}";
  }
  const temporary = `${path}.${randomUUID().replaceAll("-", "")}.tmp`;
  try {
    writeFileSync(temporary, JSON.stringify(config, null, 2) + "\n", {
      encoding: "utf8",
      mode: 0o640,
    });
    chmodSync(temporary, 0o640);
    renameSync(temporary, path);
    chmodSync(path, 0o640);
    return true;
  } catch {
    try {
      unlinkSync(temporary);
    } catch {
      // Already renamed or never written.
    }
    return false;
  }
}

export {notesDir};
