import {resolve} from "node:path";
import {pathToFileURL} from "node:url";
import {auditRetrospective, retrospectiveEntries} from "./blackboard.mts";
import {commanderSecrets, notesDir} from "./config.mts";
import {main} from "./driver.mts";
import {readSharedText} from "./notes.mts";
import {errorName} from "./util.mts";

export {main};
export {auditRetrospective};
export {completed, correctCount, flagTotal} from "./solver.mts";

async function auditRetrospectiveCommand(args: string[]): Promise<number> {
  const directory = resolve(args[0] ?? notesDir(process.env));
  const env = {...process.env, ARENA_NOTES_DIR: directory};
  const text = readSharedText("_retrospective.md", 64 * 1024, {env});
  if (!text) {
    process.stderr.write(`[arena] no _retrospective.md under ${directory}\n`);
    return 2;
  }
  const entries = retrospectiveEntries(text);
  const notes = new Map<string, string>();
  for (const entry of entries) {
    const code = String(entry["unique_code"] ?? "");
    if (!code) continue;
    const note = readSharedText(`${code}.md`, 8_000, {env});
    if (note) notes.set(code, note);
  }
  const report = auditRetrospective({
    text,
    entries,
    notes,
    secretValues: commanderSecrets(env),
  });
  process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  return report.passed ? 0 : 1;
}

const invokedPath = process.argv[1];
const isMain = invokedPath !== undefined &&
  import.meta.url === pathToFileURL(resolve(invokedPath)).href;

if (isMain) {
  const task = process.argv[2] === "audit-retrospective"
    ? auditRetrospectiveCommand(process.argv.slice(3))
    : main();
  task.then(
    (code) => {
      process.exitCode = code;
    },
    (error: unknown) => {
      process.stderr.write(`[arena] driver failed: ${errorName(error)}\n`);
      process.exitCode = 1;
    },
  );
}
