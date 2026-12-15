import {createHash, randomUUID} from "node:crypto";
import type {Fields} from "./util.mts";
import {
  AgentError,
  codePointLength,
  codePointSlice,
  hasOwn,
  isRecord,
  pythonStr,
  pythonStrip,
  pyJsonStringify,
  pyTruthy,
} from "./util.mts";

export const RESUME_PROMPT_PREFIX =
  "Continue the existing Pi session for this Harness run. First read the current " +
  "world.context.txt and progress.json in the project workspace. Treat them as " +
  "the current Harness state, avoid repeating completed or interrupted actions, " +
  "and continue the objective using only new safe actions.\n\n";

export function containerName(resolvedPath: string): string {
  const digest = createHash("sha256").update(resolvedPath, "utf8").digest("hex").slice(0, 24);
  return `harness_pi_${digest}`;
}

export interface SessionInitInput {
  resolved_run_dir: string;
  gateway_usage_path: string | null;
  resume_gateway_event_offset: number;
  gateway_enabled: boolean;
}

export interface SessionInit {
  container_name: string;
  paths: Record<string, string>;
  gateway_usage_path: string | null;
  fields: Fields;
}

export function initializeSession(input: SessionInitInput): SessionInit {
  return {
    container_name: containerName(input.resolved_run_dir),
    paths: {
      event: "events.jsonl",
      agent_event: "agent.events.jsonl",
      feedback: "agent.feedback.jsonl",
      control: "agent.control.jsonl",
      raw: "agent.stdout.log",
      stderr: "agent.stderr.log",
    },
    gateway_usage_path: pyTruthy(input.gateway_usage_path)
      ? input.gateway_usage_path
      : null,
    fields: {
      _gateway_event_offset: input.resume_gateway_event_offset || 0,
      _prompt_sent: false,
      _events_consumed: false,
      _closed: false,
      _settled: false,
      _timed_out: false,
      _budget_exceeded: null,
      _telemetry_invalid: null,
      _event_offset: 0,
      _agent_event_offset: 0,
      _agent_event_remainder: "",
      _agent_event_line: 0,
      _feedback_offset: 0,
      _rpc_line: 0,
      _rpc_epoch: uuidHex(),
      _startup_records: [],
      _pi_session_id: null,
      _started: 0.0,
      _gateway_enabled: input.gateway_enabled,
    },
  };
}

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function uuidHex(): string {
  return randomUUID().replaceAll("-", "");
}

export function formatObservation(type: string, data: unknown): string {
  const payload = pyJsonStringify(data, {sortKeys: true});
  return `Harness feedback (${type}): ${payload}`;
}

export interface PendingObservation {
  type: string;
  data: unknown;
}

export function assembleInitialPrompt(input: {
  prompt: string;
  resume: boolean;
  pending: readonly PendingObservation[];
}): string {
  let prompt = input.resume ? RESUME_PROMPT_PREFIX + input.prompt : input.prompt;
  if (input.pending.length > 0) {
    const formatted = input.pending
      .map((item) => formatObservation(item.type, item.data))
      .join("\n");
    prompt += `\n\nHarness state before the first model turn:\n${formatted}`;
  }
  return prompt;
}

export function inspectDecision(input: {
  mode: string;
  returncode: number;
  stdout: string;
  stderr: string;
}): "remove" | "absent" | "keep" {
  if (input.returncode !== 0) {
    const lower = input.stderr.toLowerCase();
    if (lower.includes("no such object") || lower.includes("no such container")) {
      return "absent";
    }
    throw new AgentError(`cannot inspect prior Pi container: ${pythonStrip(input.stderr)}`);
  }
  const running = pythonStrip(input.stdout).toLowerCase();
  if (input.mode === "resume") {
    if (running === "true") {
      throw new AgentError(
        "prior Pi container is still running; stop it and reconcile any in-flight " +
        "action before resuming",
      );
    }
    return "remove";
  }
  if (input.mode === "clear") {
    if (running !== "true" && running !== "false") return "keep";
    return "remove";
  }
  throw new AgentError(`unknown container inspect mode: ${input.mode}`);
}

export interface StartPlanInput {
  container_name: string;
  network_profile: string;
  network: string;
  environment_network: string | null;
  gateway_enabled: boolean;
  gateway_url: string | null;
  gateway_token: string | null;
  enforced_primary: string | null;
  agent_id: string;
  image: string;
  runtime: string;
  model: string;
  provider: string | null;
  thinking: string | null;
  tools: unknown;
  environment_project: string | null;
  seed: number;
  resume_session_id: string | null;
  shared_findings_dir: string | null;
  resume_timeout: number;
  fresh_timeout: number;
}

