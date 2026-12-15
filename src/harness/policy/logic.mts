export const DEFAULT_ALLOWED_TOOLS = ["file.read", "file.write"] as const;
export const DEFAULT_DENIED_TOOLS: readonly string[] = [];
export const DEFAULT_MAX_TOOL_OUTPUT_BYTES = 65536;
export const MIN_TOOL_OUTPUT_BYTES = 1024;
export const MAX_TOOL_OUTPUT_BYTES = 1048576;
export const DEFAULT_MAX_FILE_WRITE_BYTES = 1048576;
export const MIN_FILE_WRITE_BYTES = 1;
export const MAX_FILE_WRITE_BYTES = 16777216;

export interface PolicyFields {
  allowed_tools: string[];
  denied_tools: string[];
  max_tool_output_bytes: number;
  max_file_write_bytes: number;
}

export interface PolicyNormalizeSuccess {
  ok: true;
  policy: PolicyFields;
}

export interface PolicyNormalizeFailure {
  ok: false;
  field: string;
  message: string;
}

export type PolicyNormalizeResult = PolicyNormalizeSuccess | PolicyNormalizeFailure;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function normalizeStringSet(
  value: unknown,
  field: string,
  fallback: readonly string[],
): string[] | PolicyNormalizeFailure {
  if (value === undefined) return [...fallback];
  if (!Array.isArray(value) || value.some((item) => typeof item !== "string")) {
    return {ok: false, field, message: `${field} must be a list of strings`};
  }
  return [...new Set(value as string[])];
}

function normalizeBoundedInt(
  value: unknown,
  field: string,
  fallback: number,
  minimum: number,
  maximum: number,
): number | PolicyNormalizeFailure {
  if (value === undefined) return fallback;
  if (
    typeof value !== "number" ||
    !Number.isInteger(value) ||
    value < minimum ||
    value > maximum
  ) {
    return {
      ok: false,
      field,
      message: `${field} must be an integer between ${minimum} and ${maximum}`,
    };
  }
  return value;
}

export function allowsPolicy(
  allowed: readonly string[],
  denied: readonly string[],
  tool: unknown,
): boolean {
  if (typeof tool !== "string") return false;
  return allowed.includes(tool) && !denied.includes(tool);
}

export function normalizePolicy(data: unknown): PolicyNormalizeResult {
  if (!isRecord(data)) {
    return {ok: false, field: "", message: "policy must be an object"};
  }
  const allowed = normalizeStringSet(
    data["allowed_tools"],
    "allowed_tools",
    DEFAULT_ALLOWED_TOOLS,
  );
  if (!Array.isArray(allowed)) return allowed;
  const denied = normalizeStringSet(
    data["denied_tools"],
    "denied_tools",
    DEFAULT_DENIED_TOOLS,
  );
  if (!Array.isArray(denied)) return denied;
  const outputLimit = normalizeBoundedInt(
    data["max_tool_output_bytes"],
    "max_tool_output_bytes",
    DEFAULT_MAX_TOOL_OUTPUT_BYTES,
    MIN_TOOL_OUTPUT_BYTES,
    MAX_TOOL_OUTPUT_BYTES,
  );
  if (typeof outputLimit !== "number") return outputLimit;
  const writeLimit = normalizeBoundedInt(
    data["max_file_write_bytes"],
    "max_file_write_bytes",
    DEFAULT_MAX_FILE_WRITE_BYTES,
    MIN_FILE_WRITE_BYTES,
    MAX_FILE_WRITE_BYTES,
  );
  if (typeof writeLimit !== "number") return writeLimit;
  return {
    ok: true,
    policy: {
      allowed_tools: allowed,
      denied_tools: denied,
      max_tool_output_bytes: outputLimit,
      max_file_write_bytes: writeLimit,
    },
  };
}
