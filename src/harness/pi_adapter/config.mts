import {Buffer} from "node:buffer";
import type {Fields} from "./util.mts";
import {AgentError, pythonRstrip, pyTruthy} from "./util.mts";

export const MAX_SYSTEM_PROMPT_BYTES = 64 * 1024;
export const SESSION_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

export const WORLD_PROTOCOL =
  "\n\nHarness solver protocol:\n" +
  "Read $HARNESS_WORLD_CONTEXT and $HARNESS_PROGRESS_FILE before acting. " +
  "Use $HARNESS_EVENT_FILE for typed solver events; do not hand-write WorldSubmission. " +
  "Before a meaningful action append action.intent with data containing description, " +
  "optional tool/subgoal_id/skill_id, expected_observations, success_conditions, and " +
  "optional replan_conditions. When you learn durable semantic state append world.observe " +
  "with data {type, summary, content, confidence}; use world.hypothesis, " +
  "world.capability, world.artifact, or world.failure for those kinds. " +
  "Harness validates typed events and writes canonical World state. " +
  "Your observations and confirmed_fact fields are claims until independent evidence " +
  "verifies them; a successful tool exit does not prove the objective is complete. " +
  "Never write world.db, world.events.jsonl, world.snapshot.json, or progress.json. " +
  "Benchmark submissions are interactive: after appending a candidate to " +
  "$HARNESS_SUBMISSION_INBOX, keep the process alive and read new records from " +
  "$HARNESS_FEEDBACK_FILE before deciding the next action. A rejected candidate is " +
  "evidence to revise the current hypothesis or path; do not resubmit the same value. " +
  "When feedback contradicts the current hypothesis, reread $HARNESS_WORLD_CONTEXT " +
  "and $HARNESS_PROGRESS_FILE and revise the next action. " +
  "Token, model-call, tool-call, cost and wall-clock budgets are hard limits; stay within them. " +
  "When Harness sends solver.finalize, stop probing and write your report to " +
  "$HARNESS_SUMMARY_FILE: confirmed facts with their evidence, unconfirmed hypotheses, " +
  "what you tried and ruled out, and unfinished intents. " +
  "Treat Internet access as optional and non-essential; solve from benchmark targets " +
  "and local tools first.";

export interface PiConfig {
  binary: string;
  launcher_args: readonly string[];
  provider: string | null;
  model: string;
  thinking: string | null;
  tools: readonly string[];
  approve_project: boolean;
  context_files: boolean;
  extensions: boolean;
  harness_extension: boolean;
  skills: boolean;
  prompt_templates: boolean;
  themes: boolean;
  mcp: boolean;
  offline: boolean;
  extra_args: readonly string[];
}

export interface PiOptions {
  gatewayEnabled?: unknown;
  sessionId?: string | null;
}

export function buildPiArgs(config: PiConfig, options: PiOptions = {}): string[] {
  const args = [...config.launcher_args, "--mode", "rpc"];
  const sessionId = options.sessionId ?? null;
  if (sessionId !== null) {
    if (typeof sessionId !== "string" || !SESSION_ID_PATTERN.test(sessionId)) {
      throw new AgentError("invalid Pi session ID in recovery checkpoint");
    }
    args.push("--session", sessionId);
  }
  args.push(pyTruthy(config.approve_project) ? "--approve" : "--no-approve");
  const switches: Array<[unknown, string]> = [
    [config.context_files, "--no-context-files"],
    [pyTruthy(config.extensions) || pyTruthy(config.harness_extension), "--no-extensions"],
    [config.skills, "--no-skills"],
    [config.prompt_templates, "--no-prompt-templates"],
    [config.themes, "--no-themes"],
    [config.mcp, "--no-mcp"],
  ];
  for (const [enabled, flag] of switches) {
    if (!pyTruthy(enabled)) args.push(flag);
  }
  if (pyTruthy(config.offline)) args.push("--offline");
  if (Array.isArray(config.tools) && config.tools.length > 0) {
    args.push("--tools", config.tools.join(","));
  } else {
    args.push("--no-tools");
  }
  if (pyTruthy(options.gatewayEnabled)) {
    args.push("--provider", "harness", "--model", config.model);
  } else {
    if (pyTruthy(config.provider) && typeof config.provider === "string") {
      args.push("--provider", config.provider);
    }
    args.push("--model", config.model);
  }
  if (pyTruthy(config.thinking) && typeof config.thinking === "string") {
    args.push("--thinking", config.thinking);
  }
  args.push(...config.extra_args);
  if (config.extra_args.some((argument) => typeof argument === "string" && argument.startsWith("@"))) {
    throw new AgentError("Pi RPC mode does not accept @file prompt arguments");
  }
  return args;
}

export function buildPiCommand(config: PiConfig, options: PiOptions = {}): string[] {
  return [config.binary, ...buildPiArgs(config, options)];
}

export interface GatewayModelsInput {
  gatewayUrl: string;
  gatewayTokenPresent: boolean;
  model: string;
  thinking: string | null;
  contextWindowTokens: number | null;
}

export function gatewayModelsJson(input: GatewayModelsInput): string | null {
  if (!pyTruthy(input.gatewayUrl) || !pyTruthy(input.gatewayTokenPresent)) return null;
  const modelConfig: Fields = {
    id: input.model,
    reasoning: input.thinking !== null,
  };
  if (input.contextWindowTokens !== null) {
    modelConfig["contextWindow"] = input.contextWindowTokens;
  }
  const models = {
    providers: {
      harness: {
        baseUrl: `${input.gatewayUrl}/v1`,
        api: "openai-completions",
        apiKey: "$HARNESS_GATEWAY_TOKEN",
        models: [modelConfig],
      },
    },
  };
  return JSON.stringify(models, null, 2) + "\n";
}

export interface PromptInput {
  systemPrompt: string;
  objective: string;
  includeSolverProtocol: boolean;
}

export function buildPrompt(input: PromptInput): string {
  const protocol = pyTruthy(input.includeSolverProtocol) ? WORLD_PROTOCOL : "";
  return input.systemPrompt + input.objective + protocol;
}

export function systemPromptPrefix(text: string): string {
  if (Buffer.byteLength(text, "utf8") > MAX_SYSTEM_PROMPT_BYTES) {
    throw new AgentError("Pi system prompt file exceeds 64 KiB");
  }
  return pythonRstrip(text) + "\n\n";
}
