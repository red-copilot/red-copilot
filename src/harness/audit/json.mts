/** Python-json-compatible parsing and comparison helpers for the audit engine.
 *
 * The legacy auditor ran on Python's ``json`` module. Its saved-run edge cases
 * (NaN/Infinity constants in result documents, finite-only floats in JSONL,
 * integer-vs-float token kinds, and bool/number equality) are observable in
 * the audit report, so this module reproduces them without third-party code.
 */

import type {Fields} from "./types.mts";

export class JsonError extends Error {}

export type NumberKind = "int" | "float";

export interface ParseOptions {
  allowConstants?: boolean | undefined;
  rejectNonFinite?: boolean | undefined;
}

const numberKinds = new WeakMap<object, Map<string, NumberKind>>();

export function isRecord(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function codePointLength(value: string): number {
  return Array.from(value).length;
}

export function pyGet(record: Fields, key: string): unknown {
  return Object.hasOwn(record, key) ? record[key] : null;
}

export function pyTruthy(value: unknown): boolean {
  if (value === null || value === undefined) return false;
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return value !== 0;
  if (typeof value === "string") return value.length > 0;
  if (Array.isArray(value)) return value.length > 0;
  if (typeof value === "object") return Object.keys(value).length > 0;
  return true;
}

/** Python ``==`` over JSON values: booleans are numeric and ints equal floats. */
export function pyEqual(a: unknown, b: unknown): boolean {
  const left = a === undefined ? null : a;
  const right = b === undefined ? null : b;
  if (left === null || right === null) return left === null && right === null;
  if (typeof left === "boolean" || typeof right === "boolean") {
    if (typeof left === "boolean" && typeof right === "boolean") return left === right;
    if (typeof left === "boolean" && typeof right === "number") {
      return (left ? 1 : 0) === right;
    }
    if (typeof left === "number" && typeof right === "boolean") {
      return left === (right ? 1 : 0);
    }
    return false;
  }
  if (typeof left === "number" || typeof right === "number") {
    return typeof left === "number" && typeof right === "number" && left === right;
  }
  if (typeof left === "string" || typeof right === "string") {
    return typeof left === "string" && typeof right === "string" && left === right;
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right)) return false;
    if (left.length !== right.length) return false;
    return left.every((item, index) => pyEqual(item, right[index]));
  }
  if (isRecord(left) && isRecord(right)) {
    const leftKeys = Object.keys(left);
    const rightKeys = Object.keys(right);
    if (leftKeys.length !== rightKeys.length) return false;
    for (const key of leftKeys) {
      if (!Object.hasOwn(right, key)) return false;
      if (!pyEqual(left[key], right[key])) return false;
    }
    return true;
  }
  return false;
}

/** True when the value came from a JSON integer token (or a synthetic integer). */
export function isPythonInt(value: unknown, container?: Fields, key?: string): boolean {
  if (typeof value !== "number") return false;
  if (container !== undefined && key !== undefined) {
    const kind = numberKinds.get(container)?.get(key);
    if (kind !== undefined) return kind === "int";
  }
  return Number.isFinite(value) && Number.isInteger(value);
}

export function decodeJsonBytes(bytes: Buffer): string {
  if (
    bytes.length >= 4 &&
    ((bytes[0] === 0xff && bytes[1] === 0xfe && bytes[2] === 0x00 && bytes[3] === 0x00) ||
      (bytes[0] === 0x00 && bytes[1] === 0x00 && bytes[2] === 0xfe && bytes[3] === 0xff))
  ) {
    throw new JsonError("unsupported UTF-32 JSON input");
  }
  if (bytes.length >= 2) {
    if (bytes[0] === 0xff && bytes[1] === 0xfe) {
      return decodeUtf16(bytes.subarray(2), true);
    }
    if (bytes[0] === 0xfe && bytes[1] === 0xff) {
      return decodeUtf16(bytes.subarray(2), false);
    }
  }
  const body =
    bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf
      ? bytes.subarray(3)
      : bytes;
  try {
    return new TextDecoder("utf-8", {fatal: true, ignoreBOM: true}).decode(body);
  } catch {
    throw new JsonError("invalid UTF-8 JSON input");
  }
}

