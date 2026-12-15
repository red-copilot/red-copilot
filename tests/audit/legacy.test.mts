import assert from "node:assert/strict";
import {
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import {join} from "node:path";
import {test} from "node:test";

import {auditLegacy, pythonBasename} from "../../src/harness/audit/legacy.mts";
import type {LegacyAuditOptions, PrefetchedEntry} from "../../src/harness/audit/legacy.mts";
import {defaultLimits, SCHEMA_VERSION, STATEMENT} from "../../src/harness/audit/types.mts";
import type {AuditIssue, AuditLimits, AuditReport} from "../../src/harness/audit/types.mts";
import {
  event,
  prefetchedData,
  tempDir,
  writeRun,
  writeVerifiedV2Run,
} from "./support.mts";

function reportOf(directory: string, options: LegacyAuditOptions = {}): AuditReport {
  const outcome = auditLegacy(directory, options);
  if (outcome.kind !== "report") throw new Error("expected report, got core dispatch");
  return outcome.report;
}

function codes(report: AuditReport): string[] {
  return report.issues.map((item) => item.code);
}

function issue(
  report: AuditReport,
  code: string,
  file?: string,
): AuditIssue | undefined {
  return report.issues.find(
    (item) => item.code === code && (file === undefined || item.file === file),
  );
}

function tinyLimits(overrides: Partial<AuditLimits>): AuditLimits {
  return {...defaultLimits(), ...overrides};
}

test("pythonBasename matches pathlib name semantics", () => {
  assert.equal(pythonBasename(""), "");
  assert.equal(pythonBasename("."), "");
  assert.equal(pythonBasename("/"), "");
  assert.equal(pythonBasename("a/b/"), "b");
  assert.equal(pythonBasename("a/./b"), "b");
  assert.equal(pythonBasename("a/.."), "..");
});

test("a clean trace-only run is consistent and run_id falls back to the directory", (t) => {
  const root = tempDir(t);
  writeRun(join(root, "run"));
  const report = reportOf(join(root, "run"));
  assert.equal(report.status, "consistent");
  assert.equal(report.schema_version, SCHEMA_VERSION);
  assert.equal(report.statement, STATEMENT);
  assert.equal(report.run_id, "run_audit");
  assert.deepEqual(report.issues, []);
  assert.deepEqual(Object.keys(report.counts).sort(), [
    "claims",
    "contradicted",
    "events",
    "objective_verdicts",
    "pending",
    "unavailable",
    "untraceable_verdicts",
    "verified",
  ]);
  assert.equal(report.counts["events"], 1);
  assert.ok(report.inputs["result.json"]?.["sha256"]);

  const fallback = join(root, "no-run-id");
  writeRun(fallback, {
    result: {status: "finished", success: true, score: 1.0},
    events: [event("run.finished", {status: "finished", success: true, score: 1.0}, "end")],
  });
  assert.equal(reportOf(fallback).run_id, "no-run-id");
});

test("missing directories, missing files and unsafe inputs report warnings", (t) => {
  const root = tempDir(t);
  const absent = reportOf(join(root, "absent"));
  assert.equal(absent.status, "incomplete");
  assert.equal(absent.run_id, "absent");
  assert.deepEqual(codes(absent), ["run_directory_missing"]);
  assert.equal(absent.issues[0]?.file, ".");
  assert.equal(absent.issues[0]?.severity, "warning");
  assert.deepEqual(absent.counts, {});

  const notDir = join(root, "file");
  writeFileSync(notDir, "x");
  assert.deepEqual(codes(reportOf(notDir)), ["run_directory_missing"]);

  const empty = join(root, "empty");
  mkdirSync(empty);
  const missing = reportOf(empty);
  assert.equal(missing.status, "incomplete");
  assert.deepEqual(
    missing.issues.map((item) => [item.code, item.file, item.severity]),
    [
      ["missing_required_file", "result.json", "warning"],
      ["missing_required_file", "trace.jsonl", "warning"],
    ],
  );

  const symlinked = join(root, "symlink");
  mkdirSync(symlinked);
  writeFileSync(join(symlinked, "target"), "{}");
  symlinkSync("target", join(symlinked, "result.json"));
  writeFileSync(join(symlinked, "trace.jsonl"), "");
  symlinkSync("missing-target", join(symlinked, "progress.json"));
  const unsafe = reportOf(symlinked);
  assert.equal(issue(unsafe, "unsafe_or_invalid_input", "result.json")?.severity, "warning");
  assert.equal(issue(unsafe, "unsafe_or_invalid_input", "progress.json")?.severity, "warning");

  const directoryInput = join(root, "directory-input");
  mkdirSync(join(directoryInput, "result.json"), {recursive: true});
  writeFileSync(join(directoryInput, "trace.jsonl"), "");
  const dirIssue = issue(reportOf(directoryInput), "unsafe_or_invalid_input", "result.json");
  assert.equal(dirIssue?.severity, "warning");

  const optionalDir = join(root, "optional-dir");
  writeRun(optionalDir);
  mkdirSync(join(optionalDir, "progress.json"));
  assert.equal(
    issue(reportOf(optionalDir), "unsafe_or_invalid_input", "progress.json")?.severity,
    "warning",
  );
});

test("input size limits apply across required and optional files", (t) => {
  const root = tempDir(t);
  const first = join(root, "first");
  writeRun(first);
  const limited = reportOf(first, {limits: tinyLimits({max_input_bytes: 8})});
  assert.equal(limited.status, "incomplete");
  assert.ok(issue(limited, "input_size_limit_exceeded", "result.json"));
  assert.ok(issue(limited, "input_size_limit_exceeded", "trace.jsonl"));

  const second = join(root, "second");
  writeRun(second, {
    result: {run_id: "r"},
    events: [event("run.finished", {status: "finished", success: true, score: 1.0}, "end")],
  });
  const resultBytes = readFileSync(join(second, "result.json")).length;
  const afterResult = reportOf(second, {
    limits: tinyLimits({max_input_bytes: resultBytes + 5}),
  });
  assert.deepEqual(
    afterResult.issues
      .filter((item) => item.code === "input_size_limit_exceeded")
      .map((item) => item.file),
    ["trace.jsonl"],
  );
  assert.deepEqual(Object.keys(afterResult.inputs), ["result.json"]);
});

test("prefetched entries reproduce read errors, races and early directory failures", (t) => {
  const root = tempDir(t);
  const directory = join(root, "prefetch");
  writeRun(directory, {progress: {objective_completed: true}});
  const resultRaw = readFileSync(join(directory, "result.json"));
  const traceRaw = readFileSync(join(directory, "trace.jsonl"));
  const progressRaw = readFileSync(join(directory, "progress.json"));

  const race = reportOf(directory, {
    prefetched: [
      prefetchedData("result.json", resultRaw, {changed_during_read: true}),
      prefetchedData("trace.jsonl", traceRaw),
      {name: "progress.json", kind: "skipped"},
      {name: "world.events.jsonl", kind: "error", code: "custom_error", file: "world.events.jsonl"},
      {name: "world.snapshot.json", kind: "skipped"},
    ],
  });
  assert.equal(race.status, "incomplete");
  assert.ok(issue(race, "input_changed_during_read", "result.json"));
  assert.ok(issue(race, "custom_error", "world.events.jsonl"));
  assert.equal(race.inputs["result.json"]?.["changed_during_read"], true);

  const prefetchErrorDefaultCode = reportOf(directory, {
    prefetched: [
      prefetchedData("result.json", resultRaw),
      prefetchedData("trace.jsonl", traceRaw),
      {name: "progress.json", kind: "error"},
    ],
  });
  assert.ok(issue(prefetchErrorDefaultCode, "unsafe_or_invalid_input", "progress.json"));

  const early = reportOf(directory, {
    prefetched: [
      prefetchedData("result.json", resultRaw),
      prefetchedData("progress.json", progressRaw, {changed_during_read: true}),
      {name: "trace.jsonl", kind: "os_error"},
    ],
  });
  assert.equal(early.status, "incomplete");
  assert.equal(early.run_id, "prefetch");
  assert.deepEqual(Object.keys(early.inputs), ["result.json", "progress.json"]);
  assert.deepEqual(codes(early), ["input_changed_during_read", "run_directory_read_error"]);
  assert.deepEqual(early.counts, {});

  assert.throws(() =>
    reportOf(directory, {
      prefetched: [{name: "result.json", kind: "data", summary: {}}],
    }),
  );
  assert.throws(() =>
    reportOf(directory, {
      prefetched: [{name: "result.json", kind: "data", raw: "", summary: null}],
    }),
  );
  assert.throws(() =>
    reportOf(directory, {
      prefetched: [{name: "result.json", kind: "other" as PrefetchedEntry["kind"]}],
    }),
  );

  const noName = reportOf(directory, {
    prefetched: [
      prefetchedData("result.json", resultRaw),
      prefetchedData("trace.jsonl", traceRaw),
    ],
    run_name: "",
  });
  assert.equal(noName.run_id, "run_audit");
});

test("malformed JSON, JSONL limits and line classification", (t) => {
  const root = tempDir(t);
  const baseResult = JSON.stringify({
    run_id: "r",
    status: "finished",
    success: true,
    score: 1.0,
  });
  const goodTrace = JSON.stringify(
    event("run.finished", {status: "finished", success: true, score: 1.0}, "end"),
  );

  const badResult = join(root, "bad-result");
  writeRun(badResult, {
    raw: {"result.json": "{", "trace.jsonl": ""},
  });
  assert.ok(issue(reportOf(badResult), "invalid_json", "result.json"));

  const shapeResult = join(root, "shape-result");
  writeRun(shapeResult, {
    raw: {"result.json": "[]", "trace.jsonl": ""},
  });
  assert.ok(issue(reportOf(shapeResult), "invalid_json_shape", "result.json"));

  const badLines = join(root, "bad-lines");
  writeRun(badLines, {
    raw: {
      "result.json": baseResult,
      "trace.jsonl": [
        "[]",
        "{bad",
        '{"event_id":"ok","type":"run.finished","data":{"status":"finished","success":true,"score":1.0}}',
        "{truncated",
      ].join("\n") + "\n",
    },
  });
  const lineReport = reportOf(badLines);
  assert.ok(issue(lineReport, "invalid_event_shape", "trace.jsonl"));
  assert.ok(issue(lineReport, "invalid_event_json", "trace.jsonl"));
  assert.ok(issue(lineReport, "truncated_event", "trace.jsonl"));

  const truncated = join(root, "truncated");
  writeRun(truncated, {
    raw: {
      "result.json": baseResult,
      "trace.jsonl": '{"event_id":"a","type":"run.finished"' ,
    },
  });
  assert.ok(issue(reportOf(truncated), "truncated_event", "trace.jsonl"));

  const crlf = join(root, "crlf");
  writeRun(crlf, {
    raw: {
      "result.json": baseResult,
      "trace.jsonl": "  \r\n\t\n" + goodTrace + "\r\n",
    },
  });
  assert.equal(reportOf(crlf).status, "consistent");

  const lineLimit = join(root, "line-limit");
  writeRun(lineLimit, {
    raw: {
      "result.json": baseResult,
      "trace.jsonl": "\n\n\n\n",
    },
  });
  const lineLimited = reportOf(lineLimit, {
    limits: tinyLimits({max_trace_events: 2}),
  });
  const lineIssue = issue(lineLimited, "line_count_limit_exceeded", "trace.jsonl");
  assert.equal(lineIssue?.line, 4);

  const sizeLimit = join(root, "size-limit");
  writeRun(sizeLimit);
  const oversized = reportOf(sizeLimit, {
    limits: tinyLimits({max_jsonl_line_bytes: 16}),
  });
  assert.ok(issue(oversized, "event_size_limit_exceeded", "trace.jsonl"));

  const eventLimit = join(root, "event-limit");
  writeRun(eventLimit, {
    events: [
      event("run.started", {}, "start"),
      event("run.finished", {status: "finished", success: true, score: 1.0}, "end"),
    ],
  });
  const counted = reportOf(eventLimit, {
    limits: tinyLimits({max_trace_events: 1}),
  });
  assert.ok(issue(counted, "event_count_limit_exceeded", "trace.jsonl"));
});

test("event deduplication and action verdict tracing", (t) => {
  const root = tempDir(t);
  const directory = join(root, "events");
  writeRun(directory, {
    result: {run_id: "r", status: "finished", success: true, score: 1.0},
    events: [
      event("progress.updated", {confirmed_fact: "claimed"}, "claim"),
      event("progress.updated", {confirmed_fact: ""}, "empty-claim"),
      event("progress.updated", {confirmed_fact: 3}, "non-claim"),
      event("goal.completed", {}, "goal"),
      event("objective.completed", {}, "objective"),
      event("tool.call", {objective_completed: true}, "completion-flag"),
      event("tool.call", {objective_completed: 1}, "completion-number"),
      event("tool.call", {tool_call_id: "tc"}, "tool-a", {action_id: "action-a"}),
      event("tool.call", {tool_call_id: ""}, "tool-empty"),
      event("tool.call", {"tool_call_id": 5}, "tool-number"),
      event("action.verified", {status: "verified", evidence: [{"evidence_id": "e"}]}, "verified", {action_id: "action-a"}),
      event("action.verified", {status: "pending"}, "pending", {action_id: "tc"}),
      event("action.verified", {status: "contradicted"}, "contradicted", {action_id: "action-a"}),
      event("action.verified", {status: "unavailable"}, "unavailable", {action_id: "action-a"}),
      event("action.verified", {status: "verified", evidence: []}, "no-evidence", {action_id: "action-a"}),
      event("action.verified", {status: "verified", evidence: "x"}, "bad-evidence", {action_id: "action-a"}),
      event("action.verified", {status: "verified", evidence: [{}]}, "empty-evidence", {action_id: "action-a"}),
      event("action.verified", {status: "verified", evidence: [{"evidence_id": ""}]}, "missing-id", {action_id: "action-a"}),
      event("action.verified", {status: "verified", evidence: [{"evidence_id": "e"}], action_id: "from-data"}, "fallback", {action_id: ""}),
      event("action.verified", {status: "verified", evidence: [{"evidence_id": "e"}]}, "untraceable", {action_id: "missing"}),
      event("action.verified", {status: "unknown"}, "unknown-status"),
      event("action.verified", {status: 5}, "numeric-status"),
      event("action.verified", {}, "missing-status"),
      {event_id: 5, type: "run.started", data: {}},
      event("run.finished", {status: "finished", success: true, score: 1.0}, "end"),
    ],
  });
  const report = reportOf(directory);
  assert.equal(report.counts["claims"], 5);
  assert.equal(report.counts["verified"], 7);
  assert.equal(report.counts["pending"], 1);
  assert.equal(report.counts["contradicted"], 1);
  assert.equal(report.counts["unavailable"], 1);
  assert.equal(report.counts["untraceable_verdicts"], 2);
  assert.ok(issue(report, "event_id_missing", "trace.jsonl"));
  assert.ok(issue(report, "claim_without_linked_evidence", "trace.jsonl"));
  assert.ok(issue(report, "completion_claim", "trace.jsonl"));
  assert.ok(issue(report, "verdict_evidence_missing", "trace.jsonl"));
  assert.ok(issue(report, "verdict_untraceable", "trace.jsonl"));
  assert.ok(issue(report, "verification_status_unknown", "trace.jsonl"));
  const missing = issue(report, "event_id_missing", "trace.jsonl");
  assert.equal(missing?.event_id, null);

  const duplicate = join(root, "duplicate");
  const finished = event("run.finished", {status: "finished", success: true, score: 1.0}, "end");
  writeRun(duplicate, {
    events: [
      finished,
      finished,
      {...finished, data: {status: "finished", success: false, score: 1.0}},
    ],
  });
  const duplicateReport = reportOf(duplicate);
  assert.equal(duplicateReport.counts["events"], 2);
  assert.ok(issue(duplicateReport, "duplicate_event", "trace.jsonl"));
  assert.equal(issue(duplicateReport, "event_id_conflict", "trace.jsonl")?.severity, "error");

  const numericEquality = join(root, "numeric-equality");
  writeRun(numericEquality, {
    events: [
      event("progress.updated", {nested: [true], other: {a: 1}}, "x"),
      event("progress.updated", {nested: [1], other: {a: 1.0}}, "x"),
    ],
  });
  const numericReport = reportOf(numericEquality);
  assert.ok(issue(numericReport, "duplicate_event", "trace.jsonl"));
  assert.equal(issue(numericReport, "event_id_conflict", "trace.jsonl"), undefined);
});

test("result, terminal and grader consistency checks", (t) => {
  const root = tempDir(t);
  const mismatch = join(root, "mismatch");
  writeRun(mismatch, {
    result: {run_id: "r", status: "error", success: false, score: 0},
    events: [
      event("grader.result", {success: true, score: 1.0}, "g1"),
      event("grader.result", {success: false}, "g2"),
      event("run.finished", {status: "finished", success: 1, score: 1}, "end"),
      event("run.finished", null, "end2"),
    ],
  });
  const report = reportOf(mismatch);
  assert.equal(report.status, "contradictory");
  assert.ok(issue(report, "terminal_result_mismatch", "trace.jsonl"));
  assert.ok(issue(report, "terminal_event_field_missing", "trace.jsonl"));
  assert.ok(report.issues.some((item) => item.code === "terminal_result_mismatch" && item.field === "status"));
  assert.ok(report.issues.some((item) => item.code === "terminal_result_mismatch" && item.field === "success"));
  assert.ok(report.issues.some((item) => item.code === "grader_event_field_missing" && item.field === "data.score"));

  const missingFields = join(root, "missing-fields");
  writeRun(missingFields, {
    result: {run_id: "r"},
    events: [event("run.finished", {}, "end"), event("grader.result", {}, "g")],
  });
  const missingReport = reportOf(missingFields);
  assert.equal(
    missingReport.issues.filter((item) => item.code === "terminal_event_field_missing").length,
    3,
  );
  assert.equal(
    missingReport.issues.filter((item) => item.code === "grader_event_field_missing").length,
    2,
  );
  assert.ok(issue(missingReport, "result_fields_missing", "result.json"));

  const noTerminal = join(root, "no-terminal");
  writeRun(noTerminal, {
    events: [event("run.started", {}, "start")],
  });
  assert.ok(issue(reportOf(noTerminal), "terminal_event_missing", "trace.jsonl"));

  const tolerance = join(root, "tolerance");
  writeRun(tolerance, {
    result: {run_id: "r", status: "finished", success: true, score: 1.0},
    events: [event("run.finished", {status: "finished", success: true, score: 1.0 + 1e-10}, "end")],
  });
  assert.equal(reportOf(tolerance).status, "consistent");

  const nonRecordData = join(root, "nonrecord-data");
  writeRun(nonRecordData, {
    events: [event("run.finished", [], "end")],
  });
  assert.ok(issue(reportOf(nonRecordData), "terminal_event_field_missing", "trace.jsonl"));
});

test("result contract and version checks reject malformed fields", (t) => {
  const root = tempDir(t);
  const base = {run_id: "r", status: "finished", success: true, score: 1.0};
  for (const [name, patch, field] of [
    ["success", {success: 1}, "success"],
    ["score", {score: "1"}, "score"],
    ["score-bool", {score: true}, "score"],
    ["status", {status: 1}, "status"],
    ["metrics", {metrics: []}, "metrics"],
  ] as const) {
    const directory = join(root, name);
    writeRun(directory, {
      result: {...base, ...patch},
      events: [event("run.finished", {status: "finished", success: true, score: 1.0}, "end")],
    });
    const report = reportOf(directory);
    assert.equal(report.status, "contradictory");
    assert.deepEqual(
      report.issues
        .filter((item) => item.code === "invalid_result_field")
        .map((item) => [item.field, item.severity]),
      [[field, "error"]],
    );
  }

  const nanScore = join(root, "nan-score");
  writeRun(nanScore, {
    raw: {
      "result.json": '{"run_id":"r","status":"finished","success":true,"score":NaN}',
      "trace.jsonl": "",
    },
  });
  assert.equal(
    issue(reportOf(nanScore), "invalid_result_field", "result.json")?.field,
    "score",
  );

  const nullFields = join(root, "null-fields");
  writeRun(nullFields, {
    result: {run_id: "r", status: null, success: null, score: null, metrics: null},
    events: [event("run.finished", {status: "finished", success: true, score: 1.0}, "end")],
  });
  assert.equal(issue(reportOf(nullFields), "invalid_result_field"), undefined);

  const versions = join(root, "versions");
  writeRun(versions, {
    result: {...base, schema_version: 9},
    events: [event("run.finished", {status: "finished", success: true, score: 1.0}, "end")],
  });
  assert.ok(issue(reportOf(versions), "unsupported_result_version", "result.json"));

  const supported = join(root, "supported");
  for (const version of [null, "harness/result/v1", "harness/result/v2"]) {
    writeRun(supported, {
      result: {...base, schema_version: version},
      events: [event("run.finished", {status: "finished", success: true, score: 1.0}, "end")],
    });
    assert.equal(issue(reportOf(supported), "unsupported_result_version"), undefined);
  }
});

test("progress, world events and snapshots emit cross-file checks", (t) => {
  const root = tempDir(t);
  const directory = join(root, "world");
  writeRun(directory, {
    result: {run_id: "r", status: "error", success: false, score: 0.0},
    events: [event("run.finished", {status: "error", success: false, score: 0.0}, "end")],
    progress: {schema_version: "future", objective_completed: true},
    snapshot: {
      schema_version: "future",
      goals: {
        done: {status: "completed", parent_id: null},
        active: {status: "active"},
        failed: {status: "failed", parent_id: "done"},
        child: {status: "completed", parent_id: "done"},
      },
    },
    extraFiles: {
      "world.events.jsonl": [
        JSON.stringify({
          schema_version: "harness/world/v1",
          id: "w1",
          kind: "goal",
          object: {status: "completed"},
          actor: "agent",
        }),
        JSON.stringify({
          id: 5,
          kind: "goal",
          object: {status: "completed"},
          actor: "agent:x",
        }),
        JSON.stringify({
          schema_version: "future",
          id: "w3",
          kind: "goal",
          object: {status: "completed"},
          actor: "agent:y",
        }),
        JSON.stringify({
          id: "w4",
          kind: "goal",
          object: {status: "completed"},
          actor: "user",
        }),
      ].join("\n") + "\n",
    },
  });
  const report = reportOf(directory);
  assert.ok(issue(report, "unsupported_world_snapshot_version", "world.snapshot.json"));
  assert.ok(issue(report, "unsupported_world_event_version", "world.events.jsonl"));
  assert.ok(issue(report, "completion_state_mismatch", "progress.json"));
  assert.ok(issue(report, "world_goal_result_mismatch", "world.snapshot.json"));
  assert.equal(report.counts["claims"], 3);
  const worldIssues = report.issues.filter(
    (item) => item.code === "completion_claim" && item.file === "world.events.jsonl",
  );
  assert.equal(worldIssues.length, 3);
  assert.equal(worldIssues[1]?.event_id, null);

  const matching = join(root, "matching");
  writeRun(matching, {
    result: {run_id: "r", status: "finished", success: true, score: 1.0},
    events: [event("run.finished", {status: "finished", success: true, score: 1.0}, "end")],
    progress: {schema_version: "harness/progress/v4", objective_completed: true},
    snapshot: {schema_version: "harness/world/v1", goals: {done: {status: "completed", parent_id: null}}},
    extraFiles: {
      "world.events.jsonl": JSON.stringify({
        schema_version: "harness/world/v1",
        id: "w1",
        kind: "goal",
        object: {status: "completed"},
        actor: "user",
      }) + "\n",
    },
  });
  const matchingReport = reportOf(matching);
  assert.equal(matchingReport.status, "consistent");
  assert.equal(matchingReport.counts["claims"], 0);

  const progressNumber = join(root, "progress-number");
  writeRun(progressNumber, {
    result: {run_id: "r", status: "finished", success: 1, score: 1.0},
    events: [event("run.finished", {status: "finished", success: true, score: 1.0}, "end")],
    progress: {objective_completed: true},
  });
  assert.equal(issue(reportOf(progressNumber), "completion_state_mismatch"), undefined);

  const badFiles = join(root, "bad-files");
  writeRun(badFiles, {
    raw: {
      "result.json": JSON.stringify({
        run_id: "r",
        status: "error",
        success: false,
        score: 0.0,
      }),
      "trace.jsonl": JSON.stringify(
        event("run.finished", {status: "error", success: false, score: 0.0}, "end"),
      ) + "\n",
      "progress.json": "{bad",
      "world.events.jsonl": "{bad\n[]\n",
      "world.snapshot.json": "[]",
    },
  });
  const badReport = reportOf(badFiles);
  assert.ok(issue(badReport, "invalid_json", "progress.json"));
  assert.ok(issue(badReport, "invalid_event_json", "world.events.jsonl"));
  assert.ok(issue(badReport, "invalid_json_shape", "world.snapshot.json"));

  const snapshotShapes = join(root, "snapshot-shapes");
  writeRun(snapshotShapes, {
    snapshot: {schema_version: "harness/world/v1", goals: {}},
  });
  assert.equal(issue(reportOf(snapshotShapes), "world_goal_result_mismatch"), undefined);

  const failedGoal = join(root, "failed-goal");
  writeRun(failedGoal, {
    snapshot: {goals: {g: {status: "failed"}}},
  });
  assert.ok(issue(reportOf(failedGoal), "world_goal_result_mismatch"));
});

test("v2 success requires a traceable verified objective verdict and projection", (t) => {
  const root = tempDir(t);
  const verified = join(root, "verified");
  writeVerifiedV2Run(verified);
  const verifiedReport = reportOf(verified);
  assert.equal(verifiedReport.status, "consistent", JSON.stringify(verifiedReport.issues));
  assert.equal(verifiedReport.counts["objective_verdicts"], 1);

  const missing = join(root, "missing");
  writeVerifiedV2Run(missing, {trace_verdict: false});
  const missingReport = reportOf(missing);
  assert.ok(issue(missingReport, "objective_verdict_missing_or_untraceable", "trace.jsonl"));
  assert.ok(issue(missingReport, "objective_verdict_projection_mismatch", "result.json"));

  const noTerminal = join(root, "no-terminal");
  writeVerifiedV2Run(noTerminal, {terminal_event: false});
  assert.ok(issue(reportOf(noTerminal), "objective_verdict_missing_or_untraceable", "trace.jsonl"));

  const projection = join(root, "projection");
  writeVerifiedV2Run(projection, {projection: {status: "other"}});
  assert.ok(issue(reportOf(projection), "objective_verdict_projection_mismatch", "result.json"));

  const projectionMissing = join(root, "projection-missing");
  writeVerifiedV2Run(projectionMissing, {result_progress: "not-a-record"});
  assert.ok(issue(reportOf(projectionMissing), "objective_verdict_projection_mismatch", "result.json"));

  const runMismatch = join(root, "run-mismatch");
  writeVerifiedV2Run(runMismatch, {result_run_id: "other"});
  assert.ok(issue(reportOf(runMismatch), "objective_verdict_run_mismatch", "trace.jsonl"));

  const untrusted = join(root, "untrusted");
  writeVerifiedV2Run(untrusted, {actor: "agent"});
  const untrustedReport = reportOf(untrusted);
  assert.ok(issue(untrustedReport, "objective_verdict_untrusted_actor", "trace.jsonl"));
  assert.ok(issue(untrustedReport, "objective_verdict_missing_or_untraceable", "trace.jsonl"));

  const invalidVerdict = join(root, "invalid-verdict");
  writeVerifiedV2Run(invalidVerdict, {status: "bogus"});
  assert.ok(issue(reportOf(invalidVerdict), "objective_verdict_invalid", "trace.jsonl"));

  const noEvidence = join(root, "no-evidence");
  writeVerifiedV2Run(noEvidence, {include_evidence: false});
  assert.ok(issue(reportOf(noEvidence), "objective_verdict_invalid", "trace.jsonl"));

  const reference = join(root, "reference");
  writeVerifiedV2Run(reference, {artifact_ref: "evidence/other.json"});
  assert.ok(issue(reportOf(reference), "objective_evidence_reference_mismatch", "trace.jsonl"));

  const identity = join(root, "identity");
  writeVerifiedV2Run(identity, {evidence_id: "wrong"});
  assert.ok(issue(reportOf(identity), "objective_evidence_id_mismatch", "trace.jsonl"));

  const uppercaseHash = join(root, "uppercase");
  const upperInfo = writeVerifiedV2Run(uppercaseHash);
  const digest = upperInfo.digest.toUpperCase();
  const data = structuredClone(upperInfo.verdictData) as Record<string, unknown>;
  const ref = (data["evidence"] as Record<string, unknown>[])[0]!;
  ref["artifact_hash"] = digest;
  ref["evidence_id"] = `sha256:${digest}`;
  ref["artifact_ref"] = `evidence/sha256/${digest}.json`;
  writeRun(uppercaseHash, {
    result: {
      schema_version: "harness/result/v2",
      run_id: "run_verified",
      status: "objective_completed",
      success: true,
      score: 100.0,
      progress: {objective_verdict: data},
    },
    events: [
      event("objective.verdict", data, "verdict", {actor: "harness"}),
      event("run.finished", {status: "objective_completed", success: true, score: 100.0}, "end"),
    ],
  });
  assert.ok(issue(reportOf(uppercaseHash), "objective_evidence_hash_invalid", "trace.jsonl"));
});

test("v2 revision supersession, conflicts and non-integer revisions", (t) => {
  const root = tempDir(t);
  const superseded = join(root, "superseded");
  const info = writeVerifiedV2Run(superseded);
  const contradicted = structuredClone(info.verdictData) as Record<string, unknown>;
  contradicted["world_revision"] = 4;
  contradicted["status"] = "contradicted";
  contradicted["evidence"] = [];
  const contradictionRef = {
    schema_version: "harness/evidence-ref/v1",
    evidence_id: "evidence",
    run_id: "run_verified",
    action_id: "objective-evaluation:run_verified",
    producer: "task_verifier",
    captured_at: info.verdictData["captured_at"],
    world_revision: 4,
    artifact_ref: "evidence/other.json",
  };
  contradicted["evidence"] = [contradictionRef];
  const result = JSON.parse(readFileSync(join(superseded, "result.json"), "utf8"));
  result["progress"]["objective_verdict"] = contradicted;
  const traceLines = readFileSync(join(superseded, "trace.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  const terminalIndex = traceLines.findIndex((item) => item["type"] === "run.finished");
  traceLines.splice(
    terminalIndex,
    0,
    event("objective.verdict", contradicted, "verdict-2", {actor: "harness"}),
  );
  writeFileSync(
    join(superseded, "result.json"),
    JSON.stringify(result),
  );
  writeFileSync(
    join(superseded, "trace.jsonl"),
    traceLines.map((item) => JSON.stringify(item)).join("\n") + "\n",
  );
  const supersededReport = reportOf(superseded);
  assert.equal(supersededReport.status, "contradictory");
  assert.ok(issue(supersededReport, "objective_verdict_superseded", "trace.jsonl"));
  assert.ok(issue(supersededReport, "objective_verdict_missing_or_untraceable", "trace.jsonl"));
  assert.equal(issue(supersededReport, "objective_verdict_conflict"), undefined);

  const conflict = join(root, "conflict");
  const conflictInfo = writeVerifiedV2Run(conflict);
  const conflictData = structuredClone(conflictInfo.verdictData) as Record<string, unknown>;
  conflictData["status"] = "contradicted";
  conflictData["evidence"] = [
    {
      schema_version: "harness/evidence-ref/v1",
      evidence_id: "evidence",
      run_id: "run_verified",
      action_id: "objective-evaluation:run_verified",
      producer: "task_verifier",
      captured_at: conflictInfo.verdictData["captured_at"],
      world_revision: 3,
      artifact_ref: "evidence/other.json",
    },
  ];
  const conflictResult = JSON.parse(readFileSync(join(conflict, "result.json"), "utf8"));
  conflictResult["progress"]["objective_verdict"] = conflictData;
  const conflictTrace = readFileSync(join(conflict, "trace.jsonl"), "utf8")
    .trim()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  const conflictIndex = conflictTrace.findIndex((item) => item["type"] === "run.finished");
  conflictTrace.splice(
    conflictIndex,
    0,
    event("objective.verdict", conflictData, "verdict-2", {actor: "harness"}),
  );
  writeFileSync(join(conflict, "result.json"), JSON.stringify(conflictResult));
  writeFileSync(
    join(conflict, "trace.jsonl"),
    conflictTrace.map((item) => JSON.stringify(item)).join("\n") + "\n",
  );
  const conflictReport = reportOf(conflict);
  assert.ok(issue(conflictReport, "objective_verdict_conflict", "trace.jsonl"));

  const floatRevision = join(root, "float-revision");
  writeVerifiedV2Run(floatRevision, {world_revision: 4});
  for (const name of ["trace.jsonl", "result.json"]) {
    const path = join(floatRevision, name);
    writeFileSync(path, readFileSync(path, "utf8").replaceAll('"world_revision":4', '"world_revision":4.0'));
  }
  const floatReport = reportOf(floatRevision);
  assert.equal(floatReport.issues.filter((item) => item.code === "objective_verdict_invalid").length, 0);
  assert.ok(issue(floatReport, "objective_verdict_missing_or_untraceable", "trace.jsonl"));

  const negativeRevision = join(root, "negative-revision");
  writeVerifiedV2Run(negativeRevision, {world_revision: -1});
  assert.ok(
    issue(reportOf(negativeRevision), "objective_verdict_invalid", "trace.jsonl"),
  );

  const invalidCurrent = join(root, "invalid-current");
  writeRun(invalidCurrent, {
    result: {
      schema_version: "harness/result/v2",
      run_id: "r",
      status: "objective_completed",
      success: true,
      score: 1.0,
      progress: {},
    },
    events: [
      event("objective.verdict", {world_revision: -1}, "bad", {actor: "harness"}),
      event("run.finished", {status: "objective_completed", success: true, score: 1.0}, "end"),
    ],
  });
  const invalidCurrentReport = reportOf(invalidCurrent);
  assert.ok(issue(invalidCurrentReport, "objective_verdict_invalid", "trace.jsonl"));
  assert.ok(
    issue(invalidCurrentReport, "objective_verdict_missing_or_untraceable", "trace.jsonl"),
  );
});

test("legacy dispatch sends core-shaped results to the caller", (t) => {
  const root = tempDir(t);
  const directory = join(root, "core-shape");
  writeRun(directory, {
    result: {run_id: "r", case_id: "demo", terminal_reason: "ended", verdict: "refuted"},
  });
  const outcome = auditLegacy(directory);
  assert.deepEqual(outcome, {kind: "core"});

  const partial = join(root, "partial");
  writeRun(partial, {
    result: {run_id: "r", case_id: "demo", verdict: "refuted"},
  });
  assert.equal(reportOf(partial).status, "incomplete");
});

test("legacy input summaries preserve order and changed flag", (t) => {
  const root = tempDir(t);
  const directory = join(root, "inputs");
  writeRun(directory, {
    progress: {objective_completed: true},
    snapshot: {goals: {}},
    extraFiles: {
      "world.events.jsonl": JSON.stringify({id: "w", kind: "note"}) + "\n",
    },
  });
  const report = reportOf(directory);
  assert.deepEqual(Object.keys(report.inputs), [
    "result.json",
    "trace.jsonl",
    "progress.json",
    "world.events.jsonl",
    "world.snapshot.json",
  ]);
  for (const summary of Object.values(report.inputs)) {
    assert.equal(typeof summary["size_bytes"], "number");
    assert.equal(typeof summary["sha256"], "string");
    assert.equal(summary["changed_during_read"], false);
  }
  assert.equal(report.status, "consistent");
});
