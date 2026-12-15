import assert from "node:assert/strict";
import {test} from "node:test";
import * as cli from "../../src/harness/cli/logic.mts";

test("subagent, hint and audit decisions match the Python shell", () => {
  assert.equal(cli.subagentAgentPath({explicit: "/agent.yaml", environment: "/env.yaml"}), "/agent.yaml");
  assert.equal(cli.subagentAgentPath({explicit: null, environment: "/env.yaml"}), "/env.yaml");
  assert.equal(cli.subagentAgentPath({explicit: null, environment: ""}), "");
  assert.equal(cli.subagentAgentPath({explicit: null, environment: null}), "agents/examples/pi.yaml");

  assert.equal(cli.subagentExitCode(0, false), 0);
  assert.equal(cli.subagentExitCode(0, true), 1);
  assert.equal(cli.subagentExitCode(2, false), 1);

  assert.equal(
    cli.hintDirectoryError({run_dir: "/run", is_symlink: true, is_dir: true}),
    "not a run directory: /run",
  );
  assert.equal(
    cli.hintDirectoryError({run_dir: "/run", is_symlink: false, is_dir: false}),
    "not a run directory: /run",
  );
  assert.equal(
    cli.hintDirectoryError({run_dir: "/run", is_symlink: false, is_dir: true}),
    null,
  );

  assert.equal(cli.hintTextError(" \t\n\u00a0"), "hint text is empty");
  assert.equal(cli.hintTextError("find the flag"), null);
  assert.equal(cli.hintWriteError("permission denied"), "cannot write hint inbox: permission denied");
  assert.deepEqual(cli.hintOutput({id: "hint_0001", created_at: "2026-01-01T00:00:00Z"}), {
    id: "hint_0001",
    created_at: "2026-01-01T00:00:00Z",
    file: "hints.jsonl",
  });

  assert.equal(cli.auditExitCode("consistent"), 0);
  assert.equal(cli.auditExitCode("contradictory"), 1);
  assert.equal(cli.auditExitCode("incomplete"), 2);
  assert.throws(
    () => cli.auditExitCode("bogus"),
    (error: unknown) => error instanceof Error && error.name === "KeyError" &&
      error.message === "'bogus'",
  );
});

test("gateway configuration, token and validation plans", () => {
  assert.equal(
    cli.gatewayConfigPlan({
      enabled: false,
      policy: "/policy.yaml",
      model_upstream: "http://upstream",
      model_api_key: "secret",
      input_price: 1.5,
      output_price: 2.5,
    }),
    null,
  );
  assert.deepEqual(
    cli.gatewayConfigPlan({
      enabled: true,
      policy: "/policy.yaml",
      model_upstream: "http://upstream",
      model_api_key: null,
      input_price: 1.5,
      output_price: 2.5,
    }),
    {
      policy_path: "/policy.yaml",
      model_upstream: "http://upstream",
      model_api_key: null,
      input_price_per_million_usd: 1.5,
      output_price_per_million_usd: 2.5,
    },
  );
  assert.equal(cli.gatewayTokenCheck({env_var: "HARNESS_GATEWAY_TOKEN", token: null}).code, 2);
  assert.deepEqual(
    cli.gatewayTokenCheck({env_var: "HARNESS_GATEWAY_TOKEN", token: null}),
    {
      code: 2,
      message: "missing gateway token in environment variable HARNESS_GATEWAY_TOKEN",
    },
  );
  assert.deepEqual(
    cli.gatewayTokenCheck({env_var: "HARNESS_GATEWAY_TOKEN", token: ""}),
    {
      code: 2,
      message: "missing gateway token in environment variable HARNESS_GATEWAY_TOKEN",
    },
  );
  assert.deepEqual(
    cli.gatewayPrepare({env_var: "TOKEN", token: "secret", input_price: 1, output_price: 2}),
    {
      code: 0,
      message: null,
      pricing: {input_per_million_usd: 1, output_per_million_usd: 2},
    },
  );
  assert.deepEqual(
    cli.gatewayPrepare({env_var: "TOKEN", token: null, input_price: 0, output_price: 0}),
    {
      code: 2,
      message: "missing gateway token in environment variable TOKEN",
      pricing: {input_per_million_usd: 0, output_per_million_usd: 0},
    },
  );
  assert.equal(cli.validateMessage("task-1", "harness/v1"), "valid: task-1 (harness/v1)");
  assert.deepEqual(cli.invalidContractPlan("bad task"), {code: 2, message: "bad task"});
  assert.deepEqual(cli.preflightPlan(true), {code: 0, message: null});
  assert.deepEqual(cli.preflightPlan(false), {code: 1, message: null});
});