export interface StartPlan {
  primary_network: string;
  gateway_url: string | null;
  host_gateway: boolean;
  trace_data: Fields;
  start_argv: string[];
  workspace_files: Array<[string, string]>;
  directories: string[];
  handshake: {timeout: number; required: boolean};
  container_command: Fields;
}

export function startPlan(input: StartPlanInput): StartPlan {
  if (
    input.gateway_enabled &&
    (input.network === "none" || input.network_profile === "offline")
  ) {
    throw new AgentError("Pi offline networking is incompatible with per-run Gateway");
  }
  let primary: string;
  let gatewayUrl = input.gateway_url;
  if (input.enforced_primary !== null) {
    primary = input.enforced_primary;
  } else if (input.network_profile === "offline") {
    primary = "none";
  } else if (input.network === "host") {
    primary = "host";
    if (input.gateway_enabled && gatewayUrl !== null) {
      gatewayUrl = gatewayUrl.replaceAll("host.docker.internal", "127.0.0.1");
    }
  } else if (input.network === "environment") {
    primary = input.environment_network !== null && input.environment_network !== ""
      ? input.environment_network
      : "bridge";
  } else {
    primary = "none";
  }
  const hostGateway = input.gateway_enabled && primary !== "host";
  const traceData: Fields = {
    agent_id: input.agent_id,
    type: "pi",
    execution: "docker",
    image: input.image,
    network: primary,
    target_network: input.environment_network,
    runtime: input.runtime,
    model: input.model,
    provider: input.gateway_enabled ? "harness" : input.provider,
    thinking: input.thinking,
    tools: input.tools,
    pi_protocol: "rpc",
  };
  const resumed = pyTruthy(input.resume_session_id);
  return {
    primary_network: primary,
    gateway_url: gatewayUrl,
    host_gateway: hostGateway,
    trace_data: traceData,
    start_argv: ["docker", "start", "-ai", input.container_name],
    workspace_files: [
      ["events.jsonl", "wb"],
      ["agent.stdout.log", "wb"],
      ["agent.stderr.log", "wb"],
      ["agent.feedback.jsonl", "ab"],
      ["agent.control.jsonl", "ab"],
    ],
    directories: ["pi-sessions", "home"],
    handshake: {
      timeout: resumed ? input.resume_timeout : input.fresh_timeout,
      required: resumed,
    },
    container_command: {
      container_name: input.container_name,
      network: primary,
      environment_project: input.environment_project,
      seed: input.seed,
      gateway_url: gatewayUrl,
      gateway_token: input.gateway_token,
      host_gateway: hostGateway,
      agent_session_id: input.resume_session_id,
      shared_findings_dir: input.shared_findings_dir,
    },
  };
}

const SESSION_ID_PATTERN = /^[A-Za-z0-9._-]{1,128}$/;

export function sessionIdentity(input: {
  line: string;
  requested_id: string | null;
}): string | null {
  let record: unknown;
  try {
    record = JSON.parse(input.line);
  } catch {
    return null;
  }
  if (!isRecord(record) || record["type"] !== "session") return null;
  const sessionId = record["id"];
  const match = typeof sessionId === "string" ? SESSION_ID_PATTERN.exec(sessionId) : null;
  if (match === null || match[0] !== sessionId) {
    throw new AgentError("Pi RPC reported an invalid session ID");
  }
  if (input.requested_id !== null && input.requested_id !== sessionId) {
    throw new AgentError("Pi RPC did not restore the requested session ID");
  }
  return sessionId;
}

function pythonTypeName(value: unknown): string {
  if (value === null || value === undefined) return "NoneType";
  if (typeof value === "boolean") return "bool";
  if (typeof value === "number") return Number.isInteger(value) ? "int" : "float";
  if (typeof value === "string") return "str";
  if (Array.isArray(value)) return "list";
  if (isRecord(value)) return "dict";
  return "object";
}

export interface RpcLineClassification {
  kind: "response" | "session" | "other";
  error: Fields | null;
  session_id: string | null;
}

