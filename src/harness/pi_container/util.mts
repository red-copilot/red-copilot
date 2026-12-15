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
  return typeof value === "string" ? value : pythonRepr(value);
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

export interface JsonOptions {
  sortKeys?: boolean;
  compact?: boolean;
}

function escapePyJsonString(value: string): string {
  let out = '"';
  for (const character of value) {
    const code = character.codePointAt(0) ?? 0;
    if (character === '"') {
      out += '\\"';
    } else if (character === "\\") {
      out += "\\\\";
    } else if (character === "\b") {
      out += "\\b";
    } else if (character === "\f") {
      out += "\\f";
    } else if (character === "\n") {
      out += "\\n";
    } else if (character === "\r") {
      out += "\\r";
    } else if (character === "\t") {
      out += "\\t";
    } else if (code < 0x20) {
      out += `\\u${code.toString(16).padStart(4, "0")}`;
    } else {
      out += character;
    }
  }
  return `${out}"`;
}

function pyJsonNumber(value: number): string {
  if (Number.isNaN(value)) return "NaN";
  if (value === Number.POSITIVE_INFINITY) return "Infinity";
  if (value === Number.NEGATIVE_INFINITY) return "-Infinity";
  if (Object.is(value, -0)) return "-0.0";
  return String(value);
}

export function pyJsonStringify(value: unknown, options: JsonOptions = {}): string {
  const sortKeys = options.sortKeys ?? false;
  const compact = options.compact ?? false;
  const itemSeparator = compact ? "," : ", ";
  const keySeparator = compact ? ":" : ": ";
  const render = (item: unknown): string => {
    if (item === null || item === undefined) return "null";
    if (typeof item === "boolean") return item ? "true" : "false";
    if (typeof item === "number") return pyJsonNumber(item);
    if (typeof item === "bigint") return String(item);
    if (typeof item === "string") return escapePyJsonString(item);
    if (Array.isArray(item)) return `[${item.map(render).join(itemSeparator)}]`;
    if (isRecord(item)) {
      let keys = Object.keys(item);
      if (sortKeys) keys = keys.sort();
      const parts = keys.map(
        (key) => `${escapePyJsonString(key)}${keySeparator}${render(item[key])}`,
      );
      return `{${parts.join(itemSeparator)}}`;
    }
    return escapePyJsonString(String(item));
  };
  return render(value);
}

export function encodeLine(value: unknown): string {
  return pyJsonStringify(value, {compact: true}) + "\n";
}
