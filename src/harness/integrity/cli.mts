import {resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {auditDirectory} from "./audit.mts";

export function main(args: string[]): number {
  if (args.length !== 1 || args[0] === "--help" || args[0] === "-h") {
    process.stderr.write("Usage: harness-integrity RUN_DIRECTORY\n");
    return args.length === 1 ? 0 : 2;
  }
  const report = auditDirectory(args[0]!);
  process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  return {consistent: 0, contradictory: 1, incomplete: 2}[report.status] ?? 2;
}

function isDirectEntry(): boolean {
  const entry = process.argv[1];
  return entry !== undefined && resolve(entry) === fileURLToPath(import.meta.url);
}

if (isDirectEntry()) process.exitCode = main(process.argv.slice(2));
