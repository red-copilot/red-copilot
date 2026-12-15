import {createHash, randomUUID} from "node:crypto";
import {resolve} from "node:path";
import {fileURLToPath} from "node:url";
import {TEXT_MEASUREMENT} from "../metrics.mts";
import {readPuzzles, requireValid} from "./input.mts";
import {solve} from "./solver.mts";

export function main(inputArgs: string[]): number {
  const args = [...inputArgs];
  try {
    const measure = args[0] === "--measure";
    if (measure) args.shift();
    const plain = args[0] === "--text";
    if (plain) args.shift();
    requireValid(args.length <= 1 && (!plain || (args.length === 1 && args[0] !== "--demo")),
      "用法 ./run.sh [--measure] [--demo | 题包.json | - | --text 文件或-]");
    const arg = args[0] ?? "--demo";
    const path = arg === "--demo" ? fileURLToPath(new URL("./demo.json", import.meta.url)) : arg;
    const puzzles = readPuzzles(path, plain);
    const started = performance.now();
    const report = solve(puzzles);
    const duration_ms = performance.now() - started;
    // A measurement is local telemetry. Do not persist candidates or treat an
    // absent answer key as a negative verification result.
    const output = measure ? {
      schema_version:TEXT_MEASUREMENT,
      run_id:randomUUID(),
      task_id:createHash("sha256").update(JSON.stringify(puzzles)).digest("hex"),
      total:report.total,
      verified:report.verified,
      success:puzzles.every(p => p.answerSha256) ? report.total === report.verified : null,
      metrics:{duration_ms, total_tokens:0, cost_usd:0, ...report.stats},
    } : report;
    process.stdout.write(JSON.stringify(output, null, 2) + "\n");
    return 0;
  } catch (error) {
    const message = error instanceof SyntaxError ? "JSON 格式错误" :
      error instanceof Error && !("code" in error) ? error.message : "无法读取或解析题包";
    process.stderr.write(message + "\n");
    return 2;
  }
}

function isDirectEntry(): boolean {
  const entry = process.argv[1];
  return entry !== undefined && resolve(entry) === fileURLToPath(import.meta.url);
}

if (isDirectEntry()) process.exitCode = main(process.argv.slice(2));
