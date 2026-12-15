import {Buffer} from "node:buffer";
import {
  adapterContainerPlan,
  agentEventError,
  assembleInitialPrompt,
  checkpointPlan,
  classifyRpcLine,
  containerName,
  crashEvent,
  deadlineDecision,
  finishPlan,
  formatObservation,
  gatewayLineResult,
  initialCommands,
  initializeSession,
  inspectDecision,
  lineEvents,
  logCapturePlan,
  observePlan,
  parseGatewayLine,
  processAgentEvents,
  resultTraceData,
  sessionIdentity,
  startPlan,
  telemetryErrorReason,
  validateAdapterSpec,
} from "./logic.mts";
import type {PendingObservation} from "./logic.mts";
import type {Fields} from "./util.mts";
import {AgentError, encodeLine, isRecord, pyTruthy} from "./util.mts";

export class RpcError extends Error {
  readonly errorName: string;

  constructor(name: string, message: string) {
    super(message);
    this.name = name;
    this.errorName = name;
  }
}

function stringValue(value: unknown, fallback = ""): string {
  return typeof value === "string" ? value : fallback;
}

function nullableString(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function numberValue(value: unknown, fallback = 0): number {
  return typeof value === "number" ? value : fallback;
}

function nullableNumber(value: unknown): number | null {
  return typeof value === "number" ? value : null;
}

function stringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => String(item));
}

function pendingObservations(value: unknown): PendingObservation[] {
  if (!Array.isArray(value)) return [];
  return value.map((item) => {
    const record = isRecord(item) ? item : {};
    const type = record["type"];
    return {
      type: typeof type === "string" ? type : String(type ?? ""),
      data: record["data"],
    };
  });
}

