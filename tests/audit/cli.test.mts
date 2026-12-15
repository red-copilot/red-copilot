import assert from "node:assert/strict";
import {writeFileSync} from "node:fs";
import {join} from "node:path";
import {test} from "node:test";

import {runCli} from "../../src/harness/audit/cli.mts";
import type {CliIo} from "../../src/harness/audit/cli.mts";
import {
  event,
  prefetchedData,
  tempDir,
  writeRun,
  writeVerifiedV2Run,
} from "./support.mts";

interface CliResult {
  code: number;
  stdout: string;
  stderr: string;
}

function invoke(args: string[]): CliResult {
  let stdout = "";
  let stderr = "";
  const io: CliIo = {
    stdout: (text) => {
      stdout += text;
    },
    stderr: (text) => {
      stderr += text;
    },
  };
  const code = runCli(args, io);
  return {code, stdout, stderr};
}

test("cli usage and argument errors return exit code 2 or 0 for help", (t) => {
  for (const args of [["--help"], ["-h"]]) {
    const help = invoke(args);
    assert.equal(help.code, 0);
    assert.match(help.stderr, /Usage: harness-audit/);
    assert.equal(help.stdout, "");
  }
  for (const args of [
    [],
    ["a", "b"],
    ["--unknown", "x"],
    ["--request"],
    ["--run-name"],
    ["--max-input-bytes"],
    ["--max-trace-events", "nope"],
    ["--max-jsonl-line-bytes", "1.5"],
    ["--max-evidence-bytes", "999999999999999999999999"],
  ]) {
    const result = invoke(args);
    assert.equal(result.code, 2, JSON.stringify(args));
    assert.match(result.stderr, /Usage: harness-audit/);
  }
  const root = tempDir(t);
  const file = join(root, "not-a-directory");
  writeFileSync(file, "x");
  const missing = invoke([file]);
  assert.equal(missing.code, 2);
  assert.equal(JSON.parse(missing.stdout)["issues"][0]["code"], "run_directory_missing");
});

test("cli audits legacy run directories with exit codes 0, 1 and 2", (t) => {
  const root = tempDir(t);
  const consistent = join(root, "consistent");
  writeRun(consistent);
  const ok = invoke([consistent]);
  assert.equal(ok.code, 0);
  assert.equal(ok.stderr, "");
  const report = JSON.parse(ok.stdout) as Record<string, unknown>;
  assert.equal(report["status"], "consistent");
  assert.equal(report["schema_version"], "harness/audit/v1");

  const contradictory = join(root, "contradictory");
  writeRun(contradictory, {
    events: [
      event("run.finished", {status: "error", success: false, score: 0}, "end"),
    ],
  });
  assert.equal(invoke([contradictory]).code, 1);

  const incomplete = join(root, "incomplete");
  writeRun(incomplete, {
    events: [event("run.started", {}, "start")],
  });
  assert.equal(invoke([incomplete]).code, 2);
});

