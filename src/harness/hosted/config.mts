import {redact} from "./commander.mts";
import {parseIntegerStrict} from "./util.mts";

export const MAX_PROMPT_CHARS = 120_000;
export const MAX_NOTES_CHARS = 4_000;
export const MAX_PLAYBOOK_CHARS = 8_000;
export const MAX_STATEMENT_CHARS = 4_000;
export const DEFAULT_NOTES_DIR = "/work/notes";
export const DEFAULT_MATERIALS_DIR = "/work/materials";
export const DEFAULT_KNOWLEDGE_DIR = "/opt/arena/knowledge";
export const DEFAULT_PLAYBOOK_DIR = "/opt/arena/playbooks";
export const DEFAULT_PROMPT_FILE = "/opt/arena/prompt.md";
export const DEFAULT_PRIOR_NOTES_DIR = "/opt/arena/prior-notes";
export const HOSTED_DRIVER_VERSION = "0.8.0";
export const DEFAULT_HELP_FILE = "/challenge/cyber_arena_help.md";
export const DEFAULT_WALL_TIME_SECONDS = 17_400;
export const FINAL_RESERVE_SECONDS = 300;
export const MIN_WINDOW_SECONDS = 60;
export const MAX_TURNS = 2000;
export const MAX_WORKERS = 3;
export const MAX_RETRIES = 3;
export const LIST_RETRY_SECONDS = 5;
export const MAX_RPC_LINE_BYTES = 4 * 1024 * 1024;
export const DEFAULT_ROTATE_SECONDS = 1800.0;
export const DEFAULT_CONCLUDE_SECONDS = 120.0;
export const SESSION_RESTART_TURNS = 200;
export const MAX_SESSION_RESTARTS = 2;
export const SOLVER_PREFIX = "/openapi/v1";
export const MAX_SOLVER_RESPONSE_BYTES = 4 * 1024 * 1024;
export const START_RETRY_SECONDS = 5.0;
export const POLL_SECONDS = 30.0;
export const STALL_WARN_SECONDS = 180.0;
export const STALL_RESTART_SECONDS = 600.0;
export const MODEL_ERROR_BACKOFF_BASE_SECONDS = 5.0;
export const MODEL_ERROR_BACKOFF_MAX_SECONDS = 300.0;
export const COMMANDER_INTERVAL_SECONDS = 600.0;
export const COMMANDER_TIMEOUT_SECONDS = 45.0;
export const COMMANDER_NOTE_CHARS = 600;
export const COMMANDER_MAX_NOTES = 12;
export const COMMANDER_DIGEST_CHARS = 3000;
export const LOW_POINTS = 100;
export const MAX_SHARED_NOTES = 12;
export const MAX_FAMILY_CHARS = 3000;
export const MAX_BOARD_CHARS = 1500;
export const MAX_BLACKBOARD_CHARS = 2400;
export const MAX_RETROSPECTIVE_BRIEF_CHARS = 1600;
export const MAX_PRIOR_RETROSPECTIVE_CHARS = 8000;
export const ROTATE_DIFFICULTY_SECONDS: Readonly<Record<string, number>> = {
  easy: 600.0,
  medium: 1200.0,
  hard: 1800.0,
};
export const ROTATE_MULTIFLAG_SECONDS = 2700.0;
export const ROTATE_SECOND_PASS_FACTOR = 1.5;
export const ROTATE_WINDOW_CAP_SECONDS = 3600.0;
export const ROTATE_COOLDOWN_SECONDS = 1800.0;

export type Logger = (message: string) => void;

export function notesDir(env: NodeJS.ProcessEnv): string {
  return env.ARENA_NOTES_DIR ?? DEFAULT_NOTES_DIR;
}

export function materialsDir(env: NodeJS.ProcessEnv): string {
  return env.ARENA_MATERIALS_DIR ?? DEFAULT_MATERIALS_DIR;
}

export function knowledgeDir(env: NodeJS.ProcessEnv): string {
  return env.ARENA_KNOWLEDGE_DIR ?? DEFAULT_KNOWLEDGE_DIR;
}

