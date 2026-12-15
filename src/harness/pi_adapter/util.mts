export type Fields = Record<string, unknown>;

export class AgentError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AgentError";
  }
}

export function isRecord(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function hasOwn(value: Fields, key: string): boolean {
  return Object.prototype.hasOwnProperty.call(value, key);
}

export function getField(value: Fields, key: string, fallback: unknown = null): unknown {
  return hasOwn(value, key) ? value[key] : fallback;
}

export function fieldOrNull(value: Fields, key: string): unknown {
  if (!hasOwn(value, key)) return null;
  const item = value[key];
  return item === undefined ? null : item;
}

export function pyTruthy(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  if (typeof value === "string") return value.length > 0;
  if (typeof value === "bigint") return value !== 0n;
  if (Array.isArray(value)) return value.length > 0;
  if (isRecord(value)) return Object.keys(value).length > 0;
  return true;
}

function pythonRepr(value: unknown): string {
  if (value === null || value === undefined) return "None";
  if (typeof value === "boolean") return value ? "True" : "False";
  if (typeof value === "string") {
    return `'${value.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
  }
  if (typeof value === "number" || typeof value === "bigint") return String(value);
  if (Array.isArray(value)) return `[${value.map(pythonRepr).join(", ")}]`;
  if (isRecord(value)) {
    return `{${Object.entries(value)
      .map(([key, item]) => `${pythonRepr(key)}: ${pythonRepr(item)}`)
      .join(", ")}}`;
  }
  return String(value);
}

export function pythonStr(value: unknown): string {
  if (typeof value === "string") return value;
  return pythonRepr(value);
}

export function codePointLength(text: string): number {
  return Array.from(text).length;
}

export function codePointSlice(text: string, limit: number): string {
  if (limit <= 0) return "";
  const points = Array.from(text);
  if (points.length <= limit) return text;
  return points.slice(0, limit).join("");
}

const PY_WS_START = /^[\t\n\v\f\r \x1c-\x1f\x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+/u;
const PY_WS_END = /[\t\n\v\f\r \x1c-\x1f\x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]+$/u;

export function pythonStrip(value: string): string {
  return value.replace(PY_WS_START, "").replace(PY_WS_END, "");
}

export function pythonRstrip(value: string): string {
  return value.replace(PY_WS_END, "");
}

function slicePoints(
  points: readonly string[],
  start: number | null,
  end: number | null,
): string[] {
  const length = points.length;
  let from = start === null ? 0 : start;
  let to = end === null ? length : end;
  if (from < 0) from += length;
  if (to < 0) to += length;
  from = Math.max(0, Math.min(length, from));
  to = Math.max(0, Math.min(length, to));
  if (to <= from) return [];
  return points.slice(from, to);
}

export function headTailClip(value: string, limit: number): string {
  if (limit <= 0) return "";
  const points = Array.from(value);
  if (points.length <= limit) return value;
  const marker = (dropped: number): string => `\n\u2026[truncated ${dropped} chars]\u2026\n`;
  const probe = marker(points.length);
  const keep = limit - Array.from(probe).length;
  const headLen = Math.floor((keep * 2) / 3);
  const tailLen = keep - headLen;
  let head = slicePoints(points, null, headLen);
  const tail = tailLen > 0 ? slicePoints(points, points.length - tailLen, null) : [];
  let newline = -1;
  for (let index = head.length - 1; index >= 0; index -= 1) {
    if (head[index] === "\n") {
      newline = index;
      break;
    }
  }
  if (newline !== -1) head = head.slice(0, newline + 1);
  const snapped = tail.indexOf("\n");
  if (snapped !== -1) tail.splice(0, snapped + 1);
  const dropped = points.length - head.length - tail.length;
  const clipped = [...head, ...Array.from(marker(dropped)), ...tail];
  if (clipped.length <= limit) return clipped.join("");
  return clipped.slice(0, limit).join("");
}

const ASSIGNMENT_SECRET =
  /\b(?:authorization|api[_-]?key|access[_-]?token|refresh[_-]?token|password|passwd|client[_-]?secret|secret|credential|cookie|token)\s*[:=]\s*(?:Bearer\s+)?[^\s,;\"']+/gi;
const BEARER = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
const EMAIL = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;
const SENSITIVE_KEY =
  /(?:^|[_-])(?:authorization|api[_-]?key|access[_-]?token|refresh[_-]?token|password|passwd|secret|credential|cookie|token)(?:$|[_-])/i;
export const MAX_TRACE_STRING_CHARS = 16 * 1024;

export function redactString(value: string): string {
  let result = value.replace(ASSIGNMENT_SECRET, "[REDACTED]");
  result = result.replace(BEARER, "Bearer [REDACTED]");
  result = result.replace(EMAIL, "[REDACTED_EMAIL]");
  if (codePointLength(result) > MAX_TRACE_STRING_CHARS) {
    result = codePointSlice(result, MAX_TRACE_STRING_CHARS) + "\u2026[TRUNCATED]";
  }
  return result;
}

function sanitizeValue(value: unknown, key: string | null, depth: number): unknown {
  if (key !== null && SENSITIVE_KEY.test(key)) return "[REDACTED]";
  if (typeof value === "string") return redactString(value);
  if (Array.isArray(value)) {
    if (depth >= 8) return "[MAX_DEPTH]";
    const items = value.slice(0, 100).map((item) => sanitizeValue(item, null, depth + 1));
    if (value.length > 100) items.push(`[TRUNCATED ${value.length - 100} ITEMS]`);
    return items;
  }
  if (isRecord(value)) {
    if (depth >= 8) return "[MAX_DEPTH]";
    const entries = Object.entries(value);
    const safe: Fields = {};
    for (const [itemKey, itemValue] of entries.slice(0, 100)) {
      safe[itemKey] = sanitizeValue(itemValue, itemKey, depth + 1);
    }
    if (entries.length > 100) safe["_truncated_fields"] = entries.length - 100;
    return safe;
  }
  if (value === null || typeof value === "boolean" || typeof value === "number") {
    return value;
  }
  return redactString(String(value));
}

export function sanitizeObservabilityData(data: Fields): Fields {
  const safe = sanitizeValue(data, null, 0);
  return isRecord(safe) ? safe : {};
}
