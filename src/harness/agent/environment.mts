import {agentError, joinPath} from "./util.mts";

export const AGENT_EVENT_FILE = "agent.events.jsonl";
export const SHARED_FINDINGS_CONTAINER_DIR = "/run/harness-shared";
export const SHARED_FINDINGS_CONTAINER_FILE = `${SHARED_FINDINGS_CONTAINER_DIR}/shared-findings.md`;

export interface TaskEnvironmentInput {
  task_id: string;
  objective: string;
  task_dir: string;
  run_dir: string;
  environment_project: string | null;
  seed: number;
  network_profile: string;
  knowledge_dirs: readonly string[];
  shared_findings_file: string | null;
}

export function taskEnvironment(input: TaskEnvironmentInput): Record<string, string> {
  const runRoot = input.run_dir;
  const environment: Record<string, string> = {
    HARNESS_TASK_ID: input.task_id,
    HARNESS_TASK_DIR: input.task_dir,
    HARNESS_RUN_DIR: runRoot,
    HARNESS_OBJECTIVE: input.objective,
    HARNESS_ENV_PROJECT: input.environment_project ?? "",
    HARNESS_EVENT_FILE: joinPath(runRoot, AGENT_EVENT_FILE),
    HARNESS_WORLD_INBOX: joinPath(runRoot, "world.inbox.jsonl"),
    HARNESS_WORLD_CONTEXT: joinPath(runRoot, "world.context.txt"),
    HARNESS_SUBMISSION_INBOX: joinPath(runRoot, "submission.inbox.jsonl"),
    HARNESS_FEEDBACK_FILE: joinPath(runRoot, "agent.feedback.jsonl"),
    HARNESS_SUMMARY_FILE: joinPath(runRoot, "agent.summary.md"),
    HARNESS_PROGRESS_FILE: joinPath(runRoot, "progress.json"),
    HARNESS_NOTES_DIR: joinPath(runRoot, "notes"),
    HARNESS_KNOWLEDGE_DIRS: input.knowledge_dirs.join(":"),
    HARNESS_NETWORK_PROFILE: input.network_profile,
    HARNESS_SEED: String(input.seed),
  };
  if (input.shared_findings_file) {
    environment["HARNESS_SHARED_FINDINGS"] = input.shared_findings_file;
  }
  return environment;
}

export function gatewayEnvironment(
  gatewayUrl: string,
  gatewayToken: string,
): Record<string, string> {
  return {
    HARNESS_GATEWAY_URL: gatewayUrl,
    HARNESS_GATEWAY_TOKEN: gatewayToken,
    OPENAI_BASE_URL: `${gatewayUrl}/v1`,
    OPENAI_API_KEY: gatewayToken,
  };
}

export function passthroughEnvironment(
  keys: readonly string[],
  available: Record<string, string>,
): Record<string, string> {
  const environment: Record<string, string> = {};
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(available, key)) {
      throw agentError(`requested Pi environment variable is missing: ${key}`);
    }
    const value = available[key];
    if (value === undefined) {
      throw agentError(`requested Pi environment variable is missing: ${key}`);
    }
    environment[key] = value;
  }
  return environment;
}
