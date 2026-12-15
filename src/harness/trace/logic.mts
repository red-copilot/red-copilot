import {createHash, randomUUID} from "node:crypto";

export type Fields = Record<string, unknown>;

export const MAX_TRACE_STRING_CHARS = 16 * 1024;
export const MAX_TRACE_EVENT_BYTES = 256 * 1024;

const SENSITIVE_KEY =
  /(?:^|[_-])(?:authorization|api[_-]?key|access[_-]?token|refresh[_-]?token|password|passwd|secret|credential|cookie|token)(?:$|[_-])/i;
const ASSIGNMENT_SECRET =
  /\b(?:authorization|api[_-]?key|access[_-]?token|refresh[_-]?token|password|passwd|client[_-]?secret|secret|credential|cookie|token)\s*[:=]\s*(?:Bearer\s+)?[^\s,;\"']+/gi;
const BEARER = /\bBearer\s+[A-Za-z0-9._~+/=-]+/gi;
const EMAIL = /\b[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}\b/gi;

function isRecord(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function codePointLength(value: string): number {
  return Array.from(value).length;
}

function codePointSlice(value: string, limit: number): string {
  if (limit <= 0) return "";
  const points = Array.from(value);
  if (points.length <= limit) return value;
  return points.slice(0, limit).join("");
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
  const marker = (dropped: number): string =>
    `\n\u2026[truncated ${dropped} chars]\u2026\n`;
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

export function redactString(value: string, maxChars: number): string {
  let result = value.replace(ASSIGNMENT_SECRET, "[REDACTED]");
  result = result.replace(BEARER, "Bearer [REDACTED]");
  result = result.replace(EMAIL, "[REDACTED_EMAIL]");
  if (codePointLength(result) > maxChars) {
    result = codePointSlice(result, maxChars) + "\u2026[TRUNCATED]";
  }
  return result;
}

function sanitizeValue(
  value: unknown,
  key: string | null,
  depth: number,
  maxChars: number,
): unknown {
  if (key !== null && SENSITIVE_KEY.test(key)) return "[REDACTED]";
  if (typeof value === "string") return redactString(value, maxChars);
  if (Array.isArray(value)) {
    if (depth >= 8) return "[MAX_DEPTH]";
    const items = value.slice(0, 100).map((item) => sanitizeValue(item, null, depth + 1, maxChars));
    if (value.length > 100) items.push(`[TRUNCATED ${value.length - 100} ITEMS]`);
    return items;
  }
  if (isRecord(value)) {
    if (depth >= 8) return "[MAX_DEPTH]";
    const entries = Object.entries(value);
    const safe: Fields = {};
    for (const [itemKey, itemValue] of entries.slice(0, 100)) {
      safe[itemKey] = sanitizeValue(itemValue, itemKey, depth + 1, maxChars);
    }
    if (entries.length > 100) safe["_truncated_fields"] = entries.length - 100;
    return safe;
  }
  if (value === null || typeof value === "boolean" || typeof value === "number") {
    return value;
  }
  return redactString(String(value), maxChars);
}

export function sanitizeObservabilityData(data: unknown, maxChars: number): Fields {
  const safe = sanitizeValue(data, null, 0, maxChars);
  return isRecord(safe) ? safe : {};
}

function optionalId(value: unknown, maxChars: number): string | null {
  return typeof value === "string" && value ? redactString(value, maxChars) : null;
}

function pyJson(
  value: unknown,
  options: {sortKeys: boolean; spaced: boolean},
): string {
  const {sortKeys, spaced} = options;
  if (value === null || value === undefined) return "null";
  if (typeof value === "string" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number") {
    if (Number.isNaN(value)) return "NaN";
    if (!Number.isFinite(value)) return value > 0 ? "Infinity" : "-Infinity";
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    const sep = spaced ? ", " : ",";
    return `[${value.map((item) => pyJson(item, options)).join(sep)}]`;
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Fields).filter(([, item]) => item !== undefined);
    if (sortKeys) {
      entries.sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    }
    const sep = spaced ? ", " : ",";
    const colon = spaced ? ": " : ":";
    const body = entries
      .map(([key, item]) => `${JSON.stringify(key)}${colon}${pyJson(item, options)}`)
      .join(sep);
    return `{${body}}`;
  }
  return JSON.stringify(String(value));
}

export function serializeEvent(input: BuildEventInput): {event_id: string; line: string} {
  const event = buildEvent(input);
  let line = pyJson(event, {sortKeys: false, spaced: false});
  if (Buffer.byteLength(line, "utf8") > MAX_TRACE_EVENT_BYTES) {
    const digest = createHash("sha256")
      .update(pyJson(event["data"], {sortKeys: true, spaced: true}), "utf8")
      .digest("hex");
    event["data"] = {truncated: true, sanitized_data_sha256: digest};
    line = pyJson(event, {sortKeys: false, spaced: false});
  }
  return {event_id: String(event["event_id"]), line: line + "\n"};
}

export interface BuildEventInput {
  event_type?: unknown;
  actor?: unknown;
  data?: unknown;
  event_id?: unknown;
  parent_event_id?: unknown;
  plan_id?: unknown;
  subgoal_id?: unknown;
  action_id?: unknown;
  hypothesis_id?: unknown;
  run_id?: unknown;
  task_id?: unknown;
  ts?: unknown;
  max_string_chars?: unknown;
}

export function buildEvent(input: BuildEventInput): Fields {
  const maxChars =
    typeof input.max_string_chars === "number"
      ? input.max_string_chars
      : MAX_TRACE_STRING_CHARS;
  const rawId =
    typeof input.event_id === "string" && input.event_id
      ? input.event_id
      : `evt_${randomUUID().replaceAll("-", "")}`;
  const emittedId = redactString(rawId, maxChars);
  const data = input.data === undefined || input.data === null ? {} : input.data;
  return {
    event_id: emittedId,
    parent_event_id: optionalId(input.parent_event_id, maxChars),
    plan_id: optionalId(input.plan_id, maxChars),
    subgoal_id: optionalId(input.subgoal_id, maxChars),
    action_id: optionalId(input.action_id, maxChars),
    hypothesis_id: optionalId(input.hypothesis_id, maxChars),
    ts: typeof input.ts === "string" ? input.ts : "",
    run_id: typeof input.run_id === "string" ? input.run_id : "",
    task_id: typeof input.task_id === "string" ? input.task_id : "",
    type: redactString(typeof input.event_type === "string" ? input.event_type : "", maxChars),
    actor: redactString(typeof input.actor === "string" ? input.actor : "harness", maxChars),
    data: sanitizeValue(data, null, 0, maxChars),
  };
}
