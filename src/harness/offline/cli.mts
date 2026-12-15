import {spawnSync} from "node:child_process";
import {resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {summarizeExport} from "./events.mts";
import {compare} from "./metrics.mts";
import {ReportError} from "./contract.mts";
import {fullReport, readResult} from "./report.mts";

const usage = `Usage: npm start -- COMMAND [ARGS]
  solve [--measure] [--demo | FILE | - | --text FILE|-]   Isolated Linux text puzzles
  report [--full] RUN_DIR                     Saved result summary or full report
  compare RUN_DIR RUN_DIR [RUN_DIR ...]       Resource variation for one task
  events FILE.csv                             Aggregate recorded event intervals
  audit RUN_DIR                               SQLite ledger integrity check`;

function* results(paths: string[]) {
  for (const path of paths) yield readResult(path);
}

export async function main([command, ...args]: string[]): Promise<number> {
  if (!command || command === "--help" || command === "-h") {
    process.stdout.write(usage + "\n");
    return 0;
  }
  if (command === "solve" || (command === "audit" && args.length === 1)) {
    // Keep the existing namespace launcher and standalone audit entry point.
    // No task content is interpreted as a command or passed through a shell.
    const solve = command === "solve";
    const path = fileURLToPath(new URL(solve ? "../../../examples/offline-ctf/run.sh" :
      "../integrity/engine.mjs", import.meta.url));
    const child = spawnSync(solve ? path : process.execPath,
      solve ? args : ["--disable-warning=ExperimentalWarning", path, ...args],
      {env:{PATH:"/usr/bin:/bin", LANG:"C.UTF-8"}, stdio:"inherit"});
    if (child.status === null) throw new ReportError("Offline entry point unavailable");
    return child.status;
  }
  if (command === "report" && args.length === 2 && args[0] === "--full") {
    process.stdout.write(fullReport(readResult(args[1]!)) + "\n");
    return 0;
  }
  let output;
  if (command === "events" && args.length === 1) output = await summarizeExport(args[0]!);
  else if (command === "report" && args.length === 1) output = readResult(args[0]!).summary;
  else if (command === "compare" && args.length >= 2 && args.length <= 32) output = compare(results(args));
  else throw new ReportError(usage);
  process.stdout.write(JSON.stringify(output, null, 2) + "\n");
  return 0;
}

async function runCli(args: string[]): Promise<number> {
  try {
    return await main(args);
  } catch (error) {
    const message = error instanceof ReportError ? error.message : "Could not read a valid result.json";
    process.stderr.write(message + "\n");
    return 2;
  }
}

function isDirectEntry(): boolean {
  const entry = process.argv[1];
  return entry !== undefined && resolve(entry) === fileURLToPath(import.meta.url);
}

if (isDirectEntry()) {
  process.exitCode = await runCli(process.argv.slice(2));
}