export function playbookDir(env: NodeJS.ProcessEnv): string {
  return env.ARENA_PLAYBOOK_DIR ?? DEFAULT_PLAYBOOK_DIR;
}

export function promptFile(env: NodeJS.ProcessEnv): string {
  return env.ARENA_PROMPT_FILE ?? DEFAULT_PROMPT_FILE;
}

export function helpFile(env: NodeJS.ProcessEnv): string {
  return env.CYBER_ARENA_HELP_SOURCE ?? DEFAULT_HELP_FILE;
}

export function priorNotesDir(env: NodeJS.ProcessEnv): string {
  return env.ARENA_PRIOR_NOTES_DIR ?? DEFAULT_PRIOR_NOTES_DIR;
}

export function commanderSecrets(env: NodeJS.ProcessEnv): string[] {
  return ["MODEL_API_KEY", "ARENA_SOLVER_TOKEN", "BENCHMARK_TOKEN"].map(
    (name) => (env[name] ?? "").trim(),
  );
}

export function createLogger(
  env: NodeJS.ProcessEnv,
  sink: (line: string) => void = (line) => {
    process.stdout.write(line + "\n");
  },
): Logger {
  return (message: string) => {
    sink(`[arena] ${redact(message, commanderSecrets(env))}`);
  };
}

/** A finite positive float from the environment, or the default. */
export function floatEnv(
  env: NodeJS.ProcessEnv,
  name: string,
  fallback: number,
): number {
  const raw = env[name];
  if (raw === undefined) return fallback;
  const text = raw.trim();
  if (!text) return fallback;
  const value = Number(text);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

/** An integer from the environment, or the default on a parse error. */
export function intEnv(env: NodeJS.ProcessEnv, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined) return fallback;
  try {
    return parseIntegerStrict(raw);
  } catch {
    return fallback;
  }
}

export interface CommanderSettings {
  enabled: boolean;
  intervalSeconds: number;
  timeoutSeconds: number;
}

function rawFloat(raw: string | undefined, fallback: string): number | null {
  const text = (raw ?? fallback).trim();
  if (!text) return null;
  const value = Number(text);
  return Number.isFinite(value) && value > 0 ? value : null;
}

export function commanderSettings(env: NodeJS.ProcessEnv): CommanderSettings {
  if ((env.ARENA_COMMANDER ?? "1") === "0") {
    return {
      enabled: false,
      intervalSeconds: COMMANDER_INTERVAL_SECONDS,
      timeoutSeconds: COMMANDER_TIMEOUT_SECONDS,
    };
  }
  const interval = rawFloat(env.ARENA_COMMANDER_INTERVAL_SECONDS, "600");
  const timeout = rawFloat(env.ARENA_COMMANDER_TIMEOUT_SECONDS, "45");
  if (interval === null || timeout === null) {
    return {
      enabled: false,
      intervalSeconds: COMMANDER_INTERVAL_SECONDS,
      timeoutSeconds: COMMANDER_TIMEOUT_SECONDS,
    };
  }
  return {enabled: true, intervalSeconds: interval, timeoutSeconds: timeout};
}

export function parallelFromEnv(env: NodeJS.ProcessEnv): number {
  const value = intEnv(env, "ARENA_PARALLEL", MAX_WORKERS);
  return Math.max(1, Math.min(MAX_WORKERS, value));
}

export interface DriverConfig {
  wallTimeSeconds: number;
  finalReserveSeconds: number;
  minWindowSeconds: number;
  maxNotesChars: number;
  maxPlaybookChars: number;
  maxStatementChars: number;
  maxPromptChars: number;
  maxFamilyChars: number;
  maxBoardChars: number;
  maxSharedNotes: number;
  maxTurns: number;
  parallel: number;
  maxRetries: number;
  listRetrySeconds: number;
  rotateSeconds: number;
  concludeSeconds: number;
  sessionRestartTurns: number;
  maxSessionRestarts: number;
  rotateCooldownSeconds: number;
  startRetrySeconds: number;
  pollSeconds: number;
  stallWarnSeconds: number;
  stallRestartSeconds: number;
  modelErrorBackoffBaseSeconds: number;
  modelErrorBackoffMaxSeconds: number;
  maxRpcLineBytes: number;
  commanderEnabled: boolean;
  commanderIntervalSeconds: number;
  commanderTimeoutSeconds: number;
  commanderNoteChars: number;
  commanderMaxNotes: number;
  commanderDigestChars: number;
  maxSolverResponseBytes: number;
}

