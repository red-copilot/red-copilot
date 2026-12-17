import {lstatSync} from "node:fs";
import {join} from "node:path";
import {auditDirectory} from "../integrity/audit.mts";
import {isRecord} from "./json.mts";
import {auditLegacy} from "./legacy.mts";
import type {LegacyAuditOptions, PrefetchedEntry} from "./legacy.mts";
import {defaultLimits} from "./types.mts";
import type {AuditLimits} from "./types.mts";

class RpcError extends Error {
  readonly errorName: string;

  constructor(name: string, message: string) {
    super(message);
    this.name = name;
    this.errorName = name;
  }
}

function limitsFrom(value: unknown): AuditLimits {
  const limits = defaultLimits();
  if (!isRecord(value)) return limits;
  for (const key of Object.keys(limits) as Array<keyof AuditLimits>) {
    const raw = value[key];
    if (typeof raw === "number" && Number.isFinite(raw)) limits[key] = raw;
  }
  return limits;
}

function prefetchedFrom(value: unknown): readonly PrefetchedEntry[] | undefined {
  if (value === null || value === undefined) return undefined;
  if (!Array.isArray(value)) {
    throw new RpcError("ValueError", "invalid prefetched audit entries");
  }
  const entries: PrefetchedEntry[] = [];
  for (const raw of value) {
    if (!isRecord(raw)) {
      throw new RpcError("ValueError", "invalid prefetched audit entry");
    }
    entries.push(raw as unknown as PrefetchedEntry);
  }
  return entries;
}

function hasCoreFiles(directory: string): boolean {
  for (const name of ["core.db", "core.db-wal"]) {
    try {
      const info = lstatSync(join(directory, name), {
        bigint: true,
        throwIfNoEntry: false,
      });
      if (info !== undefined) return true;
    } catch {
      // An unreadable entry behaves like an absent one for dispatch purposes.
    }
  }
  return false;
}

export class AuditRpcEngine {
  handle(op: string, args: unknown): unknown {
    const data = isRecord(args) ? args : {};
    switch (op) {
      case "ping":
        return {ok: true};
      case "run_core":
        return auditDirectory(String(data["run_dir"] ?? ""));
      case "run_legacy": {
        const runDir = String(data["run_dir"] ?? "");
        if (hasCoreFiles(runDir)) return {dispatch: "core"};
        const options: LegacyAuditOptions = {limits: limitsFrom(data["limits"])};
        if (typeof data["run_name"] === "string") options.run_name = data["run_name"];
        const prefetched = prefetchedFrom(data["prefetched"]);
        if (prefetched !== undefined) options.prefetched = prefetched;
        const outcome = auditLegacy(runDir, options);
        if (outcome.kind === "core") return {dispatch: "core"};
        return {dispatch: null, report: outcome.report};
      }
      default:
        throw new RpcError("ValueError", `unknown operation: ${op}`);
    }
  }
}

export function encodeError(error: unknown): {name: string; message: string} {
  if (error instanceof RpcError) return {name: error.errorName, message: error.message};
  if (error instanceof Error) return {name: error.name || "Error", message: error.message};
  return {name: "Error", message: String(error)};
}
