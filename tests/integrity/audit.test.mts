import assert from "node:assert/strict";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  truncateSync,
  writeFileSync,
} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {DatabaseSync} from "node:sqlite";
import {test} from "node:test";
import {CoreLoop} from "../../src/harness/core/loop.mts";
import {EventLog} from "../../src/harness/core/log.mts";
import {Effects} from "../../src/harness/core/effect.mts";
import {VerdictAuthority} from "../../src/harness/core/evidence.mts";
import {auditDirectory} from "../../src/harness/integrity/audit.mts";
import {MAX_BYTES} from "../../src/harness/integrity/contract.mts";
import type {Fields} from "../../src/harness/integrity/contract.mts";

interface FixtureOptions {
  caseId?: string | undefined;
  terminal?: string;
  supports?: boolean;
  score?: number;
  submissions?: Array<{accepted: boolean}>;
  extraEvents?: boolean;
  noVerdict?: boolean;
  noTerminal?: boolean;
  preserveOpen?: boolean;
}

const openLogs: EventLog[] = [];

function writeResult(path: string, result: Fields): void {
  // Python writes scores as float literals; keep 0.0 distinct from integer 0.
  const text = JSON.stringify(result).replace(/"score":(-?\d+)([,}])/g, '"score":$1.0$2');
  writeFileSync(path, text);
}

function baseResult(caseId: string | undefined, overrides: Fields = {}): Fields {
  const terminal = String(overrides["reason"] ?? "objective_closed");
  return {
    run_id: "run-audit",
    ...(caseId === undefined ? {} : {case_id: caseId}),
    status: overrides["status"] ?? "solved",
    success: overrides["success"] ?? true,
    score: overrides["score"] ?? 10.5,
    reason: terminal,
    terminal_reason: terminal,
    verdict: overrides["verdict"] ?? "verified",
    metrics: {tokens: 0, model_calls: 0, tool_calls: 0, cost_usd: 0},
    submissions_attempted: 0,
    submissions_accepted: 0,
    ...overrides,
  };
}

function createRun(root: string, options: FixtureOptions = {}): Fields {
  const caseId = "caseId" in options ? options.caseId : "demo";
  const terminal = options.terminal ?? "objective_closed";
  const supports = options.supports ?? true;
  const score = options.score ?? 10.5;
  mkdirSync(root, {recursive: true});
  const log = new EventLog(join(root, "core.db"), "run-audit");
  const effects = new Effects(log);
  const authority = new VerdictAuthority("harness.evaluator");
  const objective = caseId === undefined ? "objective" : `${caseId}:objective-complete`;
  const loop = new CoreLoop({
    log,
    effects,
    authority,
    objective,
    run_id: "run-audit",
  });
  if (options.extraEvents) {
    // run.opened is not the first event in this ledger.
    loop.ingest({type: "claim", data: {text: "early"}, event_id: "early"}, 1);
  }
  loop.open(1);
  const observations: Array<{id: string; kind: string; payload: Fields}> = [];
  for (const [index, submission] of (options.submissions ?? []).entries()) {
    const id = `sub-${index}`;
    const payload = {accepted: submission.accepted};
    loop.recordObservation(id, "harness.evaluator", "benchmark.submission", payload);
    observations.push({id, kind: "benchmark.submission", payload});
  }
  const evalPayload = {success: supports, score, accepted: true};
  loop.recordObservation("platform-evaluation", "harness.evaluator", "benchmark.evaluation", evalPayload);
  observations.push({id: "platform-evaluation", kind: "benchmark.evaluation", payload: evalPayload});
  loop.recordEvidence("ev", objective, ["platform-evaluation"], "harness.evaluator", supports);
  if (!options.noVerdict) {
    const verdict = authority.decide(
      objective,
      [{
        evidence_id: "ev",
        proposition: objective,
        observations: ["platform-evaluation"],
        producer: "harness.evaluator",
        supports,
      }],
      new Map(observations.map((item) => [item.id, {
        observation_id: item.id,
        producer: "harness.evaluator",
        kind: item.kind,
        payload: item.payload,
      }])),
    );
    loop.recordVerdict(verdict);
  }
  if (!options.noTerminal) loop.terminate(terminal);
  if (options.extraEvents) loop.recordObservation("late", "harness.evaluator", "note", {});
  if (!options.preserveOpen) log.close();
  writeResult(join(root, "result.json"), baseResult(caseId, {
    status: terminal === "harness_error" ? "error" : supports ? "solved" : "ended",
    success: supports,
    score: supports ? score : 0,
    reason: terminal,
    terminal_reason: terminal,
    verdict: supports ? "verified" : "refuted",
    submissions_attempted: (options.submissions ?? []).length,
    submissions_accepted: (options.submissions ?? []).filter((item) => item.accepted).length,
  }));
  if (options.preserveOpen) openLogs.push(log);
  return baseResult(caseId);
}

function temp(t: {after(fn: () => void): void}): string {
  const dir = mkdtempSync(join(tmpdir(), "integrity-audit-"));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  return dir;
}