export class RpcEngine {
  handle(op: string, args: unknown): unknown {
    const data: Fields = isRecord(args) ? args : {};
    switch (op) {
      case "ping":
        return {ok: true};
      case "container.name":
        return containerName(stringValue(data["resolved_path"]));
      case "session.initialize":
        return initializeSession({
          resolved_run_dir: stringValue(data["resolved_run_dir"]),
          gateway_usage_path: nullableString(data["gateway_usage_path"]),
          resume_gateway_event_offset: numberValue(data["resume_gateway_event_offset"]),
          gateway_enabled: pyTruthy(data["gateway_enabled"]),
        });
      case "observation.format":
        return formatObservation(stringValue(data["type"]), data["data"]);
      case "session.initial_prompt":
        return assembleInitialPrompt({
          prompt: stringValue(data["prompt"]),
          resume: pyTruthy(data["resume"]),
          pending: pendingObservations(data["pending"]),
        });
      case "session.identity":
        return sessionIdentity({
          line: stringValue(data["line"]),
          requested_id: nullableString(data["requested_id"]),
        });
      case "container.inspect_decision":
        return inspectDecision({
          mode: stringValue(data["mode"]),
          returncode: numberValue(data["returncode"]),
          stdout: stringValue(data["stdout"]),
          stderr: stringValue(data["stderr"]),
        });
      case "session.start_plan": {
        const spec = isRecord(data["spec"]) ? data["spec"] : {};
        const pi = isRecord(data["pi"]) ? data["pi"] : {};
        return startPlan({
          container_name: stringValue(data["container_name"]),
          network_profile: stringValue(spec["network_profile"]),
          network: stringValue(spec["network"]),
          environment_network: nullableString(data["environment_network"]),
          gateway_enabled: pyTruthy(data["gateway_enabled"]),
          gateway_url: nullableString(data["gateway_url"]),
          gateway_token: nullableString(data["gateway_token"]),
          enforced_primary: nullableString(data["enforced_primary"]),
          agent_id: stringValue(spec["id"]),
          image: stringValue(spec["image"]),
          runtime: stringValue(spec["runtime"]),
          model: stringValue(pi["model"]),
          provider: nullableString(pi["provider"]),
          thinking: nullableString(pi["thinking"]),
          tools: pi["tools"],
          environment_project: nullableString(data["environment_project"]),
          seed: numberValue(data["seed"]),
          resume_session_id: nullableString(data["resume_session_id"]),
          shared_findings_dir: nullableString(data["shared_findings_dir"]),
          resume_timeout: numberValue(data["resume_timeout"]),
          fresh_timeout: numberValue(data["fresh_timeout"]),
        });
      }
      case "commands.initial":
        return initialCommands({prompt: stringValue(data["prompt"])});
      case "commands.observe":
        return observePlan({
          observation_type: stringValue(data["observation_type"]),
          data: data["data"],
          settled: pyTruthy(data["settled"]),
          prompt_sent: pyTruthy(data["prompt_sent"]),
          closed: pyTruthy(data["closed"]),
          steer_types: stringArray(data["steer_types"]),
        });
      case "rpc.classify_line":
        return classifyRpcLine(stringValue(data["line"]));
      case "rpc.crash_event":
        return crashEvent({
          returncode: nullableNumber(data["returncode"]),
          rpc_epoch: stringValue(data["rpc_epoch"]),
          rpc_line: numberValue(data["rpc_line"]),
        });
      case "rpc.line_events": {
        const raw = data["normalized"];
        const normalized: Array<[string, unknown]> = Array.isArray(raw)
          ? raw.map((entry) => {
              if (!Array.isArray(entry)) return ["", null];
              const [type, payload] = entry as unknown[];
              return [String(type ?? ""), payload ?? null];
            })
          : [];
        return lineEvents({
          line: stringValue(data["line"]),
          normalized,
          rpc_epoch: stringValue(data["rpc_epoch"]),
          rpc_line: numberValue(data["rpc_line"]),
        });
      }
      case "rpc.deadline":
        return deadlineDecision({
          wall_time: numberValue(data["wall_time"]),
          grace_seconds: numberValue(data["grace_seconds"]),
          started: numberValue(data["started"]),
          now: numberValue(data["now"]),
          usage_remaining: nullableNumber(data["usage_remaining"]),
          usage_dimension: nullableString(data["usage_dimension"]),
        });
      case "agent_events.process":
        return processAgentEvents({
          chunk: stringValue(data["chunk"]),
          remainder: stringValue(data["remainder"]),
          line_number: numberValue(data["line_number"]),
          max_line_bytes: numberValue(data["max_line_bytes"]),
        });
      case "agent_events.error_event":
        return agentEventError(
          numberValue(data["line_number"]),
          stringValue(data["message"]),
          stringValue(data["line"]),
        );
      case "gateway.parse_line": {
        const encoded = stringValue(data["line_b64"]);
        return parseGatewayLine(Buffer.from(encoded, "base64"));
      }
      case "account.telemetry_reason":
        return telemetryErrorReason(stringValue(data["event_type"]));
      case "log.capture_plan":
        return logCapturePlan({
          file_size: numberValue(data["file_size"]),
          chunk_length: numberValue(data["chunk_length"]),
          max_bytes: numberValue(data["max_bytes"]),
        });
      case "adapter.validate_spec":
        return validateAdapterSpec({
          has_pi: pyTruthy(data["has_pi"]),
          has_image: pyTruthy(data["has_image"]),
        });
      case "adapter.container_plan":
        return adapterContainerPlan({
          offline: pyTruthy(data["offline"]),
          network_profile: stringValue(data["network_profile"]),
          env_keys: stringArray(data["env_keys"]),
          env_passthrough: stringArray(data["env_passthrough"]),
          cap_add: stringArray(data["cap_add"]),
          image: stringValue(data["image"]),
          command: stringArray(data["command"]),
        });
      case "result.trace_data": {
        const metrics = data["metrics"];
        return resultTraceData({
          returncode: numberValue(data["returncode"]),
          timed_out: pyTruthy(data["timed_out"]),
          budget_exceeded: nullableString(data["budget_exceeded"]),
          metrics: isRecord(metrics) ? metrics : {},
        });
      }
      case "json.encode_line":
        return encodeLine(data["value"]);
      case "checkpoint.plan":
        return checkpointPlan({
          container_name: stringValue(data["container_name"]),
          rpc_line: numberValue(data["rpc_line"]),
          event_offset: numberValue(data["event_offset"]),
          feedback_offset: numberValue(data["feedback_offset"]),
          session_id: nullableString(data["session_id"]),
          gateway_event_offset: numberValue(data["gateway_event_offset"]),
        });
      case "rpc.finish_plan":
        return finishPlan({
          settled: pyTruthy(data["settled"]),
          timed_out: pyTruthy(data["timed_out"]),
          budget_exceeded: data["budget_exceeded"],
          returncode: nullableNumber(data["returncode"]),
          rpc_epoch: stringValue(data["rpc_epoch"]),
          rpc_line: numberValue(data["rpc_line"]),
        });
      case "gateway.consume_line": {
        const encoded = stringValue(data["line_b64"]);
        return gatewayLineResult({
          line: Buffer.from(encoded, "base64"),
          offset: numberValue(data["offset"]),
        });
      }
      default:
        throw new RpcError("ValueError", `unknown operation: ${op}`);
    }
  }
}

export function encodeError(error: unknown): {name: string; message: string} {
  if (error instanceof RpcError) return {name: error.errorName, message: error.message};
  if (error instanceof AgentError) return {name: "AgentError", message: error.message};
  if (error instanceof Error) return {name: error.name || "Error", message: error.message};
  return {name: "Error", message: String(error)};
}
