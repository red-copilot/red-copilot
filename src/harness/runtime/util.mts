import {closeSync, constants, fstatSync, fsyncSync, openSync} from "node:fs";

export type Fields = Record<string, unknown>;

export class ValueError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ValueError";
  }
}

export class RuntimeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RuntimeError";
  }
}

export class FileNotFoundError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FileNotFoundError";
  }
}

export class OsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "OSError";
  }
}

export function isRecord(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function intOrNull(value: unknown): number | null {
  if (typeof value !== "number" || !Number.isInteger(value)) return null;
  return value;
}

export function asNumber(value: unknown): number {
  return typeof value === "number" ? value : Number(value);
}

export function pythonRound(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

export function fsyncDirectory(path: string): void {
  const directoryFlag = (constants as Record<string, number>)["O_DIRECTORY"];
  if (directoryFlag === undefined) {
    throw new OsError("platform does not support directory fsync");
  }
  let descriptor: number | null = null;
  try {
    descriptor = openSync(
      path,
      constants.O_RDONLY | directoryFlag | (constants.O_NOFOLLOW ?? 0),
    );
    if (!fstatSync(descriptor).isDirectory()) {
      throw new OsError("directory fsync target is not a directory");
    }
    // fsync through the directory descriptor is the durability barrier.
    fsyncSync(descriptor);
  } catch (error) {
    throw wrapOsError(error);
  } finally {
    if (descriptor !== null) closeSync(descriptor);
  }
}

export function wrapOsError(error: unknown): OsError {
  if (error instanceof OsError) return error;
  if (error instanceof Error) return new OsError(error.message);
  return new OsError(String(error));
}

export function canonicalJson(value: unknown): string {
  if (value === null || value === undefined) return "null";
  if (typeof value === "number" || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "string") return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  }
  if (isRecord(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(String(value));
}

export function codePointSlice(text: string, limit: number): string {
  if (limit <= 0) return "";
  const points = Array.from(text);
  if (points.length <= limit) return text;
  return points.slice(0, limit).join("");
}

export function codePointLength(text: string): number {
  return Array.from(text).length;
}

export function pythonRepr(value: unknown): string {
  if (value === null || value === undefined) return "None";
  if (typeof value === "boolean") return value ? "True" : "False";
  if (typeof value === "string") return `'${value.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;
  if (typeof value === "number") return String(value);
  if (Array.isArray(value)) return `[${value.map((item) => pythonRepr(item)).join(", ")}]`;
  if (isRecord(value)) {
    const keys = Object.keys(value).sort();
    return `{${keys
      .map((key) => `${pythonRepr(key)}: ${pythonRepr(value[key])}`)
      .join(", ")}}`;
  }
  return String(value);
}
