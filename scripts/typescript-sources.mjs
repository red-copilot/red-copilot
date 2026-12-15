// Record hashes of handwritten TS sources and generated bundles for CI verification.
import {createHash} from "node:crypto";
import {readdirSync, readFileSync, writeFileSync} from "node:fs";
import {join, relative, sep} from "node:path";

const root = process.cwd();
const sourceRoot = join(root, "src", "harness");

function walk(dir) {
  const out = [];
  for (const entry of readdirSync(dir, {withFileTypes: true})) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...walk(path));
    else if (entry.isFile()) out.push(path);
  }
  return out;
}

const bundles = [
  ...walk(sourceRoot)
    .filter((path) => path.endsWith("/engine.mjs") || path.endsWith("/hosted/agent.mjs"))
    .map((path) => relative(root, path).split(sep).join("/")),
  "examples/offline-ctf/agent.mjs",
].sort();

function sha(path) {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

const sources = {};
for (const path of walk(sourceRoot).filter((p) => p.endsWith(".mts")).sort()) {
  sources[relative(root, path).split(sep).join("/")] = sha(path);
}
const generated = {};
for (const path of bundles) {
  generated[path] = sha(join(root, path));
}
writeFileSync(
  join(sourceRoot, "typescript-sources.json"),
  JSON.stringify({version: 1, sources, bundles: generated}, null, 2) + "\n",
);