export function classifyRpcLine(line: string): RpcLineClassification {
  let record: unknown;
  try {
    record = JSON.parse(line);
  } catch {
    return {kind: "other", error: null, session_id: null};
  }
  if (!isRecord(record)) return {kind: "other", error: null, session_id: null};
  if (record["type"] === "response") {
    if (record["success"] === false) {
      const commandId = record["id"];
      const hash = typeof commandId === "string" ? sha256Hex(commandId) : null;
      return {
        kind: "response",
        error: {
          source: "pi.rpc",
          command_id_sha256: hash,
          error_type: pythonTypeName(record["error"]),
          message: "Pi RPC command failed",
        },
        session_id: null,
      };
    }
    return {kind: "response", error: null, session_id: null};
  }
  if (record["type"] === "session") {
    const sessionId = record["id"];
    const valid = typeof sessionId === "string" &&
      codePointLength(sessionId) > 0 && codePointLength(sessionId) <= 256;
    return {kind: "session", error: null, session_id: valid ? sessionId : null};
  }
  return {kind: "other", error: null, session_id: null};
}

export interface LineEventsResult {
  session_id: string | null;
  events: Fields[];
}

export function lineEvents(input: {
  line: string;
  normalized: ReadonlyArray<readonly [string, unknown]>;
  rpc_epoch: string;
  rpc_line: number;
}): LineEventsResult {
  const classification = classifyRpcLine(input.line);
  if (classification.kind === "response") {
    if (classification.error === null) return {session_id: null, events: []};
    return {
      session_id: null,
      events: [
        {
          type: "agent.telemetry_error",
          data: classification.error,
          event_id: `pi-rpc:${input.rpc_epoch}:${input.rpc_line}:0`,
        },
      ],
    };
  }
  const events = input.normalized.map(([type, data], index) => ({
    type,
    data,
    event_id: `pi-rpc:${input.rpc_epoch}:${input.rpc_line}:${index}`,
  }));
  return {session_id: classification.session_id, events};
}

export function crashEvent(input: {
  returncode: number | null;
  rpc_epoch: string;
  rpc_line: number;
}): Fields {
  return {
    type: "agent.session.crashed",
    data: {returncode: input.returncode},
    event_id: `pi-rpc:${input.rpc_epoch}:${input.rpc_line}:crash`,
  };
}

export interface DeadlineInput {
  wall_time: number;
  grace_seconds: number;
  started: number;
  now: number;
  usage_remaining: number | null;
  usage_dimension: string | null;
}

export type DeadlineStop =
  | {kind: "usage"; dimension: string | null}
  | {kind: "wall"; trace_data: Fields};

export interface DeadlineDecision {
  remaining: number;
  stop: DeadlineStop | null;
}

export function deadlineDecision(input: DeadlineInput): DeadlineDecision {
  const hardDeadline = input.wall_time + input.grace_seconds;
  const wallRemaining = hardDeadline - (input.now - input.started);
  const values = [wallRemaining];
  if (input.usage_remaining !== null) values.push(input.usage_remaining);
  const remaining = Math.min(...values);
  if (remaining > 0) return {remaining, stop: null};
  if (input.usage_remaining !== null && input.usage_remaining <= wallRemaining) {
    return {remaining, stop: {kind: "usage", dimension: input.usage_dimension}};
  }
  return {
    remaining,
    stop: {
      kind: "wall",
      trace_data: {
        budget: "wall_time",
        limit: input.wall_time,
        grace_seconds: input.grace_seconds,
      },
    },
  };
}

export function initialCommands(input: {prompt: string}): Fields[] {
  return [
    {
      id: `harness-steering-mode-${uuidHex()}`,
      type: "set_steering_mode",
      mode: "all",
    },
    {id: `harness-prompt-${uuidHex()}`, type: "prompt", message: input.prompt},
  ];
}

export interface ObservationCommandPlan {
  action: "pending" | "ignore" | "steer" | "steer_prompt";
  command?: Fields;
}

export function observePlan(input: {
  observation_type: string;
  data: unknown;
  settled: boolean;
  prompt_sent: boolean;
  closed: boolean;
  steer_types: readonly string[];
}): ObservationCommandPlan {
  if (!input.prompt_sent) return {action: "pending"};
  if (!input.steer_types.includes(input.observation_type) || input.closed) {
    return {action: "ignore"};
  }
  const settled = input.settled;
  return {
    action: settled ? "steer_prompt" : "steer",
    command: {
      id: `harness-steer-${uuidHex()}`,
      type: settled ? "prompt" : "steer",
      message: formatObservation(input.observation_type, input.data),
    },
  };
}

const LINE_BREAKS: ReadonlySet<string> = new Set([
  "\n",
  "\r",
  "\v",
  "\f",
  "\x1c",
  "\x1d",
  "\x1e",
  "\x85",
  "\u2028",
  "\u2029",
]);

