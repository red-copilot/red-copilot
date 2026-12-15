import {test} from "node:test";
import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, truncateSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join, resolve} from "node:path";

const cli = resolve("src/harness/offline/engine.mjs");
const canIsolate = spawnSync("/usr/bin/unshare", ["-Ur", "true"], {encoding:"utf8"}).status === 0;
const isolationSkip = {skip: canIsolate ? false : "unprivileged user/network namespaces unavailable"};
function run(...args: string[]) {
  return spawnSync(process.execPath, ["--disable-warning=ExperimentalWarning", cli, ...args],
    {encoding:"utf8", timeout:10000, env:{}, input:"synt{grfg}\n"});
}

test("the root CLI routes text through the network-isolated launcher", isolationSkip, () => {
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
    '{"run_id":"r","success":"yes"}', '{"run_id":"r","success":1}',
    '{"run_id":"r","score":"1"}', '{"run_id":"r","status":1}',
    '{"metrics":{}}', '{"run_id":"r","metrics":[]}']) {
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

test("three isolated measurements feed comparison without persisting puzzle answers", isolationSkip, t => {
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

test("full and summary reports apply the same checks to measurements and run identity", t => {
  const root = mkdtempSync(join(tmpdir(), "offline-"));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  for (const invalid of [
    {success:"true"}, {success:1}, {score:"1"}, {status:1},
    {schema_version:"harness/result/v99", task_id:"same"},
    {task_id:"one", case_id:"two", metrics:{total_tokens:10}},
    {metrics:{first_submission_ms:-1}}, {metrics:{submitted_at_fraction:2}},
    {metrics:{submissions_attempted:0, first_submission_ms:25}},
    {metrics:{tool_time_ms:"0"}}, {metrics:{tool_calls:1, tool_failures:2}},
  ]) {
    writeFileSync(join(root, "result.json"), JSON.stringify({run_id:"r", ...invalid}));
    for (const flags of [[], ["--full"]]) {
      const r = run("report", ...flags, root);
      assert.equal(r.status, 2, JSON.stringify({invalid, flags}));
      assert.equal(r.stdout, "");
    }
  }
});

test("local text measurements cannot be compared as unrelated core results", t => {
  const root = mkdtempSync(join(tmpdir(), "offline-"));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const dirs = ["a","b"].map(run_id => {
    const dir = join(root, run_id);
    mkdirSync(dir);
    const fields = run_id === "a" ? {
      schema_version:"harness/offline-ctf/v1", total:1, verified:1, success:true,
      metrics:{duration_ms:1, total_tokens:0, cost_usd:0},
    } : {duration_ms:1000, metrics:{tokens:10}};
    writeFileSync(join(dir, "result.json"), JSON.stringify({run_id, case_id:"shared", ...fields}));
    return dir;
  });
  const r = run("compare", ...dirs);
  assert.equal(r.status, 2);
  assert.equal(r.stdout, "");
});

const header = '"时间","事件类型","关联题目","题目编码","附加信息"';
function eventRow(time: string, type: string, id = "") {
  return `"2026/12/14 ${time}","${type}","private name","${id}","private, ""value"""\r\n`;
}

test("event export distinguishes overlapping intervals, gaps, points, and open tails", t => {
  const root = mkdtempSync(join(tmpdir(), "events-"));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const file = join(root, "events.csv");
  const content = "\uFEFF" + header + "\r\n" +
    eventRow("18:00:00","任务开始") +
    eventRow("18:00:00","启动靶场","private_a") +
    eventRow("18:00:01","启动靶场","private_b") +
    eventRow("18:01:00","得分成功","private_b") +
    eventRow("18:01:01","得分成功","private_b") +
    eventRow("18:03:00","关闭靶场","private_b") +
    eventRow("18:10:00","关闭靶场","private_a") +
    eventRow("18:10:30","启动靶场","private_a") +
    eventRow("18:10:40","答题失败","private_a");
  writeFileSync(file, content);
  const r = run("events", file);
  assert.equal(r.status, 0, r.stderr);
  const data = JSON.parse(r.stdout);
  assert.equal(data.records, 9);
  assert.equal(data.first_event, "2026/12/14 18:00:00");
  assert.equal(data.last_event, "2026/12/14 18:10:40");
  assert.equal(data.window_seconds, 640);
  assert.equal(data.end_recorded, false);
  assert.equal(data.starts, 3);
  assert.equal(data.closed, 2);
  assert.equal(data.open_at_cutoff, 1);
  assert.equal(data.open_observed_seconds, 10);
  assert.equal(data.score_events, 2);
  assert.equal(data.subjects_with_score, 1);
  assert.equal(data.without_score.subjects, 1);
  assert.equal(data.without_score.closed, 1);
  assert.equal(data.without_score.closed_seconds, 600);
  assert.equal(data.closed_seconds, 779);
  assert.equal(data.duration.exactly_600s, 1);
  assert.equal(data.duration.max_seconds, 600);
  assert.equal(data.duration.median_seconds, 389.5);
  assert.equal(data.restarts.subjects_restarted, 1);
  assert.equal(data.restarts.within_30s, 1);
  assert.equal(data.restarts.median_gap_seconds, 30);
  assert.doesNotMatch(r.stdout + r.stderr, /private|value/);
  assert.equal(r.stdout, run("events", file).stdout);
  assert.equal(readFileSync(file,"utf8"), content);
});

test("event input rejects inconsistent records and never echoes their contents", t => {
  const root = mkdtempSync(join(tmpdir(), "events-"));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const file = join(root, "events.csv");
  const first = eventRow("18:00:00","任务开始");
  const start = eventRow("18:00:05","启动靶场","private_a");
  for (const data of [
    "private", first.trimEnd() + ",private", first + start + start, first + eventRow("18:05:00","关闭靶场","private_a"),
    first + start + eventRow("18:00:02","关闭靶场","private_a"),
    first + eventRow("25:01:00","启动靶场","private_a"), first + '"private',
    first + eventRow("18:12:01","启动靶场"), first + eventRow("18:00:02","任务结束") + start,
  ]) {
    writeFileSync(file, header + "\r\n" + data);
    const r = run("events", file);
    assert.equal(r.status, 2);
    assert.equal(r.stdout, "");
    assert.doesNotMatch(r.stderr, /private/);
  }
});

test("closed event exports do not invent a duration for missing observations", t => {
  const root = mkdtempSync(join(tmpdir(), "events-"));
  t.after(() => rmSync(root, {recursive:true, force:true}));
  const file = join(root, "events.csv");
  writeFileSync(file, header + "\r\n" + eventRow("18:00:00","任务开始") + eventRow("18:01:00","任务结束"));
  const r = run("events", file);
  assert.equal(r.status, 0, r.stderr);
  const data = JSON.parse(r.stdout);
  assert.equal(data.end_recorded, true);
  assert.equal(data.duration.max_seconds, null);
  assert.equal(data.restarts.median_gap_seconds, null);
  assert.equal(data.restarts.subjects_restarted, 0);
  assert.equal(data.without_score.closed, 0);
  assert.equal(data.open_at_cutoff, 0);
});
