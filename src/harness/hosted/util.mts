export type Entry = Record<string, unknown>;

export function isRecord(value: unknown): value is Entry {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Python truthiness for values decoded from JSON. */
export function pyTruthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false || value === 0 || value === "") {
    return false;
  }
  if (typeof value === "number" && Number.isNaN(value)) return true;
  if (Array.isArray(value)) return value.length > 0;
  if (isRecord(value)) return Object.keys(value).length > 0;
  return true;
}

/** Seconds from the host-wide monotonic clock (comparable across processes). */
export function monotonicSeconds(): number {
  return Number(process.hrtime.bigint()) / 1e9;
}

export function sleepSeconds(seconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, Math.max(0, seconds * 1000)));
}

export function errorName(error: unknown): string {
  if (error instanceof Error) return error.name;
  return typeof error;
}

/** Safe description for logs: SolverError/CommanderError messages never carry bodies. */
export function errorDescription(error: unknown): string {
  if (error instanceof SyntaxError) return "malformed JSON response";
  if (error instanceof Error) {
    if (error.name === "SolverError" || error.name === "CommanderError") return error.message;
    return error.name;
  }
  return "unknown error";
}

export function isSystemError(error: unknown): error is NodeJS.ErrnoException {
  return typeof error === "object" && error !== null &&
    typeof (error as {code?: unknown}).code === "string";
}

export function systemError(message: string, code: string): NodeJS.ErrnoException {
  const error = new Error(message) as NodeJS.ErrnoException;
  error.code = code;
  return error;
}

export function requiredEnv(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name];
  if (value === undefined) {
    const error = new Error(name);
    error.name = "KeyError";
    throw error;
  }
  return value;
}

function integerValue(value: unknown): number | null {
  if (typeof value === "boolean") return value ? 1 : 0;
  if (typeof value === "number") return Number.isFinite(value) ? Math.trunc(value) : null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!/^[+-]?\d+$/.test(trimmed)) return null;
    const parsed = Number.parseInt(trimmed, 10);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/** Python int() approximation for challenge metadata. */
export function toInteger(value: unknown, fallback: number): number {
  const parsed = integerValue(value);
  return parsed === null ? fallback : parsed;
}

export function parseIntegerStrict(text: string): number {
  const trimmed = text.trim();
  if (!/^[+-]?\d+$/.test(trimmed)) throw new Error(`invalid integer: ${text}`);
  return Number.parseInt(trimmed, 10);
}

export function codePointLength(text: string): number {
  return Array.from(text).length;
}

export function sliceCodePoints(text: string, limit: number): string {
  if (limit <= 0) return "";
  const chars = Array.from(text);
  return chars.length <= limit ? text : chars.slice(0, limit).join("");
}

export function sliceCodePointsEnd(text: string, limit: number): string {
  if (limit <= 0) return "";
  const chars = Array.from(text);
  return chars.length <= limit ? text : chars.slice(-limit).join("");
}

export function collapseWhitespace(text: string): string {
  return text.trim().split(/\s+/u).filter(Boolean).join(" ");
}

/** urllib.parse.quote(value) for validated identifiers (no path slashes). */
export function quotePython(value: string): string {
  return encodeURIComponent(value).replace(
    /[!'()*]/g,
    (char) => "%" + char.charCodeAt(0).toString(16).toUpperCase(),
  );
}
