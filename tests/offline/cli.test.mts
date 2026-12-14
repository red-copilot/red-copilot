import {test} from "node:test";
import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";

const cli = resolve("src/harness/offline/engine.mjs");
function run(...args: string[]) {
  return spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", cli, ...args],
    {encoding:"utf8", timeout:10000, env:{}, input:"synt{grfg}\n"});
}

test("the root CLI routes text through the network-isolated launcher", () => {
  const r = run("solve", "--text", "-");
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(r.stdout).results[0].answers[0].value, "flag{test}");
});

test("audit keeps the existing exit codes and a missing directory cannot be consistent", () => {
  const r = run("audit", join(tmpdir(), "nonexistent-harness-fixture"));
  assert.equal(r.status, 2);
  assert.equal(JSON.parse(r.stdout).status, "incomplete");
});

test("report and compare operate on saved results without copying private fields", t => {
  const root = mkdtempSync(join(tmpdir(), "offline-"));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  function fixture(run_id: string, n: number, task_id = "hello") {
    const dir = join(root, run_id);
    mkdirSync(dir);
    writeFileSync(join(dir, "result.json"), JSON.stringify({
      schema_version:"harness/result/v2", run_id, task_id, success:n !== 1,
      summary:"private-note", evaluation:{raw:"do-not-copy"},
      metrics:{duration_ms:n*100, cost_usd:0, total_tokens:n === 2 ? null : n*10},
    }));
    return dir;
  }
  const a = fixture("a", 1), b = fixture("b", 2), c = fixture("c", 3);
  const before = readFileSync(join(a, "result.json"));
  const report = run("report", a);
  assert.equal(report.status, 0, report.stderr);
  assert.equal(JSON.parse(report.stdout).duration_ms, 100);
  assert.doesNotMatch(report.stdout, /private-note|do-not-copy/);
  const r = run("compare", a, b, c);
  assert.equal(r.status, 0, r.stderr);
  assert.doesNotMatch(r.stdout, /private-note|do-not-copy/);
  const summary = JSON.parse(r.stdout);
  assert.equal(summary.runs, 3);
  assert.equal(summary.reported_successes, 2);
  assert.equal(summary.duration_ms.mean, 200);
  assert.ok(Math.abs(summary.duration_ms.cv - Math.sqrt(2/3)/2) < 1e-9);
  assert.equal(summary.cost_usd.cv, null);
  assert.equal(summary.total_tokens.samples, 2);
  assert.equal(summary.total_tokens.mean, 20);
  assert.equal(summary.total_tokens.cv, null);
  assert.deepEqual(readFileSync(join(a, "result.json")), before);

  for (const args of [[a, a], [a, fixture("d", 1, "other")], [a]]) {
    const failed = run("compare", ...args);
    assert.equal(failed.status, 2);
    assert.equal(failed.stdout, "");
  }
});

test("both core and v2 result field layouts retain resource units", t => {
  const root = mkdtempSync(join(tmpdir(), "offline-"));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const path = join(root, "result.json");
  for (const data of [
    {case_id:"case", duration_ms:400, submissions_attempted:2, metrics:{tokens:80, cost_usd:0.1}},
    {benchmark:{type:"fixture", case_id:"case"},
      metrics:{duration_ms:400, submissions_attempted:2, total_tokens:80, cost_usd:0.1}},
  ]) {
    writeFileSync(path, JSON.stringify({run_id:"r", ...data}));
    const r = run("report", root);
    assert.equal(r.status, 0, r.stderr);
    const result = JSON.parse(r.stdout);
    assert.equal(result.total_tokens, 80);
    assert.equal(result.duration_ms, 400);
    assert.equal(result.cost_usd, 0.1);
    assert.equal(result.submissions_attempted, 2);
    assert.equal(result.success, null);
  }
});

test("malformed reports fail closed without printing file contents", t => {
  const root = mkdtempSync(join(tmpdir(), "offline-"));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const path = join(root, "result.json");
  function reject() {
    const r = run("report", root);
    assert.equal(r.status, 2);
    assert.equal(r.stdout, "");
    assert.doesNotMatch(r.stderr, /private-note/);
  }
  reject();
  for (const data of ["private-note", "[]", '{"run_id":"r","metrics":{"total_tokens":false}}',
    '{"run_id":"r","metrics":{"cost_usd":1e999}}', '{"run_id":"r","metrics":{"duration_ms":-1}}',
    '{"run_id":"r","success":"yes"}', '{"metrics":{}}', '{"run_id":"r","metrics":[]}']) {
    writeFileSync(path, data);
    reject();
  }
  truncateSync(path, 16 * 1024 * 1024 + 1);
  reject();
  rmSync(path);
  writeFileSync(join(root, "other"), '{"run_id":"private-note"}');
  symlinkSync("other", path);
  reject();
});

test("three isolated measurements feed comparison without persisting puzzle answers", t => {
  const root = mkdtempSync(join(tmpdir(), "offline-"));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const dirs = ["a", "b", "c"].map(name => {
    const r = run("solve", "--measure", "--demo");
    assert.equal(r.status, 0, r.stderr);
    const data = JSON.parse(r.stdout);
    assert.equal(data.verified, 6);
    assert.equal(data.total, 6);
    assert.ok(data.metrics.duration_ms > 0);
    assert.doesNotMatch(r.stdout, /answers|answerSha256|flag\{|CTF\{/);
    const dir = join(root, name);
    mkdirSync(dir);
    writeFileSync(join(dir, "result.json"), r.stdout);
    return dir;
  });
  const first = JSON.parse(run("report", dirs[0]!).stdout);
  assert.equal(first.verified, 6);
  assert.equal(first.total, 6);
  const comparison = run("compare", ...dirs);
  assert.equal(comparison.status, 0, comparison.stderr);
  const summary = JSON.parse(comparison.stdout);
  assert.equal(summary.reported_successes, 3);
  assert.equal(summary.duration_ms.samples, 3);
  assert.equal(summary.total_tokens.mean, 0);
  assert.equal(summary.cost_usd.mean, 0);

  const plain = run("solve", "--measure", "--text", "-");
  assert.equal(plain.status, 0, plain.stderr);
  assert.equal(JSON.parse(plain.stdout).success, null);
  assert.doesNotMatch(plain.stdout, /synt|flag\{/);
  writeFileSync(join(dirs[0]!, "result.json"), plain.stdout);
  assert.equal(run("compare", ...dirs).status, 2);
});