function decodeUtf16(body: Buffer, littleEndian: boolean): string {
  if (body.length % 2 !== 0) throw new JsonError("invalid UTF-16 JSON input");
  const raw = Buffer.from(body);
  const swapped = littleEndian ? raw : raw.swap16();
  try {
    return new TextDecoder("utf-16le", {fatal: true, ignoreBOM: true}).decode(swapped);
  } catch {
    throw new JsonError("invalid UTF-16 JSON input");
  }
}

export function parseJsonBytes(bytes: Buffer, options: ParseOptions = {}): unknown {
  return parseJsonText(decodeJsonBytes(bytes), options);
}

export function parseJsonText(text: string, options: ParseOptions = {}): unknown {
  return new Parser(text, options).parse();
}

interface ParserSettings {
  allowConstants: boolean;
  rejectNonFinite: boolean;
}

class Parser {
  private readonly text: string;
  private readonly settings: ParserSettings;
  private index = 0;
  private pendingNumberKind: NumberKind | null = null;

  constructor(text: string, options: ParseOptions) {
    this.text = text;
    this.settings = {
      allowConstants: options.allowConstants ?? false,
      rejectNonFinite: options.rejectNonFinite ?? true,
    };
  }

  parse(): unknown {
    this.skipWhitespace();
    const value = this.parseValue();
    this.skipWhitespace();
    if (this.index !== this.text.length) throw new JsonError("trailing JSON data");
    return value;
  }

  private skipWhitespace(): void {
    while (this.index < this.text.length) {
      const ch = this.text[this.index];
      if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") this.index += 1;
      else break;
    }
  }

  private parseValue(): unknown {
    this.pendingNumberKind = null;
    if (this.index >= this.text.length) throw new JsonError("unexpected end of JSON");
    const ch = this.text[this.index];
    if (ch === '"') return this.parseString();
    if (ch === "{") return this.parseObject();
    if (ch === "[") return this.parseArray();
    if (ch === "t") {
      this.expectLiteral("true");
      return true;
    }
    if (ch === "f") {
      this.expectLiteral("false");
      return false;
    }
    if (ch === "n") {
      this.expectLiteral("null");
      return null;
    }
    if (ch === "N") {
      this.expectLiteral("NaN");
      if (!this.settings.allowConstants) throw new JsonError("NaN is not allowed");
      this.pendingNumberKind = "float";
      return Number.NaN;
    }
    if (ch === "I") {
      this.expectLiteral("Infinity");
      if (!this.settings.allowConstants) throw new JsonError("Infinity is not allowed");
      this.pendingNumberKind = "float";
      return Number.POSITIVE_INFINITY;
    }
    if (ch === "-") {
      if (this.text.startsWith("-Infinity", this.index)) {
        if (!this.settings.allowConstants) throw new JsonError("-Infinity is not allowed");
        this.index += "-Infinity".length;
        this.pendingNumberKind = "float";
        return Number.NEGATIVE_INFINITY;
      }
      return this.parseNumber();
    }
    if (ch !== undefined && ch >= "0" && ch <= "9") return this.parseNumber();
    throw new JsonError("invalid JSON value");
  }

  private expectLiteral(literal: string): void {
    if (!this.text.startsWith(literal, this.index)) {
      throw new JsonError("invalid JSON literal");
    }
    this.index += literal.length;
  }

  private parseString(): string {
    if (this.text[this.index] !== '"') throw new JsonError("expected string");
    this.index += 1;
    const parts: string[] = [];
    let start = this.index;
    while (this.index < this.text.length) {
      const ch = this.text[this.index];
      if (ch === '"') {
        parts.push(this.text.slice(start, this.index));
        this.index += 1;
        return parts.join("");
      }
      if (ch === "\\") {
        parts.push(this.text.slice(start, this.index));
        this.index += 1;
        if (this.index >= this.text.length) throw new JsonError("unterminated escape");
        const escape = this.text[this.index];
        this.index += 1;
        switch (escape) {
          case '"':
            parts.push('"');
            break;
          case "\\":
            parts.push("\\");
            break;
          case "/":
            parts.push("/");
            break;
          case "b":
            parts.push("\b");
            break;
          case "f":
            parts.push("\f");
            break;
          case "n":
            parts.push("\n");
            break;
          case "r":
            parts.push("\r");
            break;
          case "t":
            parts.push("\t");
            break;
          case "u": {
            const hex = this.text.slice(this.index, this.index + 4);
            if (!/^[0-9a-fA-F]{4}$/.test(hex)) throw new JsonError("invalid unicode escape");
            parts.push(String.fromCharCode(Number.parseInt(hex, 16)));
            this.index += 4;
            break;
          }
          default:
            throw new JsonError("invalid escape");
        }
        start = this.index;
        continue;
      }
      if (ch !== undefined && ch.charCodeAt(0) < 0x20) {
        throw new JsonError("raw control character in string");
      }
      this.index += 1;
    }
    throw new JsonError("unterminated string");
  }

