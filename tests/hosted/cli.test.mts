import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs";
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


test("the bundle audits a saved retrospective independently", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "hosted-audit-"));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  const notes = join(dir, "notes");
  mkdirSync(notes, {recursive: true});
  writeFileSync(
    join(notes, "c1.md"),
    "# c1\n## Confirmed Facts\n- port 80 open\n## Next Concrete Step\n- fuzz id\n",
  );
  writeFileSync(
    join(notes, "_retrospective.md"),
    "# Attempt retrospective\n" +
      "- schema: harness/hosted-retrospective/v1; driver: 0.8.0\n\n" +
      "Solved: 0/1; unsolved: 1.\n" +
      "- summary retention: 1/1 (100.0%); substantive notes; with facts: 1; " +
      "hypothesis-only: 0; actionable next steps: 1\n" +
      "- source-traceable notes: 1/1 (100.0%); missing substantive notes: 0 " +
      "(0.0%); distinct fact statements: 1\n\n" +
      "## Next-run plan (unsolved first)\n" +
      "### c1 — Web [web] (flags 0/1, attempts 0)\n" +
      "- source: `notes/c1.md`#L4\n" +
      "- confirmed facts: port 80 open\n" +
      "- next concrete step: fuzz id\n",
  );
  const ok = spawnSync(process.execPath, [bundle, "audit-retrospective", notes], {
    encoding: "utf8",
    timeout: 10_000,
  });
  assert.equal(ok.status, 0, ok.stderr);
  const report = JSON.parse(ok.stdout) as {passed: boolean; distinctSourceNotes: number};
  assert.equal(report.passed, true);
  assert.equal(report.distinctSourceNotes, 1);

  writeFileSync(
    join(notes, "_retrospective.md"),
    readFileSync(join(notes, "_retrospective.md"), "utf8")
      .replace("- confirmed facts: port 80 open\n", "")
      .replace("- next concrete step: fuzz id\n", ""),
  );
  const bad = spawnSync(process.execPath, [bundle, "audit-retrospective", notes], {
    encoding: "utf8",
    timeout: 10_000,
  });
  assert.equal(bad.status, 1);
  assert.equal((JSON.parse(bad.stdout) as {passed: boolean}).passed, false);
});
