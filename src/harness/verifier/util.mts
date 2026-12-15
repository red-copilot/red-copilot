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

export function verifierError(message: string): Error {
  return errorWithName("VerifierError", message);
}

export function valueError(message: string): Error {
  return errorWithName("ValueError", message);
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

export function resolvePath(raw: string): string {
  const normalized = normalizePosixPath(raw);
  try {
    return realpathSync(normalized);
  } catch {
    return resolve(normalized);
  }
}

export function absolutePath(raw: string): string {
  return resolve(normalizePosixPath(raw));
}

export function isRelativeTo(childInput: string, parentInput: string): boolean {
  const child = normalizePosixPath(childInput);
  const parent = normalizePosixPath(parentInput);
  if (child === parent) return true;
  if (parent === "/" || parent === "//") {
    return child.startsWith("/") && child !== "/" && child !== "//";
  }
  return child.startsWith(parent + "/");
}

export function relativeTo(childInput: string, parentInput: string): string {
  const child = normalizePosixPath(childInput);
  const parent = normalizePosixPath(parentInput);
  if (child === parent) return ".";
  if (!isRelativeTo(child, parent)) {
    throw valueError(`${child} is not inside ${parent}`);
  }
  if (parent === "/" || parent === "//") return child.slice(1);
  return child.slice(parent.length + 1);
}

export function isSameOrUnder(childInput: string, parentInput: string): boolean {
  return isRelativeTo(childInput, parentInput);
}

export function isStrictlyUnder(childInput: string, parentInput: string): boolean {
  const child = normalizePosixPath(childInput);
  const parent = normalizePosixPath(parentInput);
  return child !== parent && isRelativeTo(child, parent);
}
