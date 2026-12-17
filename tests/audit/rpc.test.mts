import assert from "node:assert/strict";
import {writeFileSync} from "node:fs";
import {join} from "node:path";
import {test} from "node:test";

import {AuditRpcEngine, encodeError} from "../../src/harness/audit/rpc.mts";
import {tempDir, writeRun} from "./support.mts";

test("audit rpc engine runs legacy audits with limits and prefetched entries", (t) => {
  const engine = new AuditRpcEngine();
  const root = tempDir(t);
  const run = join(root, "run");
  writeRun(run);
  assert.deepEqual(engine.handle("ping", null), {ok: true});

  const outcome = engine.handle("run_legacy", {
    run_dir: run,
    run_name: "named-run",
    limits: {max_input_bytes: 1024, max_trace_events: 10, unknown: 1},
  }) as {dispatch: unknown; report: {status: string; run_id: string}};
  assert.equal(outcome.dispatch, null);
  assert.equal(outcome.report.status, "consistent");
  assert.equal(outcome.report.run_id, "run_audit");

  const limited = engine.handle("run_legacy", {
    run_dir: run,
    limits: {max_input_bytes: 2},
  }) as {report: {status: string; issues: Array<{code: string}>}};
  assert.equal(limited.report.status, "incomplete");
  assert.ok(limited.report.issues.some((issue) => issue.code === "input_size_limit_exceeded"));

  const prefetched = engine.handle("run_legacy", {
    run_dir: run,
    prefetched: [{name: "result.json", kind: "skipped"}],
  }) as {dispatch: unknown; report: {status: string}};
  assert.equal(prefetched.dispatch, null);
  assert.equal(prefetched.report.status, "incomplete");
  assert.throws(
    () => engine.handle("run_legacy", {run_dir: run, prefetched: "invalid"}),
    /invalid prefetched audit entries/,
  );
  assert.throws(
    () => engine.handle("run_legacy", {run_dir: run, prefetched: [42]}),
    /invalid prefetched audit entry/,
  );
});

test("audit rpc engine dispatches core directories and reports errors", (t) => {
  const engine = new AuditRpcEngine();
  const root = tempDir(t);
  const run = join(root, "core");
  writeRun(run);
  writeFileSync(join(run, "core.db"), "not sqlite");
  const outcome = engine.handle("run_legacy", {run_dir: run}) as {dispatch: string};
  assert.equal(outcome.dispatch, "core");

  const report = engine.handle("run_core", {run_dir: run}) as {
    status: string;
    issues: Array<{code: string}>;
  };
  assert.equal(report.status, "contradictory");
  assert.equal(report.issues[0]?.code, "invalid_core_ledger");

  let error: unknown;
  try {
    engine.handle("unknown.op", null);
  } catch (caught) {
    error = caught;
  }
  assert.deepEqual(encodeError(error), {
    name: "ValueError",
    message: "unknown operation: unknown.op",
  });
  assert.deepEqual(encodeError(new TypeError("bad")), {name: "TypeError", message: "bad"});
  assert.deepEqual(encodeError("raw"), {name: "Error", message: "raw"});
});
