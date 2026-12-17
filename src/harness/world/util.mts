export type Fields = Record<string, unknown>;
export type Snapshot = Fields & {revision: number};

const LOSSLESS_INT = Symbol("harness.lossless-integer");
const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);

interface LosslessInteger {
  readonly [LOSSLESS_INT]: string;
}

export function isLosslessInt(value: unknown): value is LosslessInteger {
  return typeof value === "object" && value !== null &&
    Object.prototype.hasOwnProperty.call(value, LOSSLESS_INT);
}

export function losslessIntText(value: LosslessInteger): string {
  return value[LOSSLESS_INT];
}

function losslessInt(text: string): LosslessInteger {
  return Object.freeze({[LOSSLESS_INT]: text});
}

export function parseJsonLossless(text: string): unknown {
  const marker = `\u0000__harness_bigint__${Math.random().toString(36).slice(2)}__:`;
  let out = "";
  let index = 0;
  while (index < text.length) {
    const char = text[index]!;
    if (char === '"') {
      const start = index;
      index++;
      while (index < text.length) {
        const current = text[index]!;
        index++;
        if (current === "\\") {
          index++;
        } else if (current === '"') {
          break;
        }
      }
      out += text.slice(start, index);
      continue;
    }
    if (char === "-" || (char >= "0" && char <= "9")) {
      const match = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(text.slice(index));
      if (match === null) {
        out += char;
        index++;
        continue;
      }
      const token = match[0];
      index += token.length;
      if (!token.includes(".") && !token.includes("e") && !token.includes("E")) {
        const value = BigInt(token);
        if (value > MAX_SAFE || value < -MAX_SAFE) {
          out += JSON.stringify(marker + token);
          continue;
        }
      }
      out += token;
      continue;
    }
    out += char;
    index++;
  }
  const revive = (value: unknown): unknown => {
    if (typeof value === "string" && value.startsWith(marker)) {
      return losslessInt(value.slice(marker.length));
    }
    if (Array.isArray(value)) return value.map(revive);
    if (isRecord(value)) {
      const result: Fields = {};
      for (const [key, item] of Object.entries(value)) {
        Object.defineProperty(result, key, {
          value: revive(item),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      return result;
    }
    return value;
  };
  return revive(JSON.parse(out));
}

export function stringifyJsonLossless(value: unknown, space?: number): string {
  const indentUnit = space && space > 0 ? " ".repeat(space) : "";
  const serialize = (item: unknown, depth: number): string | undefined => {
    if (isLosslessInt(item)) return losslessIntText(item);
    if (item === null) return "null";
    if (typeof item === "boolean") return item ? "true" : "false";
    if (typeof item === "number") return Number.isFinite(item) ? JSON.stringify(item) : "null";
    if (typeof item === "string") return JSON.stringify(item);
    if (typeof item !== "object") return undefined;
    if (Array.isArray(item)) {
      if (item.length === 0) return "[]";
      const values = item.map((entry) => serialize(entry, depth + 1) ?? "null");
      if (!indentUnit) return `[${values.join(",")}]`;
      const inner = `${indentUnit.repeat(depth + 1)}`;
      const outer = `${indentUnit.repeat(depth)}`;
      return `[\n${inner}${values.join(`,\n${inner}`)}\n${outer}]`;
    }
    const entries: string[] = [];
    for (const [key, entry] of Object.entries(item as Fields)) {
      const encoded = serialize(entry, depth + 1);
      if (encoded === undefined) continue;
      entries.push(`${JSON.stringify(key)}:${indentUnit ? " " : ""}${encoded}`);
    }
    if (entries.length === 0) return "{}";
    if (!indentUnit) return `{${entries.join(",")}}`;
    const inner = `${indentUnit.repeat(depth + 1)}`;
    const outer = `${indentUnit.repeat(depth)}`;
    return `{\n${inner}${entries.join(`,\n${inner}`)}\n${outer}}`;
  };
  return serialize(value, 0) ?? "null";
}

export const KIND_COLLECTIONS: Record<string, string> = {
  entity: "entities",
  relation: "relations",
  observation: "observations",
  artifact: "artifacts",
  capability: "capabilities",
  hypothesis: "hypotheses",
  goal: "goals",
  action: "actions",
  constraint: "constraints",
  failure: "failures",
};

export const TRUST_RANK: Record<string, number> = {
  unclassified: 1,
  claim: 1,
  evidence: 2,
  verified: 3,
};

export function isRecord(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value) &&
    !isLosslessInt(value);
}

export function cpLength(text: string): number {
  return Array.from(text).length;
}

export function cpSlice(text: string, limit: number): string {
  if (limit <= 0) return "";
  const chars = Array.from(text);
  return chars.length <= limit ? text : chars.slice(0, limit).join("");
}

export function cpSliceEnd(text: string, limit: number): string {
  if (limit <= 0) return "";
  const chars = Array.from(text);
  return chars.length <= limit ? text : chars.slice(text.length - limit).join("");
}

export function collapseWhitespace(text: string): string {
  return text.trim().split(/\s+/u).filter(Boolean).join(" ");
}

export function isAgentActor(actor: unknown): boolean {
  return actor === "agent" || (typeof actor === "string" && actor.startsWith("agent:"));
}

const INSTANT_RE =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|[+-]\d{2}:?\d{2})?$/;
const instantCache = new Map<string, bigint>();

/** ISO datetime to microseconds since the epoch; preserves Python's tz-aware comparisons. */
export function instantMicros(value: unknown): bigint {
  if (typeof value !== "string") return 0n;
  const cached = instantCache.get(value);
  if (cached !== undefined) return cached;
  const match = INSTANT_RE.exec(value);
  if (!match) {
    const fallback = Date.parse(value);
    const result = Number.isFinite(fallback) ? BigInt(fallback) * 1000n : 0n;
    instantCache.set(value, result);
    return result;
  }
  const [, year, month, day, hour, minute, second, fraction, zone] = match;
  const ms = Date.UTC(
    Number(year), Number(month) - 1, Number(day),
    Number(hour), Number(minute), Number(second),
  );
  let micros = BigInt(ms) * 1000n;
  if (fraction) {
    micros += BigInt((fraction + "000000").slice(0, 6));
  }
  if (zone && zone !== "Z") {
    const sign = zone.startsWith("-") ? -1 : 1;
    const digits = zone.replace(":", "");
    const offsetHours = Number(digits.slice(1, 3));
    const offsetMinutes = Number(digits.slice(3, 5));
    micros -= BigInt(sign * (offsetHours * 60 + offsetMinutes) * 60) * 1_000_000n;
  }
  instantCache.set(value, micros);
  return micros;
}

export function isValidAt(record: Fields, moment: bigint): boolean {
  const from = record["valid_from"];
  if (typeof from === "string" && moment < instantMicros(from)) return false;
  const expires = record["expires_at"];
  return typeof expires !== "string" || moment <= instantMicros(expires);
}

export function recordMap(snapshot: Snapshot, collection: string): Record<string, Fields> {
  const value = snapshot[collection];
  return isRecord(value) ? value as Record<string, Fields> : {};
}

export function valuesOf(snapshot: Snapshot, collection: string): Fields[] {
  return Object.values(recordMap(snapshot, collection));
}

export function recordOf(snapshot: Snapshot, kind: string): Record<string, Fields> {
  return recordMap(snapshot, KIND_COLLECTIONS[kind] ?? kind);
}

function pyNumber(value: number): string {
  if (!Number.isFinite(value)) return "null";
  if (Number.isInteger(value)) return String(value);
  return JSON.stringify(value);
}

export function canonicalJson(value: unknown, sortKeys = true): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") return pyNumber(value);
  if (typeof value === "string") return JSON.stringify(value);
  if (isLosslessInt(value)) return losslessIntText(value);
  if (Array.isArray(value)) {
    return "[" + value.map((item) => canonicalJson(item, sortKeys)).join(",") + "]";
  }
  if (isRecord(value)) {
    const keys = Object.keys(value);
    if (sortKeys) keys.sort();
    const parts: string[] = [];
    for (const key of keys) {
      const item = value[key];
      if (item === undefined) continue;
      parts.push(JSON.stringify(key) + ":" + canonicalJson(item, sortKeys));
    }
    return "{" + parts.join(",") + "}";
  }
  return JSON.stringify(String(value));
}

/** Pydantic model_dump(mode="json", exclude_none=True) equivalent for record tokens. */
export function serializableRecord(record: Fields): Fields {
  const output: Fields = {};
  for (const [key, value] of Object.entries(record)) {
    if (value === null || value === undefined) {
      if (key === "content" || key === "attributes") output[key] = value;
      continue;
    }
    if (key === "provenance" && isRecord(value)) {
      const provenance: Fields = {};
      for (const [pkey, pvalue] of Object.entries(value)) {
        if (pvalue !== null && pvalue !== undefined) provenance[pkey] = pvalue;
      }
      output[key] = provenance;
      continue;
    }
    output[key] = value;
  }
  return output;
}

export function provenanceOf(record: Fields): Fields {
  const value = record["provenance"];
  return isRecord(value) ? value : {};
}

export function trustOf(record: Fields): string {
  const status = provenanceOf(record)["epistemic_status"];
  return typeof status === "string" ? status : "unclassified";
}
