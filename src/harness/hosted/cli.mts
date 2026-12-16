import {resolve} from "node:path";
import {pathToFileURL} from "node:url";
import {auditRetrospective, retrospectiveEntries} from "./blackboard.mts";
import {commanderSecrets, notesDir} from "./config.mts";
import {credentialStatus, initializeCredentials} from "./credentials.mts";
import {main} from "./driver.mts";
import {prepareRuntime} from "./model_config.mts";
import {readModelMarker} from "./model_proxy.mts";
import {readSharedText} from "./notes.mts";
import {
  loadRuntimeState,
  stateDir,
  verifyRuntimeEvents,
} from "./runtime_state.mts";
import {subagentMain} from "./subagent.mts";
import {errorName} from "./util.mts";

export {main};
export {auditRetrospective};
export {completed, correctCount, flagTotal} from "./solver.mts";
export {subagentMain};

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


async function prepareCommand(): Promise<number> {
  const ready = await prepareRuntime(process.env);
  process.stdout.write(ready ? "1\n" : "0\n");
  return 0;
}

function initCredentialsCommand(): number {
  const state = initializeCredentials(process.env);
  const status = credentialStatus(process.env);
  process.stdout.write(
    JSON.stringify({
      initialized: state !== null,
      credentials: status,
    }) + "\n",
  );
  return 0;
}

function statusCommand(): number {
  const env = process.env;
  const report = {
    state_dir: stateDir(env),
    credentials: credentialStatus(env),
    model_marker: readModelMarker(env),
    runtime: loadRuntimeState(env),
    runtime_events: verifyRuntimeEvents(env),
  };
  process.stdout.write(JSON.stringify(report, null, 2) + "\n");
  return 0;
}

const invokedPath = process.argv[1];
const isMain = invokedPath !== undefined &&
  import.meta.url === pathToFileURL(resolve(invokedPath)).href;

if (isMain) {
  const command = process.argv[2];
  const task = command === "audit-retrospective"
    ? auditRetrospectiveCommand(process.argv.slice(3))
    : command === "subagent"
      ? subagentMain(process.argv.slice(3))
      : command === "prepare"
        ? prepareCommand()
        : command === "init-credentials"
          ? Promise.resolve(initCredentialsCommand())
        : command === "status"
          ? Promise.resolve(statusCommand())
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
