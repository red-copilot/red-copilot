import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {test} from "node:test";
import {fileURLToPath} from "node:url";
import * as coreSession from "../../src/harness/benchmark/core_session.mts";
import * as arena from "../../src/harness/benchmark/arena_logic.mts";
import * as tsec from "../../src/harness/benchmark/tsec_logic.mts";
import * as runner from "../../src/harness/benchmark/runner_logic.mts";
import {RpcEngine} from "../../src/harness/benchmark/rpc.mts";
import type {Fields} from "../../src/harness/benchmark/arena_logic.mts";

function temp(t: {after(fn: () => void): void}): string {
  const dir = mkdtempSync(join(tmpdir(), "benchmark-ts-"));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  return dir;
}

test("core_session translates agent events into core effects", () => {
  const call = coreSession.translate({
    type: "tool.call",
    data: {tool: "bash", tool_call_id: "c1"},
    event_id: "e1",
  });
  assert.equal(call?.type, "action.intent");
  assert.equal(call?.event_id, "e1");
  assert.deepEqual(call?.data["requested"], {tool_calls: 1});
  assert.equal(
    (call?.data["payload"] as Fields)["tool"],
    "bash",
  );
  assert.equal(
    coreSession.toolActionId("c1", "bash"),
    staffAction(call),
  );
  assert.match(coreSession.toolActionId("c1", undefined), /^act_[0-9a-f]{20}$/);
  assert.equal(coreSession.toolPayload("c1", "")["tool"], "unknown");

  const result = coreSession.translate({
    type: "tool.result",
    data: {tool: "bash", tool_call_id: "c1"},
  });
  assert.equal(result?.type, "tool.result");
  assert.deepEqual(result?.data["actual"], {tool_calls: 1});
  const timedOut = coreSession.translate({
    type: "tool.result",
    data: {
      tool: "bash",
      tool_call_id: "c1",
      timed_out: true,
      failure_class: "timeout",
      severity: "unsafe",
    },
  });
  assert.equal(timedOut?.data["error"], "timeout");
  assert.equal(timedOut?.data["severity"], "unsafe");
  const unknown = coreSession.translate({
    type: "tool.result",
    data: {tool_call_id: "c1", unknown: true, severity: "other"},
  });
  assert.equal(unknown?.data["error"], "no_result");
  assert.equal(unknown?.data["severity"], undefined);

  const usage = coreSession.translate({
    type: "model.usage",
    data: {total_tokens: 12, cost_usd: 0.5},
  });
  assert.equal(usage?.data["tokens"], 12);
  assert.equal(usage?.data["model_calls"], 1);
  assert.equal(usage?.data["cost_usd"], 0.5);
  const badUsage = coreSession.translate({
    type: "model.usage",
    data: {total_tokens: -1, cost_usd: "bad"},
  });
  assert.equal(badUsage?.data["tokens"], 0);
  assert.equal(badUsage?.data["cost_usd"], 0);

  const refusal = coreSession.translate({
    type: "model.response",
    data: {refusal: true, refusal_reason: "policy"},
  });
  assert.equal(refusal?.type, "provider.refusal");
  assert.equal(refusal?.data["reason"], "policy");
  const notRefusal = coreSession.translate({
    type: "model.response",
    data: {refusal: false},
  });
  assert.equal(notRefusal?.type, "model.response");
  assert.equal(
    coreSession.translate({type: "agent.settled", data: {}})?.type,
    coreSession.TURN_BOUNDARY,
  );
  assert.equal(
    coreSession.translate({type: "pi.agent_settled", data: {}})?.type,
    coreSession.TURN_BOUNDARY,
  );
  assert.equal(coreSession.translate({type: "custom.note", data: {x: 1}})?.type, "custom.note");
  assert.equal(coreSession.translate({type: "", data: {}}), null);
  assert.equal(coreSession.translate({type: "tool.call", data: {}}), null);
  assert.equal(coreSession.translate({type: "tool.result", data: {}}), null);
  assert.equal(coreSession.translate({type: "tool.call", data: null}), null);
  assert.deepEqual(coreSession.coreLimits({max_tokens: 100, max_tool_calls: 3, other: 1}), {
    tokens: 100,
    tool_calls: 3,
  });
  assert.deepEqual(coreSession.coreLimits(null), {});
});

function staffAction(call: ReturnType<typeof coreSession.translate>): string {
  const payload = call?.data["payload"] as Fields;
  const id = String(payload["tool_call_id"]);
  const tool = String(payload["tool"]);
  return coreSession.toolActionId(id, tool);
}