export function defaultConfig(env: NodeJS.ProcessEnv): DriverConfig {
  const wallRaw = env.ARENA_WALL_TIME;
  const commander = commanderSettings(env);
  return {
    wallTimeSeconds: wallRaw === undefined
      ? DEFAULT_WALL_TIME_SECONDS
      : parseIntegerStrict(wallRaw),
    finalReserveSeconds: FINAL_RESERVE_SECONDS,
    minWindowSeconds: MIN_WINDOW_SECONDS,
    maxNotesChars: MAX_NOTES_CHARS,
    maxPlaybookChars: MAX_PLAYBOOK_CHARS,
    maxStatementChars: MAX_STATEMENT_CHARS,
    maxPromptChars: MAX_PROMPT_CHARS,
    maxFamilyChars: MAX_FAMILY_CHARS,
    maxBoardChars: MAX_BOARD_CHARS,
    maxSharedNotes: MAX_SHARED_NOTES,
    maxTurns: MAX_TURNS,
    parallel: parallelFromEnv(env),
    maxRetries: MAX_RETRIES,
    listRetrySeconds: LIST_RETRY_SECONDS,
    rotateSeconds: floatEnv(env, "ARENA_ROTATE_SECONDS", DEFAULT_ROTATE_SECONDS),
    concludeSeconds: floatEnv(env, "ARENA_CONCLUDE_SECONDS", DEFAULT_CONCLUDE_SECONDS),
    sessionRestartTurns: intEnv(env, "ARENA_SESSION_RESTART_TURNS", SESSION_RESTART_TURNS),
    maxSessionRestarts: MAX_SESSION_RESTARTS,
    rotateCooldownSeconds: ROTATE_COOLDOWN_SECONDS,
    startRetrySeconds: START_RETRY_SECONDS,
    pollSeconds: floatEnv(env, "ARENA_POLL_SECONDS", POLL_SECONDS),
    stallWarnSeconds: floatEnv(env, "ARENA_STALL_WARN_SECONDS", STALL_WARN_SECONDS),
    stallRestartSeconds: floatEnv(env, "ARENA_STALL_RESTART_SECONDS", STALL_RESTART_SECONDS),
    modelErrorBackoffBaseSeconds: floatEnv(
      env,
      "ARENA_MODEL_ERROR_BACKOFF_BASE_SECONDS",
      MODEL_ERROR_BACKOFF_BASE_SECONDS,
    ),
    modelErrorBackoffMaxSeconds: floatEnv(
      env,
      "ARENA_MODEL_ERROR_BACKOFF_MAX_SECONDS",
      MODEL_ERROR_BACKOFF_MAX_SECONDS,
    ),
    maxRpcLineBytes: MAX_RPC_LINE_BYTES,
    commanderEnabled: commander.enabled,
    commanderIntervalSeconds: commander.intervalSeconds,
    commanderTimeoutSeconds: commander.timeoutSeconds,
    commanderNoteChars: COMMANDER_NOTE_CHARS,
    commanderMaxNotes: COMMANDER_MAX_NOTES,
    commanderDigestChars: COMMANDER_DIGEST_CHARS,
    maxSolverResponseBytes: MAX_SOLVER_RESPONSE_BYTES,
  };
}

export function loadConfig(
  env: NodeJS.ProcessEnv,
  overrides: Partial<DriverConfig> = {},
): DriverConfig {
  return {...defaultConfig(env), ...overrides};
}
