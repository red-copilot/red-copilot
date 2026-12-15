import {
  connectRetryPlan,
  fileReadPrepare,
  fileWritePrepare,
  modelRequestEvent,
  modelResponseEvent,
  nonJsonError,
  pricingCost,
  resolveReadPath,
  resolveWritePath,
  streamChunk,
  streamFinalize,
  streamFlush,
  streamOptions,
  streamUsage,
  toolDenial,
  toolFailure,
  toolPrecheck,
  toolSuccess,
  upstreamErrorPlan,
  upstreamHeaders,
  upstreamUrl,
  usageEvent,
  usageMissing,
  usageValues,
  validateAdapterNames,
} from "./logic.mts";
import type {Pricing} from "./logic.mts";

export class RpcError extends Error {
  readonly errorName: string;

  constructor(name: string, message: string) {
    super(message);
    this.name = name;
    this.errorName = name;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringList(value: unknown): string[] {
  return Array.isArray(value) ? (value as unknown[]).map(String) : [];
}

function nullableString(value: unknown): string | null {
  return value === null || value === undefined ? null : String(value);
}

function nullableNumber(value: unknown): number | null {
  return value === null || value === undefined ? null : Number(value);
}

function readPricing(value: unknown): Pricing {
  const data = isRecord(value) ? value : {};
  return {input: Number(data["input"] ?? 0), output: Number(data["output"] ?? 0)};
}

export class RpcEngine {
  handle(op: string, args: unknown): unknown {
    const data = isRecord(args) ? args : {};
    switch (op) {
      case "ping":
        return {ok: true};
      case "pricing_cost":
        return pricingCost(
          Number(data["input_tokens"] ?? 0),
          Number(data["output_tokens"] ?? 0),
          readPricing(data["pricing"]),
        );
      case "usage_values":
        return usageValues(
          isRecord(data["usage"]) ? data["usage"] : {},
        );
      case "usage_event":
        return usageEvent({
          model: String(data["model"] ?? ""),
          usage: isRecord(data["usage"]) ? data["usage"] : {},
          pricing: readPricing(data["pricing"]),
        });
      case "usage_missing":
        return usageMissing(String(data["model"] ?? ""), Boolean(data["stream"] ?? false));
      case "stream_usage":
        return streamUsage(String(data["line"] ?? ""));
      case "stream_chunk":
        return streamChunk({
          buffered: String(data["buffered"] ?? ""),
          chunk: String(data["chunk"] ?? ""),
          model: String(data["model"] ?? ""),
          pricing: readPricing(data["pricing"]),
        });
      case "stream_flush":
        return streamFlush({
          buffered: String(data["buffered"] ?? ""),
          model: String(data["model"] ?? ""),
          pricing: readPricing(data["pricing"]),
        });
      case "stream_finalize":
        return streamFinalize({
          model: String(data["model"] ?? ""),
          status_code: Number(data["status_code"] ?? 0),
          complete: Boolean(data["complete"] ?? false),
          usage_seen: Boolean(data["usage_seen"] ?? false),
        });
      case "upstream_url":
        return upstreamUrl(String(data["base"] ?? ""), String(data["path"] ?? ""));
      case "stream_options":
        return streamOptions(data["options"]);
      case "model_request":
        return modelRequestEvent(String(data["model"] ?? ""), Boolean(data["stream"] ?? false));
      case "upstream_headers":
        return upstreamHeaders(nullableString(data["api_key"]));
      case "connect_retry":
        return connectRetryPlan(String(data["model"] ?? ""));
      case "upstream_error":
        return upstreamErrorPlan({
          model: String(data["model"] ?? ""),
          stage: String(data["stage"] ?? ""),
          error_type: String(data["error_type"] ?? ""),
          status_code: Number(data["status_code"] ?? 502),
        });
      case "model_response":
        return modelResponseEvent(
          String(data["model"] ?? ""),
          Number(data["status_code"] ?? 0),
        );
      case "non_json_error":
        return nonJsonError();
      case "resolve_read_path":
        return resolveReadPath(String(data["path"] ?? ""), stringList(data["roots"]));
      case "resolve_write_path":
        return resolveWritePath(String(data["path"] ?? ""), String(data["workspace"] ?? ""));
      case "file_read_prepare":
        return fileReadPrepare({
          path: String(data["path"] ?? ""),
          roots: stringList(data["roots"]),
        });
      case "file_write_prepare":
        return fileWritePrepare({
          path: String(data["path"] ?? ""),
          content_bytes: Number(data["content_bytes"] ?? 0),
          max_bytes: Number(data["max_bytes"] ?? 0),
          workspace: String(data["workspace"] ?? ""),
        });
      case "validate_adapters":
        validateAdapterNames(
          Array.isArray(data["names"])
            ? (data["names"] as unknown[]).map((name) => (typeof name === "string" ? name : null))
            : [],
        );
        return null;
      case "tool_precheck":
        return toolPrecheck({
          tool: String(data["tool"] ?? ""),
          tool_call_id: nullableString(data["tool_call_id"]),
          policy_allowed: Boolean(data["policy_allowed"] ?? false),
          is_adapter: Boolean(data["is_adapter"] ?? false),
        });
      case "tool_denial":
        return toolDenial({
          reason: String(data["reason"] ?? ""),
          tool: String(data["tool"] ?? ""),
          call_id: String(data["call_id"] ?? ""),
        });
      case "tool_failure":
        return toolFailure(String(data["kind"] ?? ""), {
          tool: String(data["tool"] ?? ""),
          call_id: String(data["call_id"] ?? ""),
          elapsed_ms: Number(data["elapsed_ms"] ?? 0),
          error_type: nullableString(data["error_type"]),
          status_code: nullableNumber(data["status_code"]),
        });
      case "tool_success":
        return toolSuccess({
          tool: String(data["tool"] ?? ""),
          call_id: String(data["call_id"] ?? ""),
          elapsed_ms: Number(data["elapsed_ms"] ?? 0),
          result_bytes: Number(data["result_bytes"] ?? 0),
          max_output_bytes: Number(data["max_output_bytes"] ?? 0),
          evidence_refs: Array.isArray(data["evidence_refs"]) ? data["evidence_refs"] : [],
          metadata: isRecord(data["metadata"]) ? data["metadata"] : {},
        });
      default:
        throw new RpcError("ValueError", `unknown operation: ${op}`);
    }
  }
}

export function encodeError(error: unknown): {name: string; message: string} {
  if (error instanceof RpcError) return {name: error.errorName, message: error.message};
  if (error instanceof Error) return {name: error.name || "Error", message: error.message};
  return {name: "Error", message: String(error)};
}
