import {realpathSync} from "node:fs";
import {resolve} from "node:path";

export type Fields = Record<string, unknown>;

export function isRecord(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function errorWithName(name: string, message: string): Error {
  const error = new Error(message);
  error.name = name;
  return error;
}

export function agentError(message: string): Error {
  return errorWithName("AgentError", message);
}

export function valueError(message: string): Error {
  return errorWithName("ValueError", message);
}

export function joinPath(base: string, ...parts: string[]): string {
  let result = base === "" ? "." : base;
  for (const part of parts) {
    if (part === "" || part === ".") continue;
    if (part.startsWith("/")) {
      result = part;
      continue;
    }
    if (result === "." || result === "") result = part;
    else if (result === "/" || result === "//") result = result + part;
    else result = result.endsWith("/") ? result + part : result + "/" + part;
  }
  return result;
}

export function normalizePosixPath(raw: string): string {
  if (raw === "") return ".";
  const absolute = raw.startsWith("/");
  const parts = raw.split("/").filter((part) => part !== "" && part !== ".");
  if (absolute) {
    if (parts.length === 0) {
      return raw.startsWith("//") && !raw.startsWith("///") ? "//" : "/";
    }
    return "/" + parts.join("/");
  }
  return parts.length > 0 ? parts.join("/") : ".";
}

export function resolvePath(raw: string): string {
  const normalized = normalizePosixPath(raw);
  try {
    return realpathSync(normalized);
  } catch {
    return resolve(normalized);
  }
}

export function pythonPathName(raw: string): string {
  const normalized = normalizePosixPath(raw);
  if (normalized === "." || normalized === "/" || normalized === "//") return "";
  const trimmed = normalized.endsWith("/") ? normalized.slice(0, -1) : normalized;
  return trimmed.split("/").pop() ?? "";
}
