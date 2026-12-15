import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";
import {test} from "node:test";
import {pathToFileURL} from "node:url";

const bundle = resolve("src/harness/hosted/agent.mjs");

test("the bundle runs as the CLI entry point and fails closed without a token", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "hosted-cli-"));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const result = spawnSync(process.execPath, [bundle], {
    encoding: "utf8",
    timeout: 10_000,
    env: {
      ARENA_NOTES_DIR: join(dir, "notes"),
      ARENA_MATERIALS_DIR: join(dir, "materials"),
      ARENA_PROMPT_FILE: resolve("docker/arena-hosted/prompt.md"),
    },
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /driver failed: KeyError/);
});

test("importing the bundle does not start the driver", async () => {
  const url = pathToFileURL(bundle).href;
  const module = await import(url) as {
    main: unknown;
    completed: (row: Record<string, unknown>) => boolean;
    flagTotal: (row: Record<string, unknown>) => number;
    correctCount: (row: Record<string, unknown>) => number;
  };
  assert.equal(typeof module.main, "function");
  assert.equal(module.completed({is_completed: true}), true);
  assert.equal(module.flagTotal({total_flag_count: 3}), 3);
  assert.equal(module.correctCount({correct_flag_count: 1}), 1);
});