test("run resume conflict and repeat aggregation", () => {
  assert.equal(
    cli.runResumeConflict({resume_run: false, resume_world: true, repeat: 3}),
    null,
  );
  assert.equal(
    cli.runResumeConflict({resume_run: true, resume_world: false, repeat: 1}),
    null,
  );
  assert.equal(
    cli.runResumeConflict({resume_run: true, resume_world: true, repeat: 1}),
    "--resume-run cannot be combined with --resume-world or --repeat",
  );
  assert.equal(
    cli.runResumeConflict({resume_run: true, resume_world: false, repeat: 2}),
    "--resume-run cannot be combined with --resume-world or --repeat",
  );

  assert.deepEqual(
    cli.runResultPlan({repeat: 1, results: [{status: "finished"}]}),
    {single: true, envelope: null, code: 0, message: null},
  );
  assert.deepEqual(
    cli.runResultPlan({repeat: 1, results: [{status: "error"}]}),
    {single: true, envelope: null, code: 1, message: null},
  );
  const repeated = cli.runResultPlan({
    repeat: 2,
    results: [
      {status: "finished", success: true, score: 10},
      {status: "error", success: false, score: 3.5},
    ],
  });
  assert.deepEqual(repeated, {
    single: false,
    envelope: {attempts: 2, successes: 1, success_rate: 0.5, mean_score: 6.75},
    code: 1,
    message: null,
  });
  const clean = cli.runResultPlan({
    repeat: 3,
    results: [
      {status: "finished", success: 1, score: "3"},
      {status: "finished", success: true, score: 0},
      {status: "finished", success: true, score: 0},
    ],
  });
  assert.deepEqual(clean, {
    single: false,
    envelope: {attempts: 3, successes: 3, success_rate: 1, mean_score: 1},
    code: 0,
    message: null,
  });
});

test("tsec preparation, warning and outcome decisions", () => {
  const allNull = {
    max_tokens: null,
    max_model_calls: null,
    max_tool_calls: null,
    max_cost_usd: null,
  };
  assert.equal(cli.tsecBudgetWarning(allNull), null);
  assert.equal(
    cli.tsecBudgetWarning({...allNull, max_tokens: undefined}),
    null,
  );
  for (const field of ["max_tokens", "max_model_calls", "max_tool_calls", "max_cost_usd"]) {
    assert.equal(cli.tsecBudgetWarning({...allNull, [field]: 0}), cli.TSEC_BUDGET_WARNING);
  }
  assert.deepEqual(
    cli.tsecPrepare({
      wall_time: 3600,
      max_tokens: 100,
      max_model_calls: null,
      max_tool_calls: null,
      max_cost_usd: null,
      timestamp: "20260102T030405Z",
    }),
    {
      warning: cli.TSEC_BUDGET_WARNING,
      budget: {
        wall_time: 3600,
        max_tokens: 100,
        max_model_calls: null,
        max_tool_calls: null,
        max_cost_usd: null,
      },
      summary_name: "sweep-summary-20260102T030405Z.json",
    },
  );
  assert.deepEqual(
    cli.tsecPrepare({wall_time: 60, ...allNull, timestamp: null}),
    {
      warning: null,
      budget: {wall_time: 60, ...allNull},
      summary_name: null,
    },
  );
  assert.deepEqual(
    cli.tsecPlatformError({
      kind: "vpn_unreachable",
      detail: "health check timed out",
      summary_path: "/runs/summary.json",
    }),
    {
      code: 3,
      message:
        "benchmark platform is not usable (vpn_unreachable): health check timed out\n" +
        "partial sweep summary: /runs/summary.json\n" +
        "fix the platform or VPN state; do not retry this sweep in a loop.",
    },
  );
});

test("sweep failure aggregation parses summaries fail-closed", () => {
  assert.equal(cli.sweepFailureCount(null), 0);
  assert.equal(cli.sweepFailureCount("not json"), 0);
  assert.equal(cli.sweepFailureCount("null"), 0);
  assert.equal(cli.sweepFailureCount("[]"), 0);
  assert.equal(cli.sweepFailureCount("{}"), 0);
  assert.equal(cli.sweepFailureCount('{"failures": {}}'), 0);
  assert.equal(cli.sweepFailureCount('{"failures": []}'), 0);
  assert.equal(cli.sweepFailureCount('{"failures": [{"case_id": "A"}, {"case_id": "B"}]}'), 2);
  assert.deepEqual(cli.sweepOutcome({failures: 0, summary_path: "/runs/s.json"}), {
    code: 0,
    message: null,
  });
  assert.deepEqual(cli.sweepOutcome({failures: 2, summary_path: "/runs/s.json"}), {
    code: 4,
    message: "2 case(s) did not produce a run; see /runs/s.json",
  });
});

