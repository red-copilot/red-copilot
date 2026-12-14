import {auditDirectory} from "./audit.mts";

const args = process.argv.slice(2);
if (args.length !== 1 || args[0] === "--help" || args[0] === "-h") {
  process.stderr.write("Usage: harness-integrity RUN_DIRECTORY\n");
  process.exitCode = args.length === 1 ? 0 : 2;
} else {
  const report = auditDirectory(args[0]!);
  process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  process.exitCode = {consistent:0, contradictory:1, incomplete:2}[report.status];
}
