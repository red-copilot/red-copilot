import {fileURLToPath} from "node:url";
import {readPuzzles, requireValid} from "./input.mts";
import {solve} from "./solver.mts";

const args = process.argv.slice(2);
try {
  const plain = args[0] === "--text";
  if (plain) args.shift();
  requireValid(args.length <= 1 && (!plain || (args.length === 1 && args[0] !== "--demo")),
    "用法 ./run.sh [--demo | 题包.json | - | --text 文件或-]");
  const arg = args[0] ?? "--demo";
  const path = arg === "--demo" ? fileURLToPath(new URL("./demo.json", import.meta.url)) : arg;
  const report = await solve(readPuzzles(path, plain));
  process.stdout.write(JSON.stringify(report, null, 2) + "\n");
} catch (error) {
  const message = error instanceof SyntaxError ? "JSON 格式错误" :
    error instanceof Error && !("code" in error) ? error.message : "无法读取题包或启动解码器";
  process.stderr.write(message + "\n");
  process.exitCode = 2;
}
