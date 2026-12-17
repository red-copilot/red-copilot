/** Command line entry point for the legacy trace-run audit engine. */

import {lstatSync, readFileSync} from "node:fs";
import {join, resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {auditDirectory} from "../integrity/audit.mts";
import {isRecord} from "./json.mts";
import {auditLegacy} from "./legacy.mts";
import type {LegacyAuditOptions, PrefetchedEntry} from "./legacy.mts";
import {AuditRpcEngine, encodeError} from "./rpc.mts";
import {defaultLimits} from "./types.mts";
import type {AuditLimits, AuditReport} from "./types.mts";

const USAGE = "Usage: harness-audit [OPTIONS] RUN_DIRECTORY\n";
const DISPATCH_MARKER = '{"dispatch":"core"}\n';
const EXIT_CODES: Record<string, number> = {
  consistent: 0,
  contradictory: 1,
  incomplete: 2,
};

export interface CliIo {
  stdout(text: string): void;
  stderr(text: string): void;
}

const DEFAULT_IO: CliIo = {
  stdout: (text) => {
    process.stdout.write(text);
  },
  stderr: (text) => {
    process.stderr.write(text);
  },
};

interface ParsedArguments {
  adapter: boolean;
  request: string | null;
  runName: string | null;
  limits: AuditLimits;
  directory: string | null;
}

function parseIntegerArgument(value: string): number | null {
  if (!/^[+-]?\d+$/.test(value)) return null;
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) return null;
  return parsed;
}

function parseArguments(args: readonly string[]): ParsedArguments | null {
  const parsed: ParsedArguments = {
    adapter: false,
    request: null,
    runName: null,
    limits: defaultLimits(),
    directory: null,
  };
  const positional: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg === "--help" || arg === "-h") return null;
    if (arg === "--adapter") {
      parsed.adapter = true;
      continue;
    }
    if (
      arg === "--request" ||
      arg === "--run-name" ||
      arg === "--max-input-bytes" ||
      arg === "--max-trace-events" ||
      arg === "--max-jsonl-line-bytes" ||
      arg === "--max-evidence-bytes"
    ) {
      const value = args[index + 1];
      if (value === undefined) return null;
      index += 1;
      if (arg === "--request") {
        parsed.request = value;
        continue;
      }
      if (arg === "--run-name") {
        parsed.runName = value;
        continue;
      }
      const limit = parseIntegerArgument(value);
      if (limit === null) return null;
      if (arg === "--max-input-bytes") parsed.limits.max_input_bytes = limit;
      else if (arg === "--max-trace-events") parsed.limits.max_trace_events = limit;
      else if (arg === "--max-jsonl-line-bytes") {
        parsed.limits.max_jsonl_line_bytes = limit;
      } else parsed.limits.max_evidence_bytes = limit;
      continue;
    }
    if (arg.startsWith("-")) return null;
    positional.push(arg);
  }
  if (positional.length !== 1) return null;
  parsed.directory = positional[0]!;
  return parsed;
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

function readPrefetchedEntries(path: string): readonly PrefetchedEntry[] | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    return null;
  }
  if (!isRecord(parsed) || !Array.isArray(parsed["entries"])) return null;
  return parsed["entries"] as PrefetchedEntry[];
}

function exitCodeFor(status: string): number {
  return EXIT_CODES[status] ?? 2;
}

export function runCli(args: readonly string[], io: CliIo = DEFAULT_IO): number {
  if (args.includes("--help") || args.includes("-h")) {
    io.stderr(USAGE);
    return 0;
  }
  const parsed = parseArguments(args);
  if (parsed === null || parsed.directory === null) {
    io.stderr(USAGE);
    return 2;
  }
  const directory = parsed.directory;
  let prefetched: readonly PrefetchedEntry[] | undefined;
  if (parsed.request !== null) {
    const entries = readPrefetchedEntries(parsed.request);
    if (entries === null) {
      io.stderr("invalid audit request\n");
      return 2;
    }
    prefetched = entries;
  }
  const legacyOptions: LegacyAuditOptions = {limits: parsed.limits};
  if (parsed.runName !== null) legacyOptions.run_name = parsed.runName;
  if (prefetched !== undefined) legacyOptions.prefetched = prefetched;

  const writeReport = (report: AuditReport | ReturnType<typeof auditDirectory>): number => {
    io.stdout(JSON.stringify(report, null, 2) + "\n");
    return exitCodeFor(report.status);
  };

  if (parsed.adapter && hasCoreFiles(directory)) {
    io.stdout(DISPATCH_MARKER);
    return 3;
  }
  if (!parsed.adapter && hasCoreFiles(directory)) {
    return writeReport(auditDirectory(directory));
  }
  const outcome = auditLegacy(directory, legacyOptions);
  if (outcome.kind === "core") {
    if (parsed.adapter) {
      io.stdout(DISPATCH_MARKER);
      return 3;
    }
    return writeReport(auditDirectory(directory));
  }
  return writeReport(outcome.report);
}

function serveRpc(): void {
  const engine = new AuditRpcEngine();
  let buffer = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => {
    buffer += chunk;
    let index = buffer.indexOf("\n");
    while (index !== -1) {
      const line = buffer.slice(0, index);
      buffer = buffer.slice(index + 1);
      index = buffer.indexOf("\n");
      if (!line.trim()) continue;
      let id: unknown = null;
      let response: Record<string, unknown>;
      try {
        const request = JSON.parse(line) as Record<string, unknown>;
        id = request["id"] ?? null;
        response = {id, ok: true, result: engine.handle(String(request["op"]), request["args"])};
      } catch (error) {
        response = {id, ok: false, error: encodeError(error)};
      }
      process.stdout.write(JSON.stringify(response) + "\n");
    }
  });
  const shutdown = () => process.exit(0);
  process.stdin.on("end", shutdown);
  process.on("SIGTERM", shutdown);
  process.on("SIGINT", shutdown);
}

function isDirectEntry(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  return resolve(entry) === fileURLToPath(import.meta.url);
}

if (isDirectEntry()) {
  if (process.argv.includes("--rpc")) serveRpc();
  else process.exitCode = runCli(process.argv.slice(2));
}
