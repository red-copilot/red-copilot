import {randomUUID} from "node:crypto";

export type Fields = Record<string, unknown>;

export const FINALIZE_GRACE_SECONDS = 180;

export const USAGE_DIMENSION_SOURCES: Record<string, readonly [string, string]> = {
  max_tokens: ["total_tokens", "tokens"],
  max_model_calls: ["model_calls", "model_calls"],
  max_tool_calls: ["tool_calls", "tool_calls"],
  max_cost_usd: ["cost_usd", "cost_usd"],
};

export const USAGE_DIMENSIONS = ["max_tokens", "max_model_calls", "max_tool_calls", "max_cost_usd"];

export class KeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "KeyError";
  }
}

function isRecord(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasOwn(value: Fields, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function numberValue(value: unknown, fallback: number): number {
  return typeof value === "number" && !Number.isNaN(value) ? value : fallback;
}

export function enforcedBudgetLimits(spec: Fields): Record<string, number> {
  const limits: Record<string, number> = {wall_time: Number(spec["wall_time"] ?? 0)};
  for (const dimension of USAGE_DIMENSIONS) {
    const value = spec[dimension];
    if (value !== null && value !== undefined) {
      limits[dimension] = Number(value);
    }
  }
  return limits;
}

export function usageValue(metrics: Fields, dimension: string): number {
  const source = USAGE_DIMENSION_SOURCES[dimension];
  if (source === undefined) throw new KeyError(dimension);
  const value = metrics[source[0]];
  return typeof value === "number" ? value : typeof value === "boolean" ? Number(value) : 0;
}

export function usageBudgetExceeded(metrics: Fields, spec: Fields): string | null {
  for (const dimension of USAGE_DIMENSIONS) {
    const limit = spec[dimension];
    if (limit !== null && limit !== undefined && usageValue(metrics, dimension) >= Number(limit)) {
      return dimension;
    }
  }
  return null;
}

export function exceededUsageDimension(usage: Fields, limits: Fields): string | null {
  for (const dimension of USAGE_DIMENSIONS) {
    const limit = limits[dimension];
    const source = USAGE_DIMENSION_SOURCES[dimension];
    if (limit === null || limit === undefined || source === undefined) continue;
    const used = numberValue(usage[source[1]], 0);
    if (used >= Number(limit)) return dimension;
  }
  return null;
}

function usageInteger(data: Fields, key: string, fallback = 0): number | null {
  const value = hasOwn(data, key) ? data[key] : fallback;
  if (typeof value === "boolean" || typeof value !== "number" || !Number.isInteger(value) || value < 0) {
    return null;
  }
  return value;
}

function usageCost(data: Fields): number | null {
  const value = hasOwn(data, "cost_usd") ? data["cost_usd"] : 0.0;
  if (typeof value === "boolean" || typeof value !== "number") return null;
  const amount = Number(value);
  return Number.isFinite(amount) && amount >= 0 ? amount : null;
}

export interface MetricsFields {
  input_tokens: number;
  output_tokens: number;
  total_tokens: number;
  model_calls: number;
  tool_calls: number;
  cost_usd: number;
}

function readMetrics(value: unknown): MetricsFields {
  const data = isRecord(value) ? value : {};
  return {
    input_tokens: numberValue(data["input_tokens"], 0),
    output_tokens: numberValue(data["output_tokens"], 0),
    total_tokens: numberValue(data["total_tokens"], 0),
    model_calls: numberValue(data["model_calls"], 0),
    tool_calls: numberValue(data["tool_calls"], 0),
    cost_usd: numberValue(data["cost_usd"], 0.0),
  };
}

export interface ChargeResult {
  accepted: boolean;
  metrics?: MetricsFields;
}

export function chargeUsageEvent(
  metricsValue: unknown,
  eventType: string,
  dataValue: unknown,
): ChargeResult {
  const metrics = readMetrics(metricsValue);
  const data: Fields = isRecord(dataValue) ? dataValue : {};
  if (eventType === "model.usage_missing") return {accepted: false};
  if (eventType === "model.request") {
    const count = usageInteger(data, "count", 1);
    if (count === null) return {accepted: false};
    metrics.model_calls += count;
  } else if (eventType === "model.usage") {
    const inputTokens = usageInteger(data, "input_tokens");
    const outputTokens = usageInteger(data, "output_tokens");
    const totalTokens = usageInteger(
      data,
      "total_tokens",
      (inputTokens ?? 0) + (outputTokens ?? 0),
    );
    const modelCalls = usageInteger(data, "model_calls");
    const cost = usageCost(data);
    if (
      inputTokens === null ||
      outputTokens === null ||
      totalTokens === null ||
      modelCalls === null ||
      cost === null ||
      totalTokens < inputTokens + outputTokens
    ) {
      return {accepted: false};
    }
    metrics.input_tokens += inputTokens;
    metrics.output_tokens += outputTokens;
    metrics.total_tokens += totalTokens;
    metrics.model_calls += modelCalls;
    metrics.cost_usd += cost;
  } else if (eventType === "tool.call" || eventType === "tool.denied") {
    const count = usageInteger(data, "count", 1);
    if (count === null) return {accepted: false};
    metrics.tool_calls += count;
  }
  return {accepted: true, metrics};
}

export interface CeilingResult {
  dimension: string | null;
  trace: Fields | null;
}

export function ceilingObserve(
  metrics: Fields,
  spec: Fields,
  graceSeconds: number,
): CeilingResult {
  const dimension = usageBudgetExceeded(metrics, spec);
  if (dimension === null) return {dimension: null, trace: null};
  const observed = usageValue(metrics, dimension);
  const limit = spec[dimension] ?? null;
  return {
    dimension,
    trace: {
      budget: dimension,
      limit,
      observed,
      grace_seconds: graceSeconds,
    },
  };
}

export function newToken(): string {
  return randomUUID().replaceAll("-", "");
}