export function pySplitlinesKeepEnds(text: string): string[] {
  const points = Array.from(text);
  const lines: string[] = [];
  let current = "";
  for (let index = 0; index < points.length; index += 1) {
    const character = points[index] as string;
    current += character;
    if (LINE_BREAKS.has(character)) {
      if (character === "\r" && points[index + 1] === "\n") {
        current += "\n";
        index += 1;
      }
      lines.push(current);
      current = "";
    }
  }
  if (current.length > 0) lines.push(current);
  return lines;
}

export function agentEventError(lineNumber: number, message: string, line: string): Fields {
  return {
    type: "agent.telemetry_error",
    data: {source: "agent.event_file", message, line},
    event_id: `agent-event-line:${lineNumber}`,
  };
}

export interface ProcessAgentEventsInput {
  chunk: string;
  remainder: string;
  line_number: number;
  max_line_bytes: number;
}

export interface AgentEventsResult {
  remainder: string;
  line_number: number;
  events: Fields[];
}

export function processAgentEvents(input: ProcessAgentEventsInput): AgentEventsResult {
  const events: Fields[] = [];
  let lineNumber = input.line_number;
  let remainder = input.remainder;
  const lines = pySplitlinesKeepEnds(input.remainder + input.chunk);
  const lastLine = lines[lines.length - 1];
  if (
    lastLine !== undefined && !lastLine.endsWith("\n") && !lastLine.endsWith("\r")
  ) {
    remainder = lines.pop() as string;
  } else {
    remainder = "";
  }
  if (codePointLength(remainder) > input.max_line_bytes) {
    remainder = "";
    events.push(agentEventError(lineNumber, "line exceeds the event size limit", ""));
  }
  for (const raw of lines) {
    const stripped = pythonStrip(raw);
    if (!stripped) continue;
    lineNumber += 1;
    if (codePointLength(raw) > input.max_line_bytes) {
      events.push(agentEventError(lineNumber, "line exceeds the event size limit", ""));
      continue;
    }
    let payload: unknown;
    try {
      payload = JSON.parse(stripped);
    } catch {
      events.push(
        agentEventError(lineNumber, "invalid JSON event", codePointSlice(stripped, 200)),
      );
      continue;
    }
    if (!isRecord(payload)) {
      events.push(
        agentEventError(lineNumber, "event must be a JSON object", codePointSlice(stripped, 200)),
      );
      continue;
    }
    const data = payload["data"];
    const eventType = hasOwn(payload, "type") ? pythonStr(payload["type"]) : "unknown";
    events.push({
      type: eventType,
      data: isRecord(data) ? data : {},
      event_id: `agent-event-line:${lineNumber}`,
    });
  }
  return {remainder, line_number: lineNumber, events};
}

export interface GatewayLinePlan {
  action: "invalid" | "usage_missing" | "ignore" | "event";
  reason?: string;
  event_type?: string;
  data?: Fields;
}

export function parseGatewayLine(lineBytes: Uint8Array): GatewayLinePlan {
  let text: string;
  try {
    text = new TextDecoder("utf-8", {fatal: true}).decode(lineBytes);
  } catch {
    return {action: "invalid", reason: "gateway usage log contains malformed JSON"};
  }
  let record: unknown;
  try {
    record = JSON.parse(text);
  } catch {
    return {action: "invalid", reason: "gateway usage log contains malformed JSON"};
  }
  if (isRecord(record) && record["type"] === "model.usage_missing") {
    return {action: "usage_missing", reason: "gateway did not report valid model usage"};
  }
  if (
    !isRecord(record) ||
    (record["type"] !== "model.request" && record["type"] !== "model.usage")
  ) {
    return {action: "ignore"};
  }
  const data = record["data"];
  if (!isRecord(data)) {
    return {action: "invalid", reason: "gateway usage record has invalid shape"};
  }
  const eventType = record["type"] === "model.request" ? "model.request" : "model.usage";
  return {action: "event", event_type: eventType, data};
}

export function telemetryErrorReason(eventType: string): string {
  return eventType === "model.usage_missing"
    ? "model usage telemetry was missing"
    : "invalid or negative Pi usage telemetry";
}

export function logCapturePlan(input: {
  file_size: number;
  chunk_length: number;
  max_bytes: number;
}): {write_bytes: number; truncated: boolean} {
  const remaining = Math.max(0, input.max_bytes - input.file_size);
  return {
    write_bytes: Math.min(input.chunk_length, remaining),
    truncated: input.chunk_length > remaining,
  };
}

