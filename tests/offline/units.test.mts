import assert from "node:assert/strict";
import {mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {test} from "node:test";
import {
  ReportError,
  TEXT_MEASUREMENT,
  resultContractIssue,
  resultMetricIssue,
  validateResultContract,
} from "../../src/harness/offline/contract.mts";
import {summarizeExport} from "../../src/harness/offline/events.mts";
import {openLocalReadStream, readLocalText} from "../../src/harness/offline/files.mts";
import {compare, projectResult} from "../../src/harness/offline/metrics.mts";
import {fullReport, readResult} from "../../src/harness/offline/report.mts";

function temp(t: {after(fn: () => void): void}): string {
  const dir = mkdtempSync(join(tmpdir(), "offline-unit-"));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  return dir;
}

test("the shared result contract rejects malformed fields and versions", () => {
  for (const result of [
    null,
    [],
    "result",
    {run_id: " "},
    {run_id: "r", schema_version: "future"},
    {run_id: "r", success: 1},
    {run_id: "r", score: "1"},
    {run_id: "r", status: 1},
    {run_id: "r", metrics: []},
  ]) {
    assert.throws(() => validateResultContract(result), ReportError);
  }
  assert.equal(resultContractIssue({run_id: "r", success: 1})?.field, "success");
  assert.equal(resultContractIssue({run_id: "r", score: "1"})?.field, "score");
  assert.equal(resultContractIssue({run_id: "r", status: 1})?.field, "status");
  assert.equal(resultContractIssue({run_id: "r", metrics: []})?.field, "metrics");
  assert.equal(resultContractIssue({run_id: "r", success: true, score: 1, status: "x", metrics: {}}), null);
  const projection = projectResult({
    run_id: "r", schema_version: "harness/result/v2", task_id: "t", success: null,
    metrics: {duration_ms: 1, total_tokens: 2, cost_usd: 0},
  });
  assert.equal(projection.summary.success, null);
  assert.deepEqual(projection.task, ["local", "t"]);
});

test("text measurement validation and comparison rules fail closed", () => {
  const base = {
    run_id: "r", schema_version: TEXT_MEASUREMENT, task_id: "a".repeat(64),
    total: 6, verified: 6, success: true,
    metrics: {duration_ms: 1.5, total_tokens: 0, cost_usd: 0},
  };
  assert.equal(projectResult(base).summary.verified, 6);
  for (const broken of [
    {...base, total: 0},
    {...base, verified: 7},
    {...base, verified: 5},
    {...base, success: false},
    {...base, metrics: {duration_ms: -1, total_tokens: 0, cost_usd: 0}},
    {...base, metrics: {duration_ms: 1, total_tokens: 1, cost_usd: 0}},
    {...base, task_id: "short"},
    {...base, case_id: "x"},
    {...base, benchmark: {}},
  ]) {
    assert.throws(() => projectResult(broken), ReportError);
  }
  const other = {...base, run_id: "s", success: false, verified: 0};
  assert.throws(() => compare([projectResult(other)]), ReportError);
  assert.throws(
    () => compare([projectResult(base), projectResult({...base})]),
    /Duplicate run ID/,
  );
  const mismatched = {...base, run_id: "x", case_id: undefined, task_id: "b".repeat(64)};
  assert.throws(
    () => compare([projectResult(base), projectResult(mismatched)]),
    /different tasks/,
  );
  const noIdentity = {run_id: "n", success: true, metrics: {duration_ms: 1}};
  assert.throws(
    () => compare([projectResult(noIdentity), projectResult({...noIdentity, run_id: "m"})]),
    /without a task identity/,
  );
  assert.equal(compare([projectResult(base), projectResult({...base, run_id: "z", success: true})]).runs, 2);
});

test("local file reading and streaming reject unsafe inputs", async (t) => {
  const dir = temp(t);
  const file = join(dir, "file.txt");
  writeFileSync(file, "hello\n");
  assert.equal(readLocalText(file), "hello\n");
  const stream = openLocalReadStream(file);
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  assert.equal(Buffer.concat(chunks).toString(), "hello\n");
  symlinkSync(file, join(dir, "link"));
  assert.throws(() => readLocalText(join(dir, "link")), Error);
  assert.throws(() => openLocalReadStream(join(dir, "link")), Error);
  mkdirSync(join(dir, "folder"));
  assert.throws(() => openLocalReadStream(join(dir, "folder")), ReportError);
  assert.throws(() => readLocalText(join(dir, "absent")), Error);
});

test("streaming CSV accepts valid rows and computes an unsorted median", async (t) => {
  const dir = temp(t);
  const path = join(dir, "events.csv");
  const header = '"时间","事件类型","关联题目","题目编码","附加信息"';
  const row = (time: string, type: string, id = "") =>
    `"2026/12/14 ${time}","${type}","t","${id}","d"\r\n`;
  writeFileSync(
    path,
    "\uFEFF" + header + "\r\n" +
      row("10:00:00", "任务开始") +
      row("10:00:00", "启动靶场", "a") +
      row("10:00:00", "启动靶场", "b") +
      row("10:00:30", "关闭靶场", "a") +
      row("10:02:00", "关闭靶场", "b") +
      row("10:02:00", "启动靶场", "a") +
      row("10:03:10", "关闭靶场", "a") +
      row("10:03:20", "任务结束", ""),
  );
  const summary = await summarizeExport(path);
  assert.equal(summary.records, 8);
  assert.equal(summary.end_recorded, true);
  assert.equal(summary.closed, 3);
  assert.equal(summary.duration.median_seconds, 70);
  assert.equal(summary.duration.max_seconds, 120);
  assert.equal(summary.restarts.count, 1);
  assert.equal(summary.restarts.median_gap_seconds, 90);
  assert.equal(summary.restarts.within_30s, 0);
  for (const bad of ["", header, header + "\r\n" + row("10:00:00", "启动靶场", "a"),
    header + "\r\n" + row("10:00:00", "任务开始") + row("10:00:01", "关闭靶场", "a")]) {
    writeFileSync(path, bad);
    await assert.rejects(() => summarizeExport(path), ReportError);
  }
  symlinkSync(path, join(dir, "csvlink"));
  await assert.rejects(() => summarizeExport(join(dir, "csvlink")), ReportError);
  await assert.rejects(() => summarizeExport(join(dir, "missing.csv")), ReportError);
  mkdirSync(join(dir, "csvdir"));
  await assert.rejects(() => summarizeExport(join(dir, "csvdir")), ReportError);
});

test("full reports render attribution, timing and refusal summaries", (t) => {
  const dir = temp(t);
  mkdirSync(join(dir, "run"));
  writeFileSync(join(dir, "run", "result.json"), JSON.stringify({
    run_id: "r", schema_version: "harness/result/v2", task_id: "t", success: true,
    executor_summary: [{prompt: "p", provider: "x", model: "m", sessions: 2,
      submissions: 1, completed_sessions: 1, total_tokens: 10}],
    metrics: {
      duration_ms: 5, submissions_attempted: 1, first_submission_ms: 2,
      submitted_at_fraction: 0.5, total_tokens: 10, cost_usd: 0,
      tool_time_ms: 3, tool_calls: 2, tool_failures: 1, refusal_count: 2,
      last_refusal_reason: "policy", context_tokens_final: 99,
      steer_counts: {verify: 2, repair: 1},
      slow_tool_calls: [{tool: "bash", duration_ms: 4}, null],
    },
  }));
  const text = fullReport(readResult(join(dir, "run")));
  assert.match(text, /executor attribution/);
  assert.match(text, /first at 2 ms/);
  assert.match(text, /provider refusals: 2/);
  assert.match(text, /slowest calls/);
  assert.match(text, /verify=2/);

  mkdirSync(join(dir, "measure"));
  writeFileSync(join(dir, "measure", "result.json"), JSON.stringify({
    run_id: "m", schema_version: TEXT_MEASUREMENT, task_id: "a".repeat(64),
    total: 2, verified: 1, success: false,
    metrics: {duration_ms: 1, total_tokens: 0, cost_usd: 0},
  }));
  assert.match(fullReport(readResult(join(dir, "measure"))), /Local digest matches: 1 \/ 2/);
  mkdirSync(join(dir, "bad"));
  writeFileSync(join(dir, "bad", "result.json"), "{}");
  assert.throws(() => readResult(join(dir, "bad")), ReportError);
  assert.throws(() => readResult(join(dir, "missing")), Error);
});

test("offline metric validation covers measurements, timing and identities", () => {
  const text = {
    run_id: "r", schema_version: TEXT_MEASUREMENT, task_id: "a".repeat(64),
    total: 1, verified: 1, success: true,
    metrics: {duration_ms: 1, total_tokens: 0, cost_usd: 0},
  };
  assert.throws(
    () => projectResult({...text, metrics: {duration_ms: null, total_tokens: 0, cost_usd: 0}}),
    /Invalid local measurement/,
  );
  for (const metrics of [
    {submitted_at_fraction: 0.5},
    {submissions_attempted: 0, first_submission_ms: 10},
    {tool_calls: 1, tool_failures: 2},
    {duration_ms: -1},
  ]) {
    assert.throws(() => projectResult({run_id: "r", task_id: "t", metrics}), ReportError);
  }
  assert.throws(
    () => projectResult({run_id: "r", benchmark: {type: "x"}, task_id: "t"}),
    /Ambiguous benchmark/,
  );
  assert.throws(
    () => projectResult({run_id: "r", benchmark: "x"}),
    /Ambiguous benchmark/,
  );
  assert.equal(projectResult({
    run_id: "r", benchmark: {type: "x", case_id: "c"}, metrics: {duration_ms: 1},
  }).summary.run_id, "r");
  assert.equal(projectResult({run_id: "r", case_id: "c", metrics: {duration_ms: 1}}).summary.run_id, "r");
  assert.equal(projectResult({run_id: "r", metrics: {duration_ms: 1}}).task, null);
  const base = {run_id: "a", task_id: "t", success: true, metrics: {duration_ms: 1}};
  const compareSummary = compare([
    projectResult(base),
    projectResult({...base, run_id: "b", success: false, metrics: {duration_ms: 3}}),
  ]);
  assert.equal(compareSummary.reported_successes, 1);
  assert.equal(compareSummary.reported_failures, 1);
  assert.equal(compareSummary.duration_ms.mean, 2);
});

test("streaming CSV counts other events, failed answers and odd medians", async (t) => {
  const dir = temp(t);
  const path = join(dir, "events.csv");
  const header = '"时间","事件类型","关联题目","题目编码","附加信息"';
  const row = (time: string, type: string, id = "") =>
    `"2026/12/14 ${time}","${type}","t","${id}","d"\r\n`;
  writeFileSync(path, header + "\r\n" +
    row("10:00:00", "任务开始") +
    row("10:00:01", "启动靶场", "a") +
    row("10:00:10", "答题失败", "a") +
    row("10:00:11", "其他事件") +
    row("10:00:21", "关闭靶场", "a") +
    row("10:00:22", "启动靶场", "a") +
    row("10:00:32", "关闭靶场", "a") +
    row("10:00:42", "启动靶场", "a") +
    row("10:01:12", "关闭靶场", "a"));
  const summary = await summarizeExport(path);
  assert.equal(summary.failed_answer_events, 1);
  assert.equal(summary.other_events, 1);
  assert.equal(summary.closed, 3);
  assert.equal(summary.duration.median_seconds, 20);
  assert.equal(summary.restarts.median_gap_seconds, 5.5);
});

test("streaming CSV rejects malformed UTF-8 instead of merging subject codes", async (t) => {
  const dir = temp(t);
  const path = join(dir, "bad-encoding.csv");
  const header = Buffer.from('"时间","事件类型","关联题目","题目编码","附加信息"\r\n');
  const prefix = (time: string, type: string) =>
    Buffer.from(`"2026/12/14 ${time}","${type}","t","`, "utf8");
  const suffix = Buffer.from('","d"\r\n', "utf8");
  const bytes = Buffer.concat([
    header,
    prefix("10:00:00", "任务开始"), suffix,
    prefix("10:00:01", "启动靶场"), Buffer.from([0xff]), suffix,
    prefix("10:00:10", "关闭靶场"), Buffer.from([0xfe]), suffix,
  ]);
  writeFileSync(path, bytes);
  await assert.rejects(() => summarizeExport(path), ReportError);
});

test("streaming CSV rejects malformed rows, times and transitions", async (t) => {
  const dir = temp(t);
  const path = join(dir, "bad.csv");
  const header = '"时间","事件类型","关联题目","题目编码","附加信息"';
  const row = (time: string, type: string, id = "") =>
    `"${time}","${type}","t","${id}","d"\r\n`;
  for (const body of [
    header + "\r\n" + row("bad-time", "任务开始"),
    header + "\r\n" + row("2026/12/14 10:00:00", "任务开始") + row("2026/12/13 09:00:00", "其他事件"),
    header + "\r\n" + row("2026/12/14 10:00:00", "任务开始") + row("2026/12/14 10:00:00", "任务开始"),
    header + "\r\n" + row("2026/12/14 10:00:00", "任务开始") + row("2026/12/14 10:00:01", "关闭靶场", "a"),
    header + "\r\n" + row("2026/12/14 10:00:00", "任务开始") + row("2026/12/14 10:00:01", "启动靶场") +
      row("2026/12/14 10:00:02", "启动靶场", "a"),
    header + "\r\n" + row("2026/12/14 10:00:00", "任务开始") +
      row("2026/12/14 10:00:01", "启动靶场", "a") + row("2026/12/14 10:00:02", "任务开始"),
    header + "\r\n" + row("2026/12/14 10:00:00", "任务开始") + row("2026/12/14 10:00:01", "任务结束") +
      row("2026/12/14 10:00:02", "其他事件"),
    '"wrong","header"\r\n' + row("2026/12/14 10:00:00", "任务开始"),
  ]) {
    writeFileSync(path, body);
    await assert.rejects(() => summarizeExport(path), ReportError);
  }
});

test("shared metric contract rejects failure counts above calls", () => {
  assert.equal(resultMetricIssue({metrics: {tool_calls: 1, tool_failures: 3}})?.field,
    "metrics.tool_failures");
  assert.equal(resultMetricIssue({metrics: {tool_calls: 3, tool_failures: 1}}), null);
  assert.equal(resultMetricIssue({metrics: {}}), null);
  assert.equal(resultMetricIssue({}), null);
  assert.equal(resultMetricIssue({metrics: "bad"}), null);
});