test("arena argument validation, preparation, plan shaping and errors", () => {
  assert.deepEqual(
    cli.arenaValidateArgs({competition: null, plan_only: false, has_agent: true}),
    {code: 2, message: "--competition is required (or pass --list)"},
  );
  assert.deepEqual(
    cli.arenaValidateArgs({competition: "", plan_only: false, has_agent: true}),
    {code: 2, message: "--competition is required (or pass --list)"},
  );
  assert.deepEqual(
    cli.arenaValidateArgs({competition: "comp", plan_only: true, has_agent: false}),
    {code: 2, message: "--plan-only requires --agent (the model guard needs it)"},
  );
  assert.deepEqual(
    cli.arenaValidateArgs({competition: "comp", plan_only: false, has_agent: false}),
    {code: 2, message: "--agent is required"},
  );
  assert.deepEqual(
    cli.arenaValidateArgs({competition: "comp", plan_only: true, has_agent: true}),
    {code: 0, message: null},
  );
  assert.deepEqual(
    cli.arenaValidateArgs({competition: "comp", plan_only: false, has_agent: true}),
    {code: 0, message: null},
  );

  assert.deepEqual(
    cli.arenaPrepare({
      competition: null,
      plan_only: false,
      has_agent: true,
      timestamp: "20260102T030405Z",
    }),
    {
      code: 2,
      message: "--competition is required (or pass --list)",
      summary_name: null,
    },
  );
  assert.deepEqual(
    cli.arenaPrepare({competition: "comp", plan_only: false, has_agent: true, timestamp: null}),
    {code: 0, message: null, summary_name: null},
  );
  assert.deepEqual(
    cli.arenaPrepare({
      competition: "comp",
      plan_only: false,
      has_agent: true,
      timestamp: "20260102T030405Z",
    }),
    {code: 0, message: null, summary_name: "arena-sweep-20260102T030405Z.json"},
  );

  const cases = [
    {id: "WEB-001", domain: "web", metadata: {name: "alpha", offline: false}},
    {id: "WEB-002", domain: "pwn", metadata: {name: "beta", offline: true}},
    {id: "WEB-003", domain: "misc", metadata: {name: "named"}},
    {id: "WEB-004", domain: "misc", metadata: {name: "other"}},
    {id: "WEB-005", domain: "misc", metadata: {name: 7}},
    {id: 42, domain: null, metadata: {name: "numeric"}},
    {id: null, domain: 9, metadata: {}},
    "junk",
  ];
  const filtered = cli.arenaPlan({
    competition: {id: "comp-1", name: "Demo", status: "running"},
    model_guard: {ok: true, detail: "allowed"},
    challenges: ["WEB-002", "named", "numeric"],
    cases,
  });
  assert.deepEqual(Object.keys(filtered), [
    "plan_only",
    "competition_id",
    "competition_name",
    "status",
    "model_guard",
    "challenges",
  ]);
  assert.deepEqual(filtered, {
    plan_only: true,
    competition_id: "comp-1",
    competition_name: "Demo",
    status: "running",
    model_guard: {ok: true, detail: "allowed"},
    challenges: [
      {id: "WEB-002", name: "beta", domain: "pwn", offline: true},
      {id: "WEB-003", name: "named", domain: "misc", offline: null},
      {id: "42", name: "numeric", domain: null, offline: null},
    ],
  });
  const unfiltered = cli.arenaPlan({
    competition: {id: null, name: null, status: null},
    model_guard: {ok: false, detail: "denied"},
    challenges: [],
    cases: [
      {id: "WEB-001", domain: "web", metadata: {name: "alpha"}},
      {id: 1, domain: null, metadata: null},
      "junk",
    ],
  });
  assert.deepEqual(unfiltered, {
    plan_only: true,
    competition_id: null,
    competition_name: null,
    status: null,
    model_guard: {ok: false, detail: "denied"},
    challenges: [
      {id: "WEB-001", name: "alpha", domain: "web", offline: null},
      {id: "1", name: null, domain: null, offline: null},
    ],
  });
  assert.deepEqual(
    cli.arenaPlan({
      competition: {id: "c", name: "n", status: "s"},
      model_guard: {ok: true, detail: ""},
      challenges: ["WEB-005"],
      cases: [{id: "WEB-005", domain: "misc", metadata: {name: 7}}],
    })["challenges"],
    [{id: "WEB-005", name: 7, domain: "misc", offline: null}],
  );

  assert.deepEqual(cli.arenaError({kind: "config", message: "bad token"}), {
    code: 2,
    message: "arena configuration invalid: bad token",
  });
  assert.deepEqual(cli.arenaError({kind: "config"}), {
    code: 2,
    message: "arena configuration invalid: ",
  });
  assert.deepEqual(cli.arenaError({kind: "list", message: "offline"}), {
    code: 3,
    message: "arena platform unusable: offline",
  });
  assert.deepEqual(cli.arenaError({kind: "list"}), {
    code: 3,
    message: "arena platform unusable: ",
  });
  assert.deepEqual(
    cli.arenaError({kind: "platform", kind_detail: "auth_failed", detail: "bad pat"}),
    {
      code: 3,
      message:
        "arena platform is not usable (auth_failed): bad pat\n" +
        "fix the token or permissions; do not retry in a loop.",
    },
  );
  assert.deepEqual(cli.arenaError({kind: "platform"}), {
    code: 3,
    message:
      "arena platform is not usable (): \n" +
      "fix the token or permissions; do not retry in a loop.",
  });
  assert.deepEqual(
    cli.arenaError({kind: "request", kind_detail: "forbidden", platform: true}),
    {code: 3, message: "arena platform is not usable (forbidden)"},
  );
  assert.deepEqual(
    cli.arenaError({kind: "request", kind_detail: "bad_request", message: "nope", platform: false}),
    {code: 1, message: "arena request failed: nope"},
  );
  assert.deepEqual(cli.arenaError({kind: "request", message: "nope"}), {
    code: 1,
    message: "arena request failed: nope",
  });
  assert.deepEqual(cli.arenaError({kind: "run", message: "boom"}), {
    code: 1,
    message: "arena run failed: boom",
  });
  assert.deepEqual(cli.arenaError({kind: "run"}), {
    code: 1,
    message: "arena run failed: ",
  });
  assert.throws(
    () => cli.arenaError({kind: "mystery"}),
    (error: unknown) => error instanceof Error && error.name === "ValueError" &&
      error.message === "unknown arena error kind: mystery",
  );

  assert.deepEqual(cli.arenaOutcome("not a dict", "/runs/s.json"), {
    code: 0,
    message: null,
  });
  assert.deepEqual(cli.arenaOutcome({failures: {}}, "/runs/s.json"), {
    code: 0,
    message: null,
  });
  assert.deepEqual(cli.arenaOutcome({failures: []}, "/runs/s.json"), {
    code: 0,
    message: null,
  });
  assert.deepEqual(cli.arenaOutcome({failures: [{}, {}]}, "/runs/s.json"), {
    code: 4,
    message: "2 case(s) did not produce a run; see /runs/s.json",
  });
});

