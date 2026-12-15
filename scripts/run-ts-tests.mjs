// Discover compiled node:test files after tsc has produced dist/.
import {spawnSync} from "node:child_process";
import {readdirSync} from "node:fs";
import {join, relative} from "node:path";

function walk(dir) {
  const out = [];
  let entries;
  try {
    entries = readdirSync(dir, {withFileTypes: true});
  } catch {
    return out;
  }
  for (const entry of entries) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(path));
    else if (entry.isFile() && entry.name.endsWith(".test.mjs")) out.push(path);
  }
  return out;
}

const coverage = process.argv.includes("--coverage");
const files = [
  ...walk("dist/tests"),
  ...walk("examples/offline-ctf/tests"),
].sort((a, b) => (relative(".", a) < relative(".", b) ? -1 : 1));
if (files.length === 0) {
  process.stderr.write("no compiled test files found; run tsc first\n");
  process.exit(1);
}
const args = ["--disable-warning=ExperimentalWarning"];
if (coverage) {
  args.push(
    "--experimental-test-coverage",
    "--test-coverage-lines=95",
    "--test-coverage-branches=90",
    "--test-coverage-include=dist/src/harness/**/*.mjs",
  );
}
args.push("--test", ...files);
const result = spawnSync(process.execPath, args, {stdio: "inherit"});
if (result.error) throw result.error;
process.exit(result.status ?? 1);