test("cli applies limit, run-name and request options", (t) => {
  const root = tempDir(t);
  const run = join(root, "run");
  writeRun(run);

  const inputLimit = invoke(["--max-input-bytes", "2", run]);
  assert.equal(inputLimit.code, 2);
  assert.ok(
    JSON.parse(inputLimit.stdout)["issues"].some(
      (item: {code: string}) => item["code"] === "input_size_limit_exceeded",
    ),
  );

  const lineLimit = invoke(["--max-jsonl-line-bytes", "2", run]);
  assert.equal(lineLimit.code, 2);
  assert.ok(
    JSON.parse(lineLimit.stdout)["issues"].some(
      (item: {code: string}) => item["code"] === "event_size_limit_exceeded",
    ),
  );

  const eventLimit = invoke(["--max-trace-events", "0", run]);
  assert.equal(eventLimit.code, 2);
  assert.ok(
    JSON.parse(eventLimit.stdout)["issues"].some(
      (item: {code: string}) => item["code"] === "event_count_limit_exceeded",
    ),
  );

  const positiveSign = invoke(["--max-trace-events", "+10", "--max-input-bytes", "1024", run]);
  assert.equal(positiveSign.code, 0);

  const evidenceRun = join(root, "evidence");
  writeVerifiedV2Run(evidenceRun);
  const evidenceLimit = invoke(["--max-evidence-bytes", "4", evidenceRun]);
  assert.equal(evidenceLimit.code, 1);
  assert.ok(
    JSON.parse(evidenceLimit.stdout)["issues"].some(
      (item: {code: string}) => item["code"] === "objective_evidence_missing_or_unsafe",
    ),
  );

  const unnamed = join(root, "unnamed");
  writeRun(unnamed, {
    result: {status: "finished", success: true, score: 1.0},
    events: [event("run.finished", {status: "finished", success: true, score: 1.0}, "end")],
  });
  const renamed = invoke(["--run-name", "custom-name", unnamed]);
  assert.equal(renamed.code, 0);
  assert.equal(JSON.parse(renamed.stdout)["run_id"], "custom-name");
  const emptyName = invoke(["--run-name", "", unnamed]);
  assert.equal(JSON.parse(emptyName.stdout)["run_id"], "");

  const resultRaw = JSON.stringify({
    run_id: "run_audit",
    status: "finished",
    success: true,
    score: 1.0,
  });
  const traceRaw =
    JSON.stringify(event("run.finished", {status: "finished", success: true, score: 1.0}, "end")) +
    "\n";
  const requestPath = join(root, "request.json");
  writeFileSync(
    requestPath,
    JSON.stringify({
      entries: [
        prefetchedData("result.json", resultRaw, {changed_during_read: true}),
        prefetchedData("trace.jsonl", traceRaw),
      ],
    }),
  );
  const prefetched = invoke(["--request", requestPath, run]);
  assert.equal(prefetched.code, 2);
  assert.ok(
    JSON.parse(prefetched.stdout)["issues"].some(
      (item: {code: string}) => item["code"] === "input_changed_during_read",
    ),
  );

  const badRequest = join(root, "bad-request.json");
  writeFileSync(badRequest, "{bad");
  const bad = invoke(["--request", badRequest, run]);
  assert.equal(bad.code, 2);
  assert.match(bad.stderr, /invalid audit request/);
  writeFileSync(badRequest, JSON.stringify({entries: "no"}));
  assert.equal(invoke(["--request", badRequest, run]).code, 2);
});

test("cli adapter mode emits reports and dispatches core-shaped results", (t) => {
  const root = tempDir(t);
  const run = join(root, "run");
  writeRun(run);
  const adapted = invoke(["--adapter", "--max-evidence-bytes", "1024", run]);
  assert.equal(adapted.code, 0);
  assert.equal(JSON.parse(adapted.stdout)["status"], "consistent");

  const coreResult = join(root, "core-result");
  writeRun(coreResult, {
    result: {run_id: "r", case_id: "demo", terminal_reason: "ended", verdict: "refuted"},
  });
  const dispatched = invoke(["--adapter", coreResult]);
  assert.equal(dispatched.code, 3);
  assert.equal(dispatched.stdout, '{"dispatch":"core"}\n');

  const coreFile = join(root, "core-file");
  writeRun(coreFile);
  writeFileSync(join(coreFile, "core.db"), "");
  const corePresent = invoke(["--adapter", coreFile]);
  assert.equal(corePresent.code, 3);
  assert.equal(corePresent.stdout, '{"dispatch":"core"}\n');
});

test("cli plain mode routes core artefacts through the integrity audit", (t) => {
  const root = tempDir(t);
  const coreResult = join(root, "core-result");
  writeRun(coreResult, {
    result: {run_id: "r", case_id: "demo", terminal_reason: "ended", verdict: "refuted"},
  });
  const plainCoreResult = invoke([coreResult]);
  assert.equal(plainCoreResult.code, 2);
  const parsed = JSON.parse(plainCoreResult.stdout) as {
    status: string;
    issues: Array<{code: string; file: string}>;
  };
  assert.equal(parsed.status, "incomplete");
  assert.ok(parsed.issues.some((item) => item.file === "core.db"));

  const ledger = join(root, "ledger");
  writeRun(ledger);
  writeFileSync(join(ledger, "core.db"), "not a database");
  const plainLedger = invoke([ledger]);
  const ledgerReport = JSON.parse(plainLedger.stdout) as {
    status: string;
    issues: Array<{code: string; file: string}>;
  };
  assert.equal(plainLedger.code, 1);
  assert.equal(ledgerReport.status, "contradictory");
  assert.equal(ledgerReport.issues[0]?.code, "invalid_core_ledger");
});
