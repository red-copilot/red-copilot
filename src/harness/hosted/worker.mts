import {spawn} from "node:child_process";
import type {ChildProcess} from "node:child_process";
import {randomUUID} from "node:crypto";
import {
  createLogger,
  MAX_RPC_LINE_BYTES,
  MAX_SESSION_RESTARTS,
  SESSION_RESTART_TURNS,
} from "./config.mts";
import type {Logger} from "./config.mts";
import {concludePrompt} from "./prompts.mts";
import {codeOf, correctCount} from "./solver.mts";
import {
  errorName,
  isSystemError,
  monotonicSeconds,
  requiredEnv,
  systemError,
} from "./util.mts";
import type {Entry} from "./util.mts";

export const BASE_TOOLS = "read,bash,edit,write";
export {SESSION_RESTART_TURNS};
const THINKING_LEVELS: ReadonlySet<string> = new Set([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);

export type RpcCommand =
  | {id: string; type: "prompt"; message: string}
  | {id: string; type: "steer"; message: string}
  | {id: string; type: "abort"}
  | {id: string; type: "set_steering_mode"; mode: "all"};

function newId(prefix: string): string {
  return `${prefix}-${randomUUID().replaceAll("-", "")}`;
}

export function promptCommand(message: string): RpcCommand {
  return {id: newId("arena"), type: "prompt", message};
}

export function steerCommand(message: string): RpcCommand {
  return {id: newId("arena-steer"), type: "steer", message};
}

export function abortCommand(): RpcCommand {
  return {id: newId("arena-abort"), type: "abort"};
}

export function steeringModeCommand(): RpcCommand {
  return {id: newId("arena-steering"), type: "set_steering_mode", mode: "all"};
}

export function serializeCommand(command: RpcCommand): string {
  return JSON.stringify(command) + "\n";
}

/**
 * Build the ``pi --mode rpc`` command line.
 *
 * When the entrypoint brought up the VShell MCP bridge (ARENA_MCP_READY=1),
 * MCP stays enabled and the deferred ``mcp__vshell__*`` tools join the
 * allowlist next to ``tool_search``; otherwise MCP is disabled entirely.
 */
export function piArgs(env: NodeJS.ProcessEnv = process.env): string[] {
  const model = requiredEnv(env, "MODEL_NAME");
  const args = [
    env.PI_BINARY ?? "pi",
    "--mode",
    "rpc",
    "--provider",
    "arena",
    "--model",
    model,
    "--no-approve",
    "--no-context-files",
    "--no-skills",
    "--no-prompt-templates",
    "--no-themes",
    "--offline",
  ];
  if (env.ARENA_MCP_READY === "1") {
    args.push("--tools", `${BASE_TOOLS},tool_search,mcp__vshell__*`);
  } else {
    args.push("--no-mcp", "--tools", BASE_TOOLS);
  }
  const thinking = (env.ARENA_THINKING || env.PI_THINKING || "").trim();
  if (THINKING_LEVELS.has(thinking)) args.push("--thinking", thinking);
  return args;
}

export function splitLines(buffer: Buffer): [Buffer[], Buffer] {
  if (buffer.indexOf(10) === -1) return [[], buffer];
  const lines: Buffer[] = [];
  let start = 0;
  let index = buffer.indexOf(10, start);
  while (index !== -1) {
    lines.push(buffer.subarray(start, index));
    start = index + 1;
    index = buffer.indexOf(10, start);
  }
  return [lines, buffer.subarray(start)];
}

/**
 * JSONL framing splits on LF only, and a partial line must survive across
 * reads; an over-long line is discarded whole rather than parsed in pieces.
 */
export class PiLineBuffer {
  buffer: Buffer = Buffer.alloc(0);
  discardPartial = false;
  readonly maxLineBytes: number;

  constructor(maxLineBytes: number = MAX_RPC_LINE_BYTES) {
    this.maxLineBytes = maxLineBytes;
  }

  consume(data: Buffer): Buffer[] {
    if (this.discardPartial) {
      const boundary = data.indexOf(10);
      if (boundary === -1) return [];
      data = data.subarray(boundary + 1);
      this.discardPartial = false;
    }
    const [lines, rest] = splitLines(Buffer.concat([this.buffer, data]));
    this.buffer = rest;
    if (this.buffer.length > this.maxLineBytes) {
      this.buffer = Buffer.alloc(0);
      this.discardPartial = true;
    }
    return lines.filter((line) => line.length <= this.maxLineBytes);
  }
}

export interface WorkerAgent {
  prompt(message: string): void;
  steer(message: string): void;
  close(): Promise<void> | void;
}

export interface PiRpcOptions {
  env?: NodeJS.ProcessEnv;
  log?: Logger;
  onActivity?: () => void;
  args?: string[];
  uid?: number;
  gid?: number;
}

/** Minimal long-lived ``pi --mode rpc`` client. */
export class PiRpc implements WorkerAgent {
  readonly slot: number;
  readonly child: ChildProcess;
  onActivity: (() => void) | undefined;
  private readonly lineBuffer: PiLineBuffer;
  private lines: Buffer[] = [];
  private readonly log: Logger;
  private readonly exitPromise: Promise<void>;
  private exitResolver!: () => void;
  private exited = false;
  private stdinFailed = false;
  private readonly startup: Promise<void>;

  static async launch(slot: number, options: PiRpcOptions = {}): Promise<PiRpc> {
    const env = options.env ?? process.env;
    const args = options.args ?? piArgs(env);
    const rpc = new PiRpc(slot, args, options);
    try {
      await rpc.startup;
    } catch (error) {
      rpc.disposeStreams();
      throw error;
    }
    return rpc;
  }

  private constructor(slot: number, args: string[], options: PiRpcOptions) {
    const env = options.env ?? process.env;
    this.slot = slot;
    this.log = options.log ?? createLogger(env);
    this.onActivity = options.onActivity;
    this.lineBuffer = new PiLineBuffer(MAX_RPC_LINE_BYTES);
    const command = args[0];
    if (!command) throw systemError("empty pi command", "EINVAL");
    // `options.env` is the complete, already-scrubbed environment from the
    // driver. Never merge the parent process environment back in: that would
    // restore MODEL_API_KEY and other variables workerProcessEnv removed.
    const childEnv: NodeJS.ProcessEnv = options.env ?? process.env;
    const spawnOptions: {
      stdio: ["pipe", "pipe", "ignore"];
      detached: boolean;
      env: NodeJS.ProcessEnv;
      uid?: number;
      gid?: number;
    } = {
      stdio: ["pipe", "pipe", "ignore"],
      detached: true,
      env: childEnv,
    };
    if (options.uid !== undefined) spawnOptions.uid = options.uid;
    if (options.gid !== undefined) spawnOptions.gid = options.gid;
    this.child = spawn(command, args.slice(1), spawnOptions);
    this.exitPromise = new Promise<void>((resolve) => {
      this.exitResolver = resolve;
    });
    this.child.once("exit", () => {
      this.exited = true;
      this.exitResolver();
      this.onActivity?.();
    });
    this.child.on("error", () => {
      this.exited = true;
      this.exitResolver();
      this.onActivity?.();
    });
    this.startup = new Promise<void>((resolve, reject) => {
      let settled = false;
      this.child.once("spawn", () => {
        if (!settled) {
          settled = true;
          resolve();
        }
      });
      this.child.on("error", (error: Error) => {
        if (!settled) {
          settled = true;
          reject(error);
        }
      });
    });
    if (this.child.stdin) {
      this.child.stdin.on("error", () => {
        this.stdinFailed = true;
      });
      this.child.stdin.on("close", () => {
        this.stdinFailed = true;
      });
    }
    if (this.child.stdout) {
      this.child.stdout.on("error", () => {
        // The exit event drives worker recovery.
      });
      this.child.stdout.on("data", (chunk: Buffer) => {
        const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
        const lines = this.lineBuffer.consume(data);
        if (lines.length > 0) this.lines.push(...lines);
        this.onActivity?.();
      });
    }
  }

  send(command: RpcCommand): void {
    const stdin = this.child.stdin;
    if (!stdin || stdin.destroyed || this.stdinFailed || this.poll() !== null) {
      throw systemError("worker stdin closed", "EPIPE");
    }
    try {
      stdin.write(serializeCommand(command));
    } catch (error) {
      if (isSystemError(error)) throw error;
      throw systemError("worker stdin write failed", "EPIPE");
    }
  }

  prompt(message: string): void {
    this.send(promptCommand(message));
  }

  steer(message: string): void {
    this.send(steerCommand(message));
  }

  abort(): void {
    this.send(abortCommand());
  }

  readAvailable(): Buffer[] {
    const lines = this.lines;
    this.lines = [];
    return lines;
  }

  poll(): number | null {
    if (this.exited || this.child.exitCode !== null || this.child.signalCode !== null) {
      return this.child.exitCode ?? 0;
    }
    return null;
  }

  private killGroup(signal: NodeJS.Signals): void {
    const pid = this.child.pid;
    if (pid === undefined) return;
    try {
      process.kill(-pid, signal);
    } catch {
      // The process group is already gone.
    }
  }

  private waitExit(milliseconds: number): Promise<boolean> {
    if (this.exited) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const finish = (value: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      };
      const timer = setTimeout(() => finish(false), milliseconds);
      this.exitPromise.then(() => finish(true));
    });
  }

  private disposeStreams(): void {
    try { this.child.stdin?.destroy(); } catch { /* already closed */ }
    try { this.child.stdout?.destroy(); } catch { /* already closed */ }
  }

  async close(): Promise<void> {
    try {
      if (this.poll() !== null) return;
      this.killGroup("SIGTERM");
      const exited = await this.waitExit(20_000);
      if (!exited) {
        this.killGroup("SIGKILL");
        const killed = await this.waitExit(2000);
        if (!killed) this.log(`worker ${this.slot} still running after kill`);
      }
    } finally {
      this.disposeStreams();
    }
  }
}