  private parseObject(): Fields {
    this.index += 1;
    const result: Fields = {};
    const kinds = new Map<string, NumberKind>();
    this.skipWhitespace();
    if (this.text[this.index] === "}") {
      this.index += 1;
      return result;
    }
    for (;;) {
      this.skipWhitespace();
      if (this.text[this.index] !== '"') throw new JsonError("expected object key");
      const key = this.parseString();
      this.skipWhitespace();
      if (this.text[this.index] !== ":") throw new JsonError("expected colon");
      this.index += 1;
      this.skipWhitespace();
      const value = this.parseValue();
      if (typeof value === "number" && this.pendingNumberKind !== null) {
        kinds.set(key, this.pendingNumberKind);
      } else {
        kinds.delete(key);
      }
      if (key === "__proto__") {
        Object.defineProperty(result, key, {
          value,
          writable: true,
          enumerable: true,
          configurable: true,
        });
      } else {
        result[key] = value;
      }
      this.skipWhitespace();
      const ch = this.text[this.index];
      if (ch === ",") {
        this.index += 1;
        continue;
      }
      if (ch === "}") {
        this.index += 1;
        if (kinds.size > 0) numberKinds.set(result, kinds);
        return result;
      }
      throw new JsonError("invalid object");
    }
  }

  private parseArray(): unknown[] {
    this.index += 1;
    const result: unknown[] = [];
    this.skipWhitespace();
    if (this.text[this.index] === "]") {
      this.index += 1;
      return result;
    }
    for (;;) {
      this.skipWhitespace();
      result.push(this.parseValue());
      this.skipWhitespace();
      const ch = this.text[this.index];
      if (ch === ",") {
        this.index += 1;
        continue;
      }
      if (ch === "]") {
        this.index += 1;
        return result;
      }
      throw new JsonError("invalid array");
    }
  }

  private parseNumber(): number {
    const start = this.index;
    if (this.text[this.index] === "-") this.index += 1;
    const first = this.text[this.index];
    if (first === undefined) throw new JsonError("invalid number");
    if (first === "0") {
      this.index += 1;
      const next = this.text[this.index];
      if (next !== undefined && next >= "0" && next <= "9") {
        throw new JsonError("leading zero in number");
      }
    } else if (first >= "1" && first <= "9") {
      this.index += 1;
      while (this.index < this.text.length) {
        const ch = this.text[this.index];
        if (ch !== undefined && ch >= "0" && ch <= "9") this.index += 1;
        else break;
      }
    } else {
      throw new JsonError("invalid number");
    }
    let floating = false;
    if (this.text[this.index] === ".") {
      floating = true;
      this.index += 1;
      const digitStart = this.index;
      while (this.index < this.text.length) {
        const ch = this.text[this.index];
        if (ch !== undefined && ch >= "0" && ch <= "9") this.index += 1;
        else break;
      }
      if (this.index === digitStart) throw new JsonError("missing fraction digits");
    }
    const exponent = this.text[this.index];
    if (exponent === "e" || exponent === "E") {
      floating = true;
      this.index += 1;
      const sign = this.text[this.index];
      if (sign === "+" || sign === "-") this.index += 1;
      const digitStart = this.index;
      while (this.index < this.text.length) {
        const ch = this.text[this.index];
        if (ch !== undefined && ch >= "0" && ch <= "9") this.index += 1;
        else break;
      }
      if (this.index === digitStart) throw new JsonError("missing exponent digits");
    }
    const token = this.text.slice(start, this.index);
    let value = Number(token);
    if (floating) {
      if (this.settings.rejectNonFinite && !Number.isFinite(value)) {
        throw new JsonError("non-finite JSON number");
      }
      this.pendingNumberKind = "float";
    } else {
      if (value === 0) value = 0;
      this.pendingNumberKind = "int";
    }
    return value;
  }
}