test("arena parsing and helpers cover platform metadata edge cases", (t) => {
  assert.equal(arena.first({a: null, b: 2}, ["a", "b"]), 2);
  assert.equal(arena.first({}, ["a"], "fallback"), "fallback");
  const rows: Array<[Fields, boolean]> = [
    [{is_completed: "true", correct_flag_count: 0, flag_count: 1}, false],
    [{is_completed: "false", correct_flag_count: 1, flag_count: 1}, false],
    [{correct_flag_count: 1}, false],
    [{correct_flag_count: 0, flag_count: -1}, false],
    [{is_completed: false, correct_flag_count: 1, flag_count: 1}, false],
    [{isCompleted: true, correctFlagCount: 0, flagCount: 2}, false],
    [{isCompleted: true}, true],
    [{correctFlagCount: "2", flagCount: "2"}, true],
    [{correctFlagCount: "x", flagCount: "2"}, false],
    [{correctFlagCount: null, flagCount: 2}, false],
    [{totalScore: 1}, false],
  ];
  for (const [row, expected] of rows) {
    assert.equal(arena.completed(row), expected, JSON.stringify(row));
  }
  assert.equal(arena.attemptId({id: "a"}), "a");
  assert.equal(arena.attemptId({attemptId: ""}), null);
  assert.equal(arena.attemptState({status: "RUNNING"}), "running");
  assert.equal(arena.attemptState({}), "");
  assert.equal(arena.isTerminalAttempt({status: "closed"}), true);
  assert.equal(arena.isTerminalAttempt({state: "running"}), false);
  assert.equal(arena.attemptCompetition({competitionId: "c"}), "c");
  assert.equal(arena.attemptCompetition({competition: {id: "nested"}}), "nested");
  assert.equal(arena.attemptCompetition({competitionId: null}), null);
  assert.equal(arena.solverTokenValue("tok"), "tok");
  assert.equal(arena.solverTokenValue({solverToken: "s"}), "s");
  assert.equal(arena.solverTokenValue({token: ""}), null);
  assert.equal(arena.solverTokenValue(3), null);
  assert.equal(arena.statementText("stmt"), "stmt");
  assert.equal(arena.statementText({description: "desc"}), "desc");
  assert.equal(arena.statementText({}), "");
  assert.deepEqual(arena.fileEntries({files: [{path: "a"}, "bad"]}), [{path: "a"}]);
  assert.deepEqual(arena.fileEntries({data: [{path: "b"}]}), [{path: "b"}]);
  assert.deepEqual(arena.fileEntries([{path: "c"}, null]), [{path: "c"}]);
  assert.deepEqual(arena.fileEntries("bad"), []);
  assert.equal(arena.asInt(true, 5), 5);
  assert.equal(arena.asInt(null, 5), 5);
  assert.equal(arena.asInt(2.9), 2);
  assert.equal(arena.asInt("  -3 "), -3);
  assert.equal(arena.asInt("2.0", 7), 7);
  assert.equal(arena.asInt({}, 4), 4);

  const entries = [
    {unique_code: "a", name: "Alpha"},
    {uniqueCode: "b", name: "Beta"},
  ];
  assert.equal(arena.matchEntry(entries, "a")?.["name"], "Alpha");
  assert.equal(arena.matchEntry(entries, "missing", "b")?.["name"], "Beta");
  assert.equal(arena.matchEntry(entries, "missing", undefined, "Beta")?.["name"], "Beta");
  assert.equal(arena.matchEntry([{id: "a"}, {id: "a"}], "a"), null);
  assert.equal(arena.matchEntry([{id: ["a"]}], "a"), null);

  const decoded = arena.decodeDownload({
    encoding: "base64",
    content: Buffer.from("hello\n").toString("base64"),
  });
  assert.equal(decoded.encoding, "base64");
  assert.equal(Buffer.from(decoded.data_base64 ?? "", "base64").toString("utf8"), "hello\n");
  const invalid = arena.decodeDownload({encoding: "base64", content: "not base64"});
  assert.equal(invalid.data_base64, null);
  const utf = arena.decodeDownload({encoding: "utf-8", content: "hé"});
  assert.equal(Buffer.from(utf.data_base64 ?? "", "base64").toString("utf8"), "hé");
  const empty = arena.decodeDownload({});
  assert.equal(empty.data_base64, null);
  assert.equal(arena.decodeDownload({encoding: "base64", content: "aGk="}, 1).data_base64, null);
  assert.equal(arena.decodeDownload({encoding: "base64", content: "aGk="}, 2).data_base64, "aGk=");
  const raw64 = arena.decodeDownload(Buffer.from("raw").toString("base64"));
  assert.equal(raw64.encoding, "base64");
  assert.equal(Buffer.from(raw64.data_base64 ?? "", "base64").toString("utf8"), "raw");
  const rawText = arena.decodeDownload("!!!notb64");
  assert.equal(rawText.encoding, "utf-8");
  assert.equal(Buffer.from(rawText.data_base64 ?? "", "base64").toString("utf8"), "!!!notb64");
  assert.equal(arena.decodeDownload(123).encoding, "unknown");
  assert.equal(arena.bodyText(true), "boolean");

  assert.deepEqual(arena.accessLines({}), []);
  assert.deepEqual(arena.accessLines({wireguard: "wg", vpn: {host: "h", port: 1, bad: {}}, socks: 5, proxy: true}), [
    "- wireguard: wg",
    "- vpn: host=h, port=1",
    "- socks: 5",
    "- proxy: True",
  ]);
  assert.match(arena.accessLines({other: "x"})[0] ?? "", /inspect the attempt environment/);

  const objective = arena.buildObjective({
    competition_name: "Comp",
    case_id: "c1",
    case_domain: "web",
    case_metadata: {name: "Challenge", tags: ["a", "b"]},
    statement: "Find the flag",
    handouts: [{path: "readme.txt", size: 6}],
    access: {wireguard: "wg"},
    solver_base_url: "https://arena.test/openapi/v1",
    attempt_id: "att",
    solver_token: "tok",
  });
  assert.match(objective, /Competition: Comp/);
  assert.match(objective, /Challenge: Challenge \(category web, tags: a, b\)/);
  assert.match(objective, /## Handouts/);
  assert.match(objective, /- readme\.txt \(6 bytes\)/);
  assert.match(objective, /## Network access/);
  assert.match(objective, /<attempt-token>\ntok\n<\/attempt-token>/);
  assert.match(objective, /"challengeId":"c1"/);
  const noHandout = arena.buildObjective({
    competition_name: "Comp",
    case_id: "c1",
    case_domain: "web",
    case_metadata: {},
    statement: "",
    handouts: [],
    access: {},
    solver_base_url: "https://arena.test/openapi/v1",
    attempt_id: null,
    solver_token: null,
  });
  assert.match(noHandout, /tags: none/);
  assert.match(noHandout, /no statement text/);
  assert.match(noHandout, /\(not rendered\)/);

  const targets = arena.buildTargets(
    "c1",
    {targets: [{url: "http://a"}, "b"], addresses: "b"},
    {container_addr: ["10.0.0.1"], containers: [{host: "h"}, "http://a"]},
  );
  assert.deepEqual(targets.map((item) => item.address), ["10.0.0.1", "h", "http://a", "b"]);
  assert.equal(targets[0]?.id, "arena-target-1");

  const discovered = arena.discoverCases({
    competition: {name: "Comp"},
    challenges: [
      {
        id: "c1",
        category: "web",
        tags: ["Offline", 1],
        difficulty: {level: 3},
        name: "Challenge",
        flagCount: 2,
        dataPlane: false,
      },
      {challengeId: "c2", tags: "bad"},
      {name: "missing"},
    ],
    competition_id: "comp",
    competition_name: "Fallback",
  });
  assert.equal(discovered.competition_name, "Comp");
  assert.equal(discovered.cases.length, 2);
  assert.equal((discovered.cases[0]?.["metadata"] as Fields)["offline"], true);
  assert.equal(discovered.cases[0]?.["difficulty"], "3");
  assert.equal(discovered.cases[1]?.["difficulty"], null);

  const submission = arena.parseSubmissionResult({
    correct: "1",
    awarded: 1000,
    correct_flag_count: "1",
    total_flag_count: "1",
    cumulative_score: 1000,
    platform_cumulative_score: 1000,
  });
  assert.equal(submission["accepted"], true);
  assert.equal(submission["completed"], true);
  assert.equal((submission["metadata"] as Fields)["correct"], true);
  assert.equal(arena.parseSubmissionResult({correct: "false"})["completed"], false);

  const evaluation = arena.parseEvaluationResult(
    {correct_flag_count: 2, flag_count: 2, is_completed: "true", points: 100},
    "a",
    "c",
  );
  assert.equal(evaluation["success"], true);
  assert.equal(evaluation["score"], 100);
  assert.equal((evaluation["metadata"] as Fields)["is_completed"], true);
  assert.equal(arena.parseEvaluationResult({is_completed: true}, "a", "c")["success"], true);
  assert.equal(arena.parseEvaluationResult({}, "a", "c")["success"], false);

  const stdout = [
    JSON.stringify({
      message: {role: "assistant", content: "HARNESS_FLAG=flag{real} HARNESS_FLAG=flag{x}..."},
    }),
    JSON.stringify({
      message: {role: "user", content: [{text: "HARNESS_FLAG=flag{prompt}"}]},
    }),
    JSON.stringify({
      message: {role: "tool", content: [{text: "HARNESS_FLAG=flag{real} HARNESS_FLAG=aid"}]},
    }),
    "not json",
    JSON.stringify({message: null}),
    JSON.stringify({message: {role: "assistant", content: 1}}),
  ].join("\n");
  assert.deepEqual(arena.extractFlagValues(stdout), ["flag{real}"]);

  assert.equal(arena.modelProviderGuard("openai", null).ok, false);
  assert.equal(arena.modelProviderGuard("anthropic", null).ok, false);
  assert.equal(arena.modelProviderGuard("deepseek", null).ok, true);
  assert.equal(arena.modelProviderGuard(null, null).detail, "provider unset passes the forbidden-name check");
  assert.equal(arena.modelProviderGuard("openai", "https://api.deepseek.com/v1").ok, true);
  assert.equal(arena.modelProviderGuard("openai", "https://api.openai.com/v1").ok, false);
  assert.equal(arena.modelProviderGuard("openai", "https://gateway.anthropic.com/v1").ok, false);
  assert.equal(arena.modelProviderGuard("openai", "http://openai.com/v1").ok, false);
  assert.equal(arena.modelProviderGuard("openai", "https://api.openai.com:443/v1").ok, false);
  assert.equal(arena.modelProviderGuard("openai", "https://user:pass@openai.com/v1").ok, false);
  assert.equal(arena.modelProviderGuard("openai", "https://api.openai.com./v1").ok, false);
  assert.equal(arena.modelProviderGuard("openai", "https://").ok, false);

  const competitions = [
    {id: "c1", name: "RWCTF Test", status: "running"},
    {id: "c2", name: "RWCTF Final", status: "scheduled"},
    {id: "c3", name: "Cyber", status: "running"},
  ];
  assert.equal(arena.resolveCompetitionSelection(competitions, "c1").competition?.["id"], "c1");
  assert.equal(arena.resolveCompetitionSelection(competitions, "rwctf").competition?.["id"], "c1");
  assert.equal(
    arena.resolveCompetitionSelection(competitions, "cyber").competition?.["id"],
    "c3",
  );
  assert.match(
    arena.resolveCompetitionSelection(competitions, "nope").error ?? "",
    /no competition matches/,
  );
  assert.match(
    arena.resolveCompetitionSelection([
      {id: "a", name: "RWCTF A", status: "running"},
      {id: "b", name: "RWCTF B", status: "running"},
    ], "rwctf").error ?? "",
    /ambiguous/,
  );

  assert.equal(arena.bodyText({detail: "detail"}), "detail");
  assert.equal(arena.bodyText({detail: {x: 1}}), '{"x":1}');
  assert.equal(arena.bodyText({}), "{}");
  assert.equal(arena.bodyText("x".repeat(400)).length, 300);
  assert.equal(arena.bodyText(null), "NoneType");
  assert.equal(arena.bodyText([]), "list");
  assert.equal(arena.bodyText(1), "int");
  assert.equal(arena.bodyText(1.5), "float");
  assert.equal(arena.errorKind(403, {detail: "statement_hidden"}), arena.FAILURE_STATEMENT_HIDDEN);
  assert.equal(arena.errorKind(409, {detail: "environment limit"}), arena.FAILURE_ENVIRONMENT_LIMIT);
  assert.equal(arena.errorKind(409, {detail: "duplicate"}), arena.FAILURE_DUPLICATE);
  assert.equal(arena.errorKind(410, {detail: "closed"}), arena.FAILURE_ATTEMPT_CLOSED);
  assert.equal(arena.errorKind(401, {}), arena.PLATFORM_FAILURE_AUTH);
  assert.equal(arena.errorKind(403, {}), arena.PLATFORM_FAILURE_FORBIDDEN);
  assert.equal(arena.errorKind(429, {}), arena.FAILURE_RATE_LIMITED);
  assert.equal(arena.errorKind(409, {}), "conflict");
  assert.equal(arena.errorKind(500, {}), arena.PLATFORM_FAILURE_UNREACHABLE);
  assert.equal(arena.errorKind(400, {}), "request_failed");
  assert.equal(
    arena.classifyPlatformFailure({
      platform_kind: "auth_failed",
      error_name: "X",
      timeout_or_connection: false,
    }),
    "auth_failed",
  );
  assert.equal(
    arena.classifyPlatformFailure({
      platform_kind: null,
      error_name: "ConnectError",
      timeout_or_connection: false,
    }),
    arena.PLATFORM_FAILURE_UNREACHABLE,
  );
  assert.equal(
    arena.classifyPlatformFailure({
      platform_kind: null,
      error_name: "X",
      timeout_or_connection: true,
    }),
    arena.PLATFORM_FAILURE_UNREACHABLE,
  );
  assert.equal(
    arena.classifyPlatformFailure({platform_kind: null, error_name: "X", timeout_or_connection: false}),
    null,
  );
  assert.equal(arena.forbiddenStatus(401, "x"), true);
  assert.equal(arena.forbiddenStatus(403, "x"), true);
  assert.equal(arena.forbiddenStatus(400, arena.PLATFORM_FAILURE_AUTH), true);
  assert.equal(arena.forbiddenStatus(400, "x"), false);
  assert.equal(arena.validateArenaBaseUrl(""), null);
  assert.equal(arena.validateArenaBaseUrl(" https://x.test/// "), "https://x.test");
  assert.equal(arena.validateArenaBaseUrl("ftp://x"), "arena base URL must be an http(s) URL");
  void t;
});

test("tsec logic covers flags, budgets, scans and sweep summaries", (t) => {
  assert.equal(tsec.caseFromRunId("tsec_WEB-001_deadbeef"), "WEB-001");
  assert.equal(tsec.caseFromRunId("bad"), null);
  assert.equal(
    tsec.classifyPlatformFailure({error_name: "VpnCheckError", message: "x"}),
    tsec.PLATFORM_FAILURE_VPN,
  );
  assert.equal(
    tsec.classifyPlatformFailure({error_name: "RuntimeError", message: "VPN down"}),
    tsec.PLATFORM_FAILURE_VPN,
  );
  assert.equal(
    tsec.classifyPlatformFailure({
      error_name: "InvalidState",
      message: "max active challenge instances reached (3)",
    }),
    tsec.PLATFORM_FAILURE_INSTANCES,
  );
  assert.equal(
    tsec.classifyPlatformFailure({error_name: "TSecConnectionError", message: "x"}),
    tsec.PLATFORM_FAILURE_UNREACHABLE,
  );
  assert.equal(
    tsec.classifyPlatformFailure({error_name: "ConnectError", message: "x"}),
    tsec.PLATFORM_FAILURE_UNREACHABLE,
  );
  assert.equal(
    tsec.classifyPlatformFailure({error_name: "RuntimeError", message: "name resolution"}),
    tsec.PLATFORM_FAILURE_UNREACHABLE,
  );
  assert.equal(
    tsec.classifyPlatformFailure({error_name: "RuntimeError", message: "other"}),
    null,
  );
  assert.equal(tsec.isInstanceConflict("InvalidState", "max active"), true);
  assert.equal(tsec.isInstanceConflict("Other", "max active"), false);
  assert.equal(tsec.platformErrorDetail("line1\nline2", "Err"), "line1");
  assert.equal(tsec.platformErrorDetail("", "Err"), "Err");
  assert.equal(tsec.platformErrorDetail("x".repeat(300), "Err").length, 200);
  assert.equal(
    tsec.isRateLimited({status_code: 429, error_name: "X", message: ""}),
    true,
  );
  assert.equal(
    tsec.isRateLimited({status_code: null, error_name: "RateLimitError", message: ""}),
    true,
  );
  assert.equal(
    tsec.isRateLimited({status_code: null, error_name: "X", message: "HTTP 429"}),
    true,
  );
  assert.equal(
    tsec.isRateLimited({status_code: null, error_name: "X", message: "other"}),
    false,
  );
  assert.equal(tsec.candidateFlag("flag{ok}"), true);
  assert.equal(tsec.candidateFlag("short"), false);
  assert.equal(tsec.candidateFlag("flag{...}"), false);
  assert.equal(tsec.candidateFlag("flag with space"), false);

  const flagsJsonl = [
    JSON.stringify({message: {role: "assistant", content: "HARNESS_FLAG=flag{one}"}}),
    JSON.stringify({
      message: {role: "tool", content: [{text: "x HARNESS_FLAG=flag{two} HARNESS_FLAG=flag{one}"}]},
    }),
    JSON.stringify({message: {role: "user", content: "HARNESS_FLAG=flag{prompt}"}}),
    JSON.stringify({message: {role: "assistant", content: [{text: "HARNESS_FLAG=flag{<x>}"}]}}),
    "not-json",
    JSON.stringify({message: null}),
  ].join("\n");
  assert.deepEqual(tsec.extractFlags(flagsJsonl), ["flag{one}", "flag{two}"]);

  const root = temp(t);
  assert.deepEqual(tsec.attemptCounts(join(root, "missing")), {});
  assert.deepEqual(tsec.locallySolvedCases(join(root, "missing")), {});
  assert.equal(tsec.latestAttemptSummary(join(root, "missing"), "WEB-001"), null);
  for (const name of [".hidden", "plain", "tsec_WEB-001_deadbeef", "tsec_WEB-002_cafebabe"]) {
    mkdirSync(join(root, name), {recursive: true});
  }
  writeFileSync(join(root, "tsec_WEB-001_deadbeef", "result.json"), '{"success":true}');
  writeFileSync(
    join(root, "tsec_WEB-002_cafebabe", "result.json"),
    '{"status":"objective_completed"}',
  );
  writeFileSync(join(root, "tsec_BAD_result.json"), "{}");
  writeFileSync(join(root, "tsec_WEB-009_11111111"), "not-dir");
  assert.deepEqual(tsec.attemptCounts(root), {"WEB-001": 1, "WEB-002": 1});
  assert.deepEqual(tsec.locallySolvedCases(root), {
    "WEB-001": "tsec_WEB-001_deadbeef",
    "WEB-002": "tsec_WEB-002_cafebabe",
  });
  // Malformed and oversized result summaries are ignored.
  mkdirSync(join(root, "tsec_WEB-003_22222222"));
  writeFileSync(join(root, "tsec_WEB-003_22222222", "result.json"), "not json");
  mkdirSync(join(root, "tsec_WEB-004_33333333"));
  writeFileSync(join(root, "tsec_WEB-004_33333333", "result.json"), "x".repeat(4 * 1024 * 1024 + 1));
  mkdirSync(join(root, "tsec_WEB-005_44444444"));
  writeFileSync(join(root, "tsec_WEB-005_44444444", "result.json"), "[]");
  assert.deepEqual(tsec.locallySolvedCases(root), {
    "WEB-001": "tsec_WEB-001_deadbeef",
    "WEB-002": "tsec_WEB-002_cafebabe",
  });

  const workspace = join(root, "tsec_WEB-010_aaaaaaaa", "agent-workspace");
  mkdirSync(join(workspace, "notes"), {recursive: true});
  writeFileSync(join(workspace, "agent.summary.md"), "summary");
  writeFileSync(join(workspace, "notes", "a.md"), "note");
  assert.equal(
    tsec.latestAttemptSummary(root, "WEB-010"),
    join(root, "tsec_WEB-010_aaaaaaaa"),
  );
  // Notes-only attempt is still a continuation point.
  const notesOnly = join(root, "tsec_WEB-011_bbbbbbbb", "agent-workspace", "notes");
  mkdirSync(notesOnly, {recursive: true});
  writeFileSync(join(notesOnly, "n.md"), "x");
  assert.equal(
    tsec.latestAttemptSummary(root, "WEB-011"),
    join(root, "tsec_WEB-011_bbbbbbbb"),
  );
  // Symlinked marker is not a regular file.
  const symlinkWs = join(root, "tsec_WEB-012_cccccccc", "agent-workspace");
  mkdirSync(symlinkWs, {recursive: true});
  symlinkSync(join(root, "missing"), join(symlinkWs, "agent.summary.md"));
  assert.equal(tsec.latestAttemptSummary(root, "WEB-012"), null);

  assert.equal(tsec.caseBudget("hard", 1800, null), 3600);
  assert.equal(tsec.caseBudget("hard", 4000, null), null);
  assert.equal(tsec.caseBudget("hard", 1800, 1800), null);
  assert.equal(tsec.caseBudget("medium", 1800, null), null);
  assert.equal(tsec.caseBudget(null, 100, null), null);

  const discovered: Fields[] = [
    {id: "WEB-001", metadata: {is_completed: false}},
    {id: "WEB-002", metadata: {is_completed: true}},
    {id: "WEB-003", metadata: {is_completed: false}},
  ];
  const all = tsec.selectDiscoveredCases(discovered, null, true, {}, false);
  assert.deepEqual(all.selected.map((item) => item["id"]), ["WEB-001", "WEB-003"]);
  assert.equal(tsec.selectDiscoveredCases(discovered, "missing", true, {}, false).missingChallenge, true);
  const firstOnly = tsec.selectDiscoveredCases(discovered, null, false, {}, false);
  assert.deepEqual(firstOnly.selected.map((item) => item["id"]), ["WEB-001"]);
  const resumed = tsec.selectDiscoveredCases(
    discovered,
    null,
    true,
    {"WEB-001": "tsec_WEB-001_deadbeef"},
    true,
  );
  assert.deepEqual(resumed.selected.map((item) => item["id"]), ["WEB-003"]);
  assert.deepEqual(resumed.skipped[0], {
    case_id: "WEB-001",
    run_id: "tsec_WEB-001_deadbeef",
    reason: "local-success",
  });
  const named = tsec.selectDiscoveredCases(discovered, "WEB-001", false, {}, true);
  assert.deepEqual(named.selected.map((item) => item["id"]), ["WEB-001"]);
  assert.match(
    tsec.classifyPlatformFailure({error_name: "X", message: "temporary failure in name resolution"}) ??
      "",
    /platform_unreachable/,
  );

  const ordered = tsec.orderPassCases(
    discovered.filter((item) => item["id"] !== "WEB-002"),
    1,
    {"WEB-001": 2},
  );
  assert.deepEqual(ordered.map((item) => item["id"]), ["WEB-001", "WEB-003"]);
  assert.deepEqual(tsec.orderPassCases([], 0, {}), []);

  const objective = tsec.buildTsecObjective({
    description: null,
    initial_correct: 0,
    total: 2,
    hint: "try harder",
  });
  assert.match(objective, /provided no description/);
  assert.match(objective, /Find 2 remaining/);
  assert.match(objective, /does NOT finish/);
  assert.match(objective, /Platform hint/);
  const oneFlag = tsec.buildTsecObjective({
    description: "desc",
    initial_correct: 1,
    total: 2,
    hint: null,
  });
  assert.doesNotMatch(oneFlag, /does NOT finish/);
  assert.doesNotMatch(oneFlag, /Platform hint/);

  const submission = tsec.buildTsecSubmissionResult({
    correct: true,
    awarded: 100,
    cumulative_score: 200,
    correct_flag_count: 2,
    total_flag_count: 2,
    matched_flag_index: 1,
  });
  assert.equal(submission["accepted"], true);
  assert.equal(submission["completed"], true);
  assert.equal((submission["metadata"] as Fields)["matched_flag_index"], 1);
  assert.equal(tsec.buildTsecSubmissionResult({correct: false})["completed"], false);
  assert.equal(
    tsec.buildTsecSubmissionResult({
      correct: false,
      correct_flag_count: 2,
      total_flag_count: 2,
    })["completed"],
    false,
  );
  assert.equal(
    tsec.buildTsecSubmissionResult({correct: true, correct_flag_count: 0, total_flag_count: 0})[
      "completed"
    ],
    false,
  );
  const evaluation = tsec.buildTsecEvaluationResult({
    initial_correct: 0,
    total_flags: 2,
    remaining_at_start: 2,
    submissions: [
      {score_delta: 50, metadata: {correct_flag_count: 1, platform_cumulative_score: 50}},
      {score_delta: 50, metadata: {correct_flag_count: 2, platform_cumulative_score: 100}},
    ],
  });
  assert.equal(evaluation["success"], true);
  assert.equal(evaluation["score"], 100);
  assert.equal((evaluation["metadata"] as Fields)["platform_cumulative_score"], 100);
  const failedEvaluation = tsec.buildTsecEvaluationResult({
    initial_correct: 1,
    total_flags: 2,
    remaining_at_start: 1,
    submissions: [],
  });
  assert.equal(failedEvaluation["success"], false);
  assert.equal((failedEvaluation["metadata"] as Fields)["platform_cumulative_score"], null);

  assert.equal(
    tsec.writeSweepSummary({
      path: null,
      runs_root: root,
      selected: [],
      skipped: [],
      failures: [],
      results: {},
      parallel: 1,
      started_at: "t",
      platform_error: null,
      finished_at: "f",
    }),
    false,
  );
  const summaryPath = join(root, "out", "sweep.json");
  assert.equal(
    tsec.writeSweepSummary({
      path: summaryPath,
      runs_root: root,
      selected: [{id: "WEB-001"}],
      skipped: [{case_id: "X", reason: "local-success"}],
      failures: [{case_id: "WEB-002", failure_kind: "case_error"}],
      results: {
        "WEB-001": {
          run_id: "run-1",
          status: "finished",
          success: true,
          score: 100,
          metrics: {
            submissions_attempted: 2,
            first_submission_ms: 1000,
            submitted_at_fraction: 0.5,
            steer_counts: {hint: 1},
            tool_time_ms: 250,
            context_tokens_final: 100,
            duration_ms: 12345,
            model_calls: 3,
            tool_calls: 4,
          },
        },
      },
      parallel: 2,
      started_at: "2026-01-01T00:00:00+00:00",
      platform_error: {kind: "vpn_unreachable", detail: "down"},
      finished_at: "2026-01-01T00:01:00+00:00",
    }),
    true,
  );
  const payload = JSON.parse(readFileSync(summaryPath, "utf8")) as Fields;
  assert.equal(payload["schema_version"], tsec.SWEEP_SUMMARY_SCHEMA);
  const caseEntry = (payload["cases"] as Fields[])[0];
  assert.equal(caseEntry?.["duration_s"], 12.3);
  assert.deepEqual(payload["tallies"], {selected: 1, completed: 1, skipped: 1, failed: 1});
  assert.equal((payload["platform_error"] as Fields)["kind"], "vpn_unreachable");
  const zeroPath = join(root, "sweep0.json");
  tsec.writeSweepSummary({
    path: zeroPath,
    runs_root: root,
    selected: [{id: "WEB-001"}],
    skipped: [],
    failures: [],
    results: {"WEB-001": {success: false, metrics: null}},
    parallel: 1,
    started_at: "t",
    platform_error: null,
    finished_at: "f",
  });
  const zeroCase = (JSON.parse(readFileSync(zeroPath, "utf8")) as Fields)["cases"] as Fields[];
  assert.equal(zeroCase[0]?.["first_submission_ms"], null);
  assert.deepEqual(zeroCase[0]?.["steer_counts"], {});
  assert.deepEqual((JSON.parse(readFileSync(zeroPath, "utf8")) as Fields)["tallies"], {
    selected: 1,
    completed: 0,
    skipped: 0,
    failed: 0,
  });
});

test("runner logic folds metrics, executor groups and brief sections", () => {
  assert.equal(runner.submissionHash("x"), runner.submissionHash("x"));
  assert.equal(runner.submissionHash("x").length, 64);
  assert.deepEqual(runner.summaryKey([null, "p", null]), ["", "p", ""]);
  assert.equal(runner.firstSubmissionMs([], 10), null);
  assert.equal(runner.firstSubmissionMs([null, 12.5, 11], 10), 1000);
  assert.equal(runner.firstSubmissionMs([9], 10), 0);
  const metrics = runner.mergedLoopMetrics([
    {
      steer_counts: {hint: 1, unknown: 9},
      tool_calls: 2,
      tool_failures: 1,
      tool_time_ms: 100,
      context_tokens_final: 50,
      refusal_count: 1,
      consecutive_refusals: 2,
      last_refusal_reason: "policy",
      slow_tool_calls: [
        {tool: "a", duration_ms: 10},
        {tool: "b", duration_ms: 30},
      ],
    },
    {
      steer_counts: {verification: 2},
      tool_calls: 3,
      tool_failures: 0,
      tool_time_ms: 50,
      context_tokens_final: 80,
      consecutive_refusals: 1,
      slow_tool_calls: [{tool: "c", duration_ms: 20}, {tool: "d", duration_ms: 40}, "bad"],
    },
    {},
  ]);
  assert.deepEqual(metrics["steer_counts"], {hint: 1, finalize: 0, submission: 0, verification: 2});
  assert.equal(metrics["tool_calls"], 5);
  assert.equal(metrics["tool_failures"], 1);
  assert.equal(metrics["tool_time_ms"], 150);
  assert.equal(metrics["context_tokens_final"], 80);
  assert.equal(metrics["refusal_count"], 1);
  assert.equal(metrics["consecutive_refusals"], 2);
  assert.equal(metrics["last_refusal_reason"], "policy");
  assert.deepEqual((metrics["slow_tool_calls"] as Fields[]).map((item) => item["tool"]), [
    "d",
    "b",
    "c",
    "a",
  ]);
  const groups = runner.executorSummary([
    {
      prompt: "p",
      provider: "a",
      model: "m",
      submissions: 1,
      completed: true,
      budget_used: {tokens: 10, bad: true},
      result_metrics: {total_tokens: 100},
    },
    {
      prompt: "p",
      provider: "a",
      model: "m",
      submissions: 2,
      completed: false,
      budget_used: {tokens: 5},
      result_metrics: {total_tokens: 20.5},
    },
    {
      prompt: null,
      provider: null,
      model: null,
      submissions: 0,
      completed: false,
      budget_used: {},
      result_metrics: null,
    },
  ]);
  assert.equal(groups.length, 2);
  assert.equal(groups[0]?.["prompt"], null);
  const grouped = groups.find((item) => item["prompt"] === "p");
  assert.equal(grouped?.["sessions"], 2);
  assert.equal(grouped?.["submissions"], 3);
  assert.equal(grouped?.["completed_sessions"], 1);
  assert.deepEqual(grouped?.["budget_used"], {tokens: 15});
  assert.equal(grouped?.["total_tokens"], 100);
  const merged = runner.mergeResults([
    {
      returncode: 0,
      timed_out: false,
      budget_exceeded: null,
      metrics: {total_tokens: 10, cost_usd: 0.1},
    },
    {
      returncode: 1,
      timed_out: true,
      budget_exceeded: "wall_time",
      metrics: {total_tokens: 5, new_metric: 2},
    },
  ]);
  assert.equal(merged["returncode"], 1);
  assert.equal(merged["timed_out"], true);
  assert.equal(merged["budget_exceeded"], "wall_time");
  assert.equal((merged["metrics"] as Fields)["total_tokens"], 15);
  assert.equal((merged["metrics"] as Fields)["new_metric"], 2);
  const emptyMerge = runner.mergeResults([]);
  assert.equal(emptyMerge["returncode"], 0);
  assert.equal(emptyMerge["budget_exceeded"], null);
  assert.deepEqual(
    runner.emptyBriefSections(
      "## Established facts\n- none recorded\n## Ruled out\n- item\n## Open intents\n- none recorded",
    ),
    ["Established facts", "Open intents"],
  );
  assert.deepEqual(runner.emptyBriefSections("## Other\n- none recorded"), []);
  assert.equal(runner.validRawEvaluation({success: true}), true);
  assert.equal(runner.validRawEvaluation({success: true, score: "1"}), false);
  assert.equal(runner.validRawEvaluation({success: true, score: true}), false);
  assert.equal(runner.validRawEvaluation({success: "yes"}), false);
  assert.equal(runner.validRawEvaluation(null), false);
});

test("RPC engine dispatches every Benchmark operation", (t) => {
  const engine = new RpcEngine();
  const dir = temp(t);
  const handle = (op: string, args?: unknown): unknown => engine.handle(op, args);
  assert.deepEqual(handle("ping", null), {ok: true});
  assert.equal(
    (handle("core_session.translate", {
      type: "tool.call",
      data: {tool: "bash", tool_call_id: "c1"},
      event_id: "e1",
    }) as Fields)["type"],
    "action.intent",
  );
  assert.equal(
    (handle("core_session.core_limits", {budgets: {max_tokens: 5}}) as Fields)["tokens"],
    5,
  );
  assert.deepEqual(handle("core_session.tool_payload", {tool_call_id: "c1", tool: "t"}), {
    tool: "t",
    tool_call_id: "c1",
  });
  assert.match(
    handle("core_session.tool_action_id", {tool_call_id: "c1", tool: "t"}) as string,
    /^act_/,
  );
  assert.equal(handle("arena.first", {mapping: {a: 1}, keys: ["a"]}), 1);
  assert.equal(handle("arena.completed", {entry: {isCompleted: true}}), true);
  assert.equal(handle("arena.attempt_id", {attempt: {id: "a"}}), "a");
  assert.equal(handle("arena.attempt_state", {attempt: {status: "running"}}), "running");
  assert.equal(handle("arena.is_terminal_attempt", {attempt: {status: "closed"}}), true);
  assert.equal(handle("arena.attempt_competition", {attempt: {competitionId: "c"}}), "c");
  assert.equal(handle("arena.solver_token", {body: {token: "t"}}), "t");
  assert.equal(handle("arena.statement_text", {body: {statement: "s"}}), "s");
  assert.deepEqual(handle("arena.file_entries", {body: [{path: "a"}]}), [{path: "a"}]);
  assert.equal(handle("arena.as_int", {value: "2"}), 2);
  assert.equal(
    (handle("arena.match_entry", {entries: [{id: "a"}], challenge_id: "a"}) as Fields)["id"],
    "a",
  );
  assert.equal(
    (handle("arena.decode_download", {payload: "aGk="}) as Fields)["encoding"],
    "base64",
  );
  assert.match((handle("arena.access_lines", {access: {other: "x"}}) as string[])[0] ?? "", /platform/);
  assert.match(
    handle("arena.build_objective", {
      competition_name: "C",
      case_id: "c",
      case_domain: "web",
      case_metadata: {},
      statement: "s",
      handouts: [],
      access: {},
      solver_base_url: "https://a/openapi/v1",
      attempt_id: "a",
      solver_token: "t",
    }) as string,
    /Cyber Arena/,
  );
  assert.deepEqual(
    handle("arena.build_targets", {case_id: "c", access: {}, start: {container_addr: ["a"]}}),
    [{id: "arena-target-1", address: "a", metadata: {source: "cyber-arena.access", challenge_id: "c"}}],
  );
  assert.equal(
    ((handle("arena.discover", {
      competition: {name: "C"},
      challenges: [{id: "c"}],
      competition_id: "comp",
      competition_name: "C",
    }) as Fields)["cases"] as Fields[])[0]?.["id"],
    "c",
  );
  assert.equal(
    (handle("arena.parse_submission", {body: {correct: true}}) as Fields)["accepted"],
    true,
  );
  assert.equal(
    (handle("arena.parse_evaluation", {entry: {is_completed: true}, attempt_id: "a", challenge_id: "c"}) as Fields)[
      "success"
    ],
    true,
  );
  assert.deepEqual(handle("arena.extract_flags", {stdout: ""}), []);
  assert.equal(
    (handle("arena.model_guard", {provider: "deepseek", model_upstream: null}) as Fields)["ok"],
    true,
  );
  assert.equal(
    (handle("arena.resolve_competition", {
      competitions: [{id: "c", name: "C", status: "running"}],
      selector: "c",
    }) as Fields)["error"],
    null,
  );
  assert.equal(handle("arena.body_text", {body: "x"}), "x");
  assert.equal(handle("arena.error_kind", {status: 401, body: {}}), "auth_failed");
  assert.equal(
    handle("arena.classify_failure", {platform_kind: null, error_name: "X", timeout_or_connection: false}),
    null,
  );
  assert.equal(handle("arena.forbidden_status", {status: 401, kind: "x"}), true);
  assert.equal(handle("arena.validate_base_url", {base_url: "https://x"}), "https://x");
  assert.equal(
    handle("tsec.classify_failure", {error_name: "X", message: "VPN"}),
    "vpn_unreachable",
  );
  assert.equal(handle("tsec.is_instance_conflict", {error_name: "InvalidState", message: "max active"}), true);
  assert.equal(handle("tsec.platform_error_detail", {message: "a\nb", error_name: "E"}), "a");
  assert.equal(handle("tsec.is_rate_limited", {status_code: 429, error_name: "X", message: ""}), true);
  assert.equal(handle("tsec.case_from_run_id", {name: "tsec_C_deadbeef"}), "C");
  assert.deepEqual(handle("tsec.attempt_counts", {runs_root: dir, benchmark: "tsec"}), {});
  assert.equal(
    handle("tsec.case_budget", {difficulty: "hard", effective_wall_time: 100, ceiling: null}),
    3600,
  );
  assert.deepEqual(handle("tsec.locally_solved", {runs_root: dir, benchmark: "tsec"}), {});
  assert.equal(handle("tsec.latest_attempt", {runs_root: dir, case_id: "C", benchmark: "tsec"}), null);
  assert.deepEqual(
    handle("tsec.select_discovered", {
      discovered: [],
      challenge_code: null,
      run_all: false,
      solved_cases: {},
      resume: false,
    }),
    {selected: [], skipped: [], missingChallenge: false},
  );
  assert.deepEqual(handle("tsec.order_pass", {cases: [], pass_index: 0, attempts: {}}), []);
  assert.deepEqual(handle("tsec.extract_flags", {raw_jsonl: ""}), []);
  assert.match(
    handle("tsec.build_objective", {
      description: "d",
      initial_correct: 0,
      total: 1,
      hint: null,
    }) as string,
    /authorized security benchmark/,
  );
  assert.equal(
    (handle("tsec.build_submission", {
      submitted: {correct: true, awarded: 1, cumulative_score: 1, correct_flag_count: 1, total_flag_count: 1},
    }) as Fields)["completed"],
    true,
  );
  assert.equal(
    (handle("tsec.build_evaluation", {
      initial_correct: 0,
      total_flags: 1,
      remaining_at_start: 1,
      submissions: [],
    }) as Fields)["success"],
    false,
  );
  assert.equal(
    handle("tsec.write_sweep_summary", {
      path: join(dir, "sweep.json"),
      runs_root: dir,
      selected: [],
      skipped: [],
      failures: [],
      results: {},
      parallel: 1,
      started_at: "t",
      platform_error: null,
      finished_at: "f",
    }),
    true,
  );
  assert.equal(handle("tsec.candidate_flag", {value: "flag{ok}"}), true);
  assert.equal((handle("runner.submission_hash", {value: "v"}) as string).length, 64);
  assert.deepEqual(handle("runner.summary_key", {key: [null, "a", null]}), ["", "a", ""]);
  assert.equal(handle("runner.first_submission_ms", {stamps: [], started: 0}), null);
  assert.equal(
    (handle("runner.merged_loop_metrics", {snapshots: []}) as Fields)["tool_calls"],
    0,
  );
  assert.deepEqual(handle("runner.executor_summary", {entries: []}), []);
  assert.equal(
    (handle("runner.merge_results", {results: []}) as Fields)["returncode"],
    0,
  );
  assert.deepEqual(handle("runner.empty_brief_sections", {brief: ""}), []);
  assert.equal(handle("runner.valid_raw_evaluation", {raw: {success: true}}), true);
  assert.throws(() => handle("bogus", {}));
  // Null/malformed payloads exercise default branches in the dispatcher.
  assert.equal(handle("core_session.translate", null), null);
  assert.equal(handle("arena.as_int", null), 0);
  assert.equal(handle("tsec.case_budget", null), null);
  assert.equal(handle("tsec.write_sweep_summary", {path: null}), false);
  assert.equal(handle("runner.valid_raw_evaluation", null), false);
  assert.equal(handle("arena.match_entry", {entries: [], challenge_id: "a"}), null);
});

test("RPC server child process handles a JSONL request", () => {
  const cli = fileURLToPath(new URL("../../src/harness/benchmark/cli.mjs", import.meta.url));
  const result = spawnSync(
    process.execPath,
    ["--disable-warning=ExperimentalWarning", cli],
    {input: JSON.stringify({id: 1, op: "ping", args: {}}) + "\n", encoding: "utf8"},
  );
  assert.equal(result.status, 0);
  assert.deepEqual(JSON.parse(result.stdout.trim()), {id: 1, ok: true, result: {ok: true}});
});