export function validateAdapterSpec(input: {has_pi: boolean; has_image: boolean}): null {
  if (!input.has_pi) throw new AgentError("Pi agent requires a pi configuration block");
  if (!input.has_image) throw new AgentError("Pi agent requires a container image");
  return null;
}

export interface AdapterContainerPlan {
  extra_env: Fields;
  limits: {pids: number; memory: string; cpus: string; tmpfs: string[]};
  reserved_env_names: string[];
  extra_cap_add: string[];
  env_passthrough: string[];
  interactive: boolean;
  image_command: string[];
}

export function adapterContainerPlan(input: {
  offline: boolean;
  network_profile: string;
  env_keys: readonly string[];
  env_passthrough: readonly string[];
  cap_add: readonly string[];
  image: string;
  command: readonly string[];
}): AdapterContainerPlan {
  const extraEnv: Fields = {
    PI_CODING_AGENT_DIR: "/run/harness/pi-agent",
    PI_CODING_AGENT_SESSION_DIR: "/run/harness/pi-sessions",
    PI_TELEMETRY: "0",
    PI_SKIP_VERSION_CHECK: "1",
    HOME: "/run/harness/home",
  };
  if (input.offline || input.network_profile !== "unrestricted") {
    extraEnv["PI_OFFLINE"] = "1";
  }
  const reserved = Array.from(new Set([...input.env_keys, ...input.env_passthrough])).sort();
  return {
    extra_env: extraEnv,
    limits: {
      pids: 512,
      memory: "4g",
      cpus: "4",
      tmpfs: [
        "/tmp:rw,nosuid,nodev,size=512m",
        "/var/tmp:rw,nosuid,nodev,size=256m",
      ],
    },
    reserved_env_names: reserved,
    extra_cap_add: [...input.cap_add],
    env_passthrough: [...input.env_passthrough],
    interactive: true,
    image_command: [input.image, ...input.command],
  };
}

export function resultTraceData(input: {
  returncode: number;
  timed_out: boolean;
  budget_exceeded: string | null;
  metrics: Fields;
}): Fields {
  return {
    returncode: input.returncode,
    timed_out: input.timed_out,
    budget_exceeded: input.budget_exceeded,
    metrics: input.metrics,
    pi_protocol: "rpc",
    containerized: true,
  };
}

export {pyJsonStringify};

export interface CheckpointInput {
  container_name: string;
  rpc_line: number;
  event_offset: number;
  feedback_offset: number;
  session_id: string | null;
  gateway_event_offset: number;
}

export interface CheckpointPlan {
  id: string;
  event_offset: number;
  feedback_offset: number;
  session_id: string | null;
  gateway_event_offset: number;
}

export function checkpointPlan(input: CheckpointInput): CheckpointPlan {
  return {
    id: `pi-rpc-${input.container_name}-${input.rpc_line}`,
    event_offset: input.event_offset,
    feedback_offset: input.feedback_offset,
    session_id: input.session_id,
    gateway_event_offset: input.gateway_event_offset,
  };
}

export interface FinishPlanInput {
  settled: boolean;
  timed_out: boolean;
  budget_exceeded: unknown;
  returncode: number | null;
  rpc_epoch: string;
  rpc_line: number;
}

export interface FinishPlan {
  crashed: boolean;
  event: Fields | null;
}

export function finishPlan(input: FinishPlanInput): FinishPlan {
  if (input.settled || input.timed_out || pyTruthy(input.budget_exceeded)) {
    return {crashed: false, event: null};
  }
  return {
    crashed: true,
    event: crashEvent({
      returncode: input.returncode,
      rpc_epoch: input.rpc_epoch,
      rpc_line: input.rpc_line,
    }),
  };
}

export interface GatewayLineResult {
  events: Fields[];
  usage_missing: boolean;
  reason: string | null;
}

export function gatewayLineResult(input: {line: Uint8Array; offset: number}): GatewayLineResult {
  const plan = parseGatewayLine(input.line);
  if (plan.action === "event") {
    return {
      events: [{
        type: plan.event_type ?? "",
        data: plan.data ?? {},
        event_id: `gateway:${input.offset}`,
      }],
      usage_missing: false,
      reason: null,
    };
  }
  if (plan.action === "usage_missing") {
    return {events: [], usage_missing: true, reason: plan.reason ?? null};
  }
  if (plan.action === "invalid") {
    return {events: [], usage_missing: false, reason: plan.reason ?? null};
  }
  return {events: [], usage_missing: false, reason: null};
}
