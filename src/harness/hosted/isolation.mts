import {MODEL_PROXY_PLACEHOLDER} from "./credentials.mts";

export interface SpawnIdentity {
  uid: number;
  gid: number;
}

export interface WorkerEnvOptions {
  challengeCode?: string | undefined;
  slot?: number | undefined;
  proxyUrl?: string | undefined;
}

function numericId(raw: string | undefined): number | null {
  const text = (raw ?? "").trim();
  if (!/^[0-9]+$/.test(text)) return null;
  const value = Number.parseInt(text, 10);
  return Number.isFinite(value) ? value : null;
}

/**
 * Resolve the unprivileged worker identity. Only a root driver may drop a Pi
 * worker to the configured ``arena`` uid/gid; non-root hosts keep their uid.
 */
export function workerSpawnIdentity(
  env: NodeJS.ProcessEnv,
  isRoot: boolean = typeof process.getuid === "function" && process.getuid() === 0,
): SpawnIdentity | null {
  if (!isRoot) return null;
  if ((env.ARENA_DROP_PRIVILEGES ?? "1").trim() === "0") return null;
  const uid = numericId(env.ARENA_WORKER_UID);
  if (uid === null || uid <= 0) return null;
  const gid = numericId(env.ARENA_WORKER_GID) ?? uid;
  if (gid <= 0) return null;
  return {uid, gid};
}

/**
 * Build the environment for one main Pi worker.
 *
 * Real model keys and key pools are stripped; when the local proxy is active
 * workers receive only its URL and a non-secret placeholder. Solver credentials
 * stay available to the main worker by design (attempt-scoped) and are scrubbed
 * again by the sub-agent helper.
 */
export function workerProcessEnv(
  env: NodeJS.ProcessEnv,
  options: WorkerEnvOptions = {},
): NodeJS.ProcessEnv {
  const filtered: NodeJS.ProcessEnv = {...env};
  for (const name of [
    "MODEL_API_KEY",
    "ARENA_MODEL_KEY_POOL",
    "MODEL_API_KEY_POOL",
    "ARENA_CREDENTIALS_FILE",
    "ARENA_STATE_DIR",
    "ARENA_SUBAGENT_ELEVATED",
    "ARENA_SUBAGENT_NO_ELEVATE",
    "ARENA_SUBAGENT_ENV_CLEAN",
    "ARENA_SUBAGENT_UID",
    "ARENA_SUBAGENT_GID",
    "ARENA_SUBAGENT_QUOTA_DIR",
    "ARENA_SUBAGENT_LOCK_DIR",
    "ARENA_SUBAGENT_REPORT_DIR",
    "ARENA_SUBAGENT_MAX",
    "ARENA_SUBAGENT_PER_PARENT",
    "ARENA_SUBAGENTS_PER_CHALLENGE",
    "ARENA_SUBAGENTS_MAX_TOTAL",
    "ARENA_SUBAGENT_WAIT_SECONDS",
    "ARENA_SUBAGENT_MAX_TIMEOUT_SECONDS",
    "ARENA_SUBAGENT_ROOT_WRAPPER",
    "ARENA_SUBAGENT_CONFIG",
    "ARENA_AGENT_BUNDLE",
  ]) {
    delete filtered[name];
  }
  if (options.proxyUrl) {
    filtered.MODEL_API_KEY = MODEL_PROXY_PLACEHOLDER;
    filtered.MODEL_BASE_URL = options.proxyUrl;
  }
  if (options.challengeCode) filtered.ARENA_CHALLENGE_CODE = options.challengeCode;
  if (options.slot !== undefined) filtered.ARENA_WORKER_SLOT = String(options.slot);
  return filtered;
}

/** Resolve the uid/gid of the unprivileged child user used by subagents. */
export function subagentIdentity(
  env: NodeJS.ProcessEnv,
  isRoot: boolean = typeof process.getuid === "function" && process.getuid() === 0,
): SpawnIdentity | null {
  if (!isRoot) return null;
  const rawUid = env.ARENA_SUBAGENT_UID ?? "65534";
  const rawGid = env.ARENA_SUBAGENT_GID ?? rawUid;
  const uid = numericId(rawUid);
  const gid = numericId(rawGid);
  if (uid === null || gid === null || uid <= 0 || gid <= 0) return null;
  return {uid, gid};
}