function firstIssue(report: ReturnType<typeof auditDirectory>) {
  const issue = report.issues[0];
  assert.ok(issue, "expected at least one issue");
  return issue;
}

function notFound(
  report: ReturnType<typeof auditDirectory>,
  code: string,
  file: string,
  status = "incomplete",
) {
  assert.equal(report.status, status, JSON.stringify(report.issues));
  const issue = report.issues.find((item) => item.code === code && item.file === file);
  assert.ok(issue, JSON.stringify(report.issues));
  return issue;
}

test("a verified core run with a matching result is consistent", (t) => {
  const root = temp(t);
  createRun(join(root, "run"), {
    submissions: [{accepted: true}, {accepted: false}],
  });
  const report = auditDirectory(join(root, "run"));
  assert.equal(report.status, "consistent", JSON.stringify(report.issues));
  assert.equal(report.run_id, "run-audit");
  assert.equal(report.counts["events"], 8);
  assert.equal(report.counts["objective_verdicts"], 1);
  assert.ok(report.inputs["result.json"]?.sha256);
  assert.ok(report.inputs["core.db"]?.sha256);
  assert.equal(report.statement, "Consistency only; source labels do not prove authenticity.");
});

test("a run without a case id still audits on its proposition", (t) => {
  const root = temp(t);
  createRun(join(root, "run"), {caseId: undefined});
  const report = auditDirectory(join(root, "run"));
  assert.equal(report.status, "consistent", JSON.stringify(report.issues));
});

test("harness_error terminal maps to an error projection", (t) => {
  const root = temp(t);
  createRun(join(root, "run"), {terminal: "harness_error", supports: false, score: 0});
  const report = auditDirectory(join(root, "run"));
  assert.equal(report.status, "consistent", JSON.stringify(report.issues));
});

test("score comparisons use a tolerance and report mismatched fields", (t) => {
  const root = temp(t);
  createRun(join(root, "run"));
  const resultPath = join(root, "run", "result.json");
  const result = JSON.parse(readFileSync(resultPath, "utf8")) as Fields;
  result["score"] = 10.5 + 1e-10;
  writeResult(resultPath, result);
  assert.equal(auditDirectory(join(root, "run")).status, "consistent");
  result["score"] = 10.5 + 0.1;
  writeResult(resultPath, result);
  const report = auditDirectory(join(root, "run"));
  assert.equal(report.status, "contradictory");
  assert.deepEqual(
    report.issues.filter((item) => item.code === "terminal_result_mismatch").map((item) => item.field),
    ["score"],
  );
  for (const [field, value] of [
    ["status", "ended"], ["success", false], ["verdict", "refuted"],
    ["reason", "other"], ["terminal_reason", "other"],
    ["metrics", {tokens: 1, model_calls: 0, tool_calls: 0, cost_usd: 0}],
    ["submissions_attempted", 2],
  ] as const) {
    const copy = {...result, score: 10.5, [field]: value};
    writeResult(resultPath, copy);
    const mismatch = auditDirectory(join(root, "run"));
    assert.equal(mismatch.status, "contradictory", field);
    assert.ok(
      mismatch.issues.some((item) => item.code === "terminal_result_mismatch" && item.field === field),
      `${field}: ${JSON.stringify(mismatch.issues)}`,
    );
  }
});

test("missing, unsafe and malformed inputs report incomplete warnings", (t) => {
  const root = temp(t);
  assert.equal(
    firstIssue(auditDirectory(join(root, "absent"))).code,
    "run_directory_missing",
  );
  writeFileSync(join(root, "file"), "x");
  assert.equal(firstIssue(auditDirectory(join(root, "file"))).code, "run_directory_missing");

  const run = join(root, "run");
  mkdirSync(run);
  notFound(auditDirectory(run), "missing_required_file", "result.json");
  writeFileSync(join(run, "result.json"), JSON.stringify({run_id: "r"}));
  notFound(auditDirectory(run), "missing_required_file", "core.db");

  const symlinkRun = join(root, "link");
  mkdirSync(symlinkRun);
  writeFileSync(join(symlinkRun, "target"), "{}");
  symlinkSync("target", join(symlinkRun, "result.json"));
  writeFileSync(join(symlinkRun, "core.db"), "");
  assert.equal(
    notFound(auditDirectory(symlinkRun), "unsafe_or_invalid_input", "result.json").severity,
    "warning",
  );

  for (const [content, code] of [
    ["{", "invalid_json"],
    ["[]", "invalid_json_shape"],
    [JSON.stringify({run_id: "r", success: 1}), "invalid_result_field"],
    [JSON.stringify({run_id: "r", score: "1"}), "invalid_result_field"],
    [JSON.stringify({run_id: "r", status: 1}), "invalid_result_field"],
    [JSON.stringify({run_id: "r", metrics: []}), "invalid_result_field"],
    [JSON.stringify({success: true}), "run_id_missing"],
  ] as const) {
    const bad = join(root, `bad-${code}-${Math.random()}`);
    mkdirSync(bad);
    writeFileSync(join(bad, "result.json"), content);
    writeFileSync(join(bad, "core.db"), "");
    const report = auditDirectory(bad);
    const issue = notFound(
      report, code, "result.json",
      code === "invalid_result_field" ? "contradictory" : "incomplete",
    );
    if (code === "invalid_result_field") {
      assert.ok(issue.field);
      assert.equal(issue.severity, "error");
    }
  }
  const invalidUtf8 = join(root, "utf8");
  mkdirSync(invalidUtf8);
  writeFileSync(join(invalidUtf8, "result.json"), Buffer.from([0xff]));
  writeFileSync(join(invalidUtf8, "core.db"), "");
  notFound(auditDirectory(invalidUtf8), "invalid_json", "result.json");

  const oversized = join(root, "oversized");
  mkdirSync(oversized);
  writeFileSync(join(oversized, "result.json"), "{}");
  truncateSync(join(oversized, "result.json"), Number(MAX_BYTES) + 1);
  writeFileSync(join(oversized, "core.db"), "");
  notFound(auditDirectory(oversized), "input_size_limit_exceeded", "result.json");
});