export type HandoffAction = "rotate" | "restart" | "solved";

export class Worker<A extends WorkerAgent = PiRpc> {
  slot: number;
  entry: Entry;
  code: string;
  agent: A;
  turns = 0;
  sessionTurns = 0;
  sessionRestarts = 0;
  lastEvent: number;
  lastChange: number;
  lastProgressTurn = 0;
  lastCorrect: number;
  warned = false;
  settled = false;
  pending: HandoffAction | null = null;
  pendingDeadline = 0.0;
  retryAt: number | null = null;
  modelErrorAttempt = 0;
  lastTurnError = false;

  constructor(slot: number, entry: Entry, agent: A) {
    this.slot = slot;
    this.entry = entry;
    this.code = codeOf(entry);
    this.agent = agent;
    const now = monotonicSeconds();
    this.lastEvent = now;
    this.lastChange = now;
    // The turn at which the platform last confirmed a new flag; a long
    // silent stretch resets the context without dropping the challenge.
    this.lastProgressTurn = 0;
    this.lastCorrect = correctCount(entry);
  }

  resetSession(agent: A): void {
    this.agent = agent;
    this.sessionTurns = 0;
    this.lastProgressTurn = this.turns;
    this.pending = null;
    this.pendingDeadline = 0.0;
    this.settled = false;
    this.retryAt = null;
    this.modelErrorAttempt = 0;
    this.lastTurnError = false;
  }
}