test("gc and capabilities formatting", () => {
  assert.deepEqual(cli.gcScan({paths: [], root: "/runs", apply: true}), {
    stdout: "",
    stderr: "0 empty run directory(ies) under /runs\n",
    apply: true,
  });
  assert.deepEqual(cli.gcScan({paths: ["/a", "/b"], root: "/runs", apply: false}), {
    stdout: "/a\n/b\n",
    stderr:
      "2 empty run directory(ies) under /runs\n" +
      "dry run: pass --apply to delete them\n",
    apply: false,
  });
  assert.equal(cli.gcRemovedLines({outcomes: []}), "removed 0 empty run directory(ies)\n");
  assert.equal(
    cli.gcRemovedLines({
      outcomes: [
        {path: "/a", removed: true, strerror: null},
        {path: "/b", removed: false, strerror: "Permission denied"},
        {path: "/c", removed: false, strerror: null},
      ],
    }),
    "could not remove /b: Permission denied\n" +
      "could not remove /c: None\n" +
      "removed 1 empty run directory(ies)\n",
  );
  assert.equal(
    cli.capabilitiesReport({docker: true, runsc: false, bwrap: true}),
    '{\n  "docker": true,\n  "gvisor_runsc": false,\n  "pi": false,\n  "bwrap": true\n}',
  );
  assert.equal(
    cli.capabilitiesReport({}),
    '{\n  "docker": false,\n  "gvisor_runsc": false,\n  "pi": false,\n  "bwrap": false\n}',
  );
});
