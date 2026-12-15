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

export function relativePath(rootInput: string, childInput: string): string {
  const root = normalizePosixPath(rootInput);
  const child = normalizePosixPath(childInput);
  if (root === ".") return child.startsWith("./") ? child.slice(2) : child;
  if (root === "/" || root === "//") {
    return child.startsWith("/") ? child.replace(/^\/+/, "") : child;
  }
  if (child === root) return ".";
  if (child.startsWith(root + "/")) return child.slice(root.length + 1);
  return child;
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