export interface HandoffOptions {
  queuePresent: boolean;
  rotateAt: number;
  restartTurns?: number;
  maxSessionRestarts?: number;
}

/** Decide whether a worker needs a handoff, without side effects. */
export function handoffAction<A extends WorkerAgent>(
  worker: Worker<A>,
  now: number,
  options: HandoffOptions,
): "rotate" | "restart" | null {
  if (worker.pending !== null) return null;
  if (options.queuePresent && now - worker.lastChange >= options.rotateAt) {
    return "rotate";
  }
  const restartTurns = options.restartTurns ?? SESSION_RESTART_TURNS;
  const maxRestarts = options.maxSessionRestarts ?? MAX_SESSION_RESTARTS;
  if (
    restartTurns > 0 &&
    worker.turns - worker.lastProgressTurn >= restartTurns &&
    worker.sessionRestarts < maxRestarts
  ) {
    return "restart";
  }
  return null;
}

/** True only after the conclude grace period, never before a settle. */
export function handoffExpired<A extends WorkerAgent>(
  worker: Worker<A>,
  now: number,
): boolean {
  return worker.pending !== null && now >= worker.pendingDeadline;
}

export interface BeginHandoffOptions {
  env: NodeJS.ProcessEnv;
  log: Logger;
}

/** Ask the live turn to submit and write its note before reclaiming it. */
export function beginHandoff<A extends WorkerAgent>(
  worker: Worker<A>,
  action: HandoffAction,
  now: number,
  concludeSeconds: number,
  options: BeginHandoffOptions,
): void {
  worker.pending = action;
  worker.pendingDeadline = now + concludeSeconds;
  worker.retryAt = null;
  const message = concludePrompt(worker.code, {
    keepEnvironment: action === "restart",
    env: options.env,
  });
  try {
    if (worker.settled) {
      worker.agent.prompt(message);
      worker.settled = false;
    } else {
      worker.agent.steer(message);
    }
  } catch (error) {
    if (!isSystemError(error)) throw error;
    options.log(`worker ${worker.slot} conclude steer failed: ${errorName(error)}`);
    worker.pendingDeadline = now;
  }
  options.log(
    `worker ${worker.slot} concluding (${action}) on ${worker.code}; ` +
      `grace ${Math.trunc(concludeSeconds)}s`,
  );
}