test("missing tables, corrupt sqlite and bad ledger rows are invalid ledgers", (t) => {
  const root = temp(t);
  const bad = join(root, "bad");
  mkdirSync(bad);
  writeFileSync(join(bad, "result.json"), JSON.stringify({run_id: "r"}));
  writeFileSync(join(bad, "core.db"), "not sqlite");
  assert.equal(auditDirectory(bad).status, "contradictory");
  assert.equal(firstIssue(auditDirectory(bad)).code, "invalid_core_ledger");

  const emptyDb = join(root, "emptydb");
  mkdirSync(emptyDb);
  writeFileSync(join(emptyDb, "result.json"), JSON.stringify({run_id: "r"}));
  const db = new DatabaseSync(join(emptyDb, "core.db"));
  db.exec("CREATE TABLE other(a)");
  db.close();
  assert.equal(firstIssue(auditDirectory(emptyDb)).code, "invalid_core_ledger");

  const damaged = join(root, "damaged");
  createRun(damaged);
  const connection = new DatabaseSync(join(damaged, "core.db"));
  connection.exec("UPDATE core_event SET record_hash = 'damaged' WHERE seq = 1");
  connection.close();
  assert.equal(firstIssue(auditDirectory(damaged)).code, "invalid_core_ledger");
});

test("unfinished, repeated-terminal and misplaced-open ledgers are rejected", (t) => {
  const root = temp(t);
  createRun(join(root, "unfinished"), {noTerminal: true});
  assert.equal(firstIssue(auditDirectory(join(root, "unfinished"))).code, "core_run_unfinished");

  createRun(join(root, "noverdict"), {noVerdict: true});
  assert.equal(firstIssue(auditDirectory(join(root, "noverdict"))).code, "core_run_unfinished");

  createRun(join(root, "late"), {extraEvents: true});
  assert.equal(firstIssue(auditDirectory(join(root, "late"))).code, "invalid_core_ledger");

  // Run opened with a different run_id in its payload.
  const wrong = join(root, "wrong");
  mkdirSync(wrong);
  const log = new EventLog(join(wrong, "core.db"), "run-audit");
  log.append({kind: "run.opened", producer: "harness", run_id: "run-audit", payload: {run_id: "other"}});
  log.close();
  writeFileSync(join(wrong, "result.json"), JSON.stringify({run_id: "run-audit"}));
  assert.equal(firstIssue(auditDirectory(wrong)).code, "invalid_core_ledger");

  // Corrupted JSON payload in the ledger.
  const broken = join(root, "broken");
  createRun(broken);
  const connection = new DatabaseSync(join(broken, "core.db"));
  connection.exec("UPDATE core_event SET payload = '{' WHERE seq = 1");
  connection.close();
  assert.equal(firstIssue(auditDirectory(broken)).code, "invalid_core_ledger");
});

test("an unreadable input reports input_read_error", (t) => {
  const root = temp(t);
  const run = join(root, "run");
  createRun(run);
  chmodSync(join(run, "result.json"), 0o000);
  try {
    const report = auditDirectory(run);
    if (process.getuid?.() !== 0) {
      assert.equal(report.status, "incomplete");
      assert.equal(firstIssue(report).code, "input_read_error");
    }
  } finally {
    chmodSync(join(run, "result.json"), 0o600);
  }
});

test("a live WAL file is copied and does not change the audit", (t) => {
  const root = temp(t);
  const run = join(root, "run");
  createRun(run, {preserveOpen: true});
  try {
    const report = auditDirectory(run);
    assert.equal(report.status, "consistent", JSON.stringify(report.issues));
    assert.ok(report.inputs["core.db"]?.sha256);
  } finally {
    for (const log of openLogs.splice(0)) log.close();
  }
});
