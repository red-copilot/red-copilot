import assert from "node:assert/strict";
import {test} from "node:test";
import {RpcEngine, RpcError, encodeError} from "../../src/harness/cli/rpc.mts";

test("rpc engine covers every command operation with full and missing arguments", () => {
  const engine = new RpcEngine();
  assert.deepEqual(engine.handle("ping", {}), {ok: true});
  assert.deepEqual(engine.handle("ping", null), {ok: true});

  assert.equal(engine.handle("subagent_agent_path", {}), "agents/examples/pi.yaml");
  assert.equal(engine.handle("subagent_agent_path", null), "agents/examples/pi.yaml");
  assert.equal(
    engine.handle("subagent_agent_path", {explicit: "/a.yaml", environment: "/e.yaml"}),
    "/a.yaml",
  );
  assert.equal(
    engine.handle("subagent_agent_path", {explicit: null, environment: "/e.yaml"}),
    "/e.yaml",
  );
  assert.equal(engine.handle("subagent_agent_path", {explicit: 123}), "123");

  assert.equal(engine.handle("subagent_exit_code", {}), 0);
  assert.equal(engine.handle("subagent_exit_code", {returncode: 0, timed_out: true}), 1);
  assert.equal(engine.handle("subagent_exit_code", {returncode: 3, timed_out: false}), 1);

  assert.equal(engine.handle("hint_validate", {}), "not a run directory: ");
  assert.equal(
    engine.handle("hint_validate", {run_dir: "/run", is_symlink: false, is_dir: true}),
    null,
  );
  assert.equal(
    engine.handle("hint_validate", {run_dir: "/run", is_symlink: true, is_dir: true}),
    "not a run directory: /run",
  );

  assert.equal(engine.handle("hint_validate_text", {}), "hint text is empty");
  assert.equal(engine.handle("hint_validate_text", {text: "hello"}), null);
  assert.equal(engine.handle("hint_write_error", {}), "cannot write hint inbox: ");
  assert.equal(engine.handle("hint_write_error", {message: "nope"}), "cannot write hint inbox: nope");
  assert.deepEqual(engine.handle("hint_output", {}), {
    id: "",
    created_at: "",
    file: "hints.jsonl",
  });
  assert.deepEqual(engine.handle("hint_output", {id: "hint_0001", created_at: "t"}), {
    id: "hint_0001",
    created_at: "t",
    file: "hints.jsonl",
  });

  assert.equal(engine.handle("audit_exit_code", {status: "consistent"}), 0);
  assert.equal(engine.handle("audit_exit_code", {status: "incomplete"}), 2);
  assert.throws(
    () => engine.handle("audit_exit_code", {}),
    (error: unknown) => error instanceof Error && error.name === "KeyError",
  );

  assert.equal(engine.handle("gateway_config", {}), null);
  assert.deepEqual(
    engine.handle("gateway_config", {
      enabled: true,
      policy: "/p.yaml",
      model_upstream: "http://up",
      model_api_key: "key",
      input_price: 1,
      output_price: 2,
    }),
    {
      policy_path: "/p.yaml",
      model_upstream: "http://up",
      model_api_key: "key",
      input_price_per_million_usd: 1,
      output_price_per_million_usd: 2,
    },
  );
  assert.deepEqual(
    engine.handle("gateway_config", {enabled: true, policy: null}),
    {
      policy_path: null,
      model_upstream: null,
      model_api_key: null,
      input_price_per_million_usd: 0,
      output_price_per_million_usd: 0,
    },
  );
  assert.deepEqual(engine.handle("gateway_prepare", {}), {
    code: 2,
    message: "missing gateway token in environment variable ",
    pricing: {input_per_million_usd: 0, output_per_million_usd: 0},
  });
  assert.deepEqual(
    engine.handle("gateway_prepare", {
      env_var: "TOKEN",
      token: "secret",
      input_price: 1.5,
      output_price: 2.5,
    }),
    {
      code: 0,
      message: null,
      pricing: {input_per_million_usd: 1.5, output_per_million_usd: 2.5},
    },
  );

  assert.equal(engine.handle("validate_message", {}), "valid:  ()");
  assert.equal(
    engine.handle("validate_message", {task_id: "task", api_version: "harness/v1"}),
    "valid: task (harness/v1)",
  );
  assert.deepEqual(engine.handle("invalid_contract", {}), {code: 2, message: ""});
  assert.deepEqual(engine.handle("invalid_contract", {message: "bad"}), {code: 2, message: "bad"});
  assert.deepEqual(engine.handle("preflight_outcome", {}), {code: 1, message: null});
  assert.deepEqual(engine.handle("preflight_outcome", {ready: true}), {code: 0, message: null});

  assert.equal(engine.handle("run_resume_conflict", {}), null);
  assert.equal(
    engine.handle("run_resume_conflict", {
      resume_run: true,
      resume_world: false,
      repeat: 2,
    }),
    "--resume-run cannot be combined with --resume-world or --repeat",
  );
  assert.equal(
    engine.handle("run_resume_conflict", {
      resume_run: true,
      resume_world: true,
      repeat: 1,
    }),
    "--resume-run cannot be combined with --resume-world or --repeat",
  );

  assert.deepEqual(engine.handle("run_result_plan", {}), {
    single: true,
    envelope: null,
    code: 0,
    message: null,
  });
  assert.deepEqual(engine.handle("run_result_plan", {repeat: 2, results: "junk"}), {
    single: false,
    envelope: {attempts: 2, successes: 0, success_rate: 0, mean_score: 0},
    code: 0,
    message: null,
  });
  assert.deepEqual(
    engine.handle("run_result_plan", {repeat: 1, results: [null, {status: "error"}]}),
    {single: true, envelope: null, code: 1, message: null},
  );
  assert.deepEqual(
    engine.handle("run_result_plan", {
      repeat: 2,
      results: [{status: "finished", score: 5}, {success: true, score: 5, status: "ok"}],
    }),
    {
      single: false,
      envelope: {attempts: 2, successes: 1, success_rate: 0.5, mean_score: 5},
      code: 0,
      message: null,
    },
  );

  assert.deepEqual(engine.handle("tsec_prepare", {}), {
    warning: null,
    budget: {
      wall_time: 0,
      max_tokens: null,
      max_model_calls: null,
      max_tool_calls: null,
      max_cost_usd: null,
    },
    summary_name: null,
  });
  assert.deepEqual(
    engine.handle("tsec_prepare", {
      wall_time: 60,
      max_tokens: 5,
      max_model_calls: null,
      max_tool_calls: 2,
      max_cost_usd: 1.5,
      timestamp: "T",
    }),
    {
      warning:
        "warning: token, model-call, tool-call and cost budgets are no longer enforced; " +
        "only --wall-time bounds a run, and it is a soft deadline " +
        "followed by a finalize grace window",
      budget: {
        wall_time: 60,
        max_tokens: 5,
        max_model_calls: null,
        max_tool_calls: 2,
        max_cost_usd: 1.5,
      },
      summary_name: "sweep-summary-T.json",
    },
  );
  assert.deepEqual(engine.handle("tsec_platform_error", {}), {
    code: 3,
    message:
      "benchmark platform is not usable (): \n" +
      "partial sweep summary: \n" +
      "fix the platform or VPN state; do not retry this sweep in a loop.",
  });
  assert.equal(engine.handle("sweep_failure_count", {}), 0);
  assert.equal(engine.handle("sweep_failure_count", {text: null}), 0);
  assert.equal(
    engine.handle("sweep_failure_count", {text: '{"failures":[{"case_id":"A"}]}'}),
    1,
  );
  assert.deepEqual(engine.handle("sweep_outcome", {}), {code: 0, message: null});
  assert.deepEqual(engine.handle("sweep_outcome", {failures: 1}), {
    code: 4,
    message: "1 case(s) did not produce a run; see ",
  });

  assert.deepEqual(engine.handle("arena_prepare", {}), {
    code: 2,
    message: "--competition is required (or pass --list)",
    summary_name: null,
  });
  assert.deepEqual(
    engine.handle("arena_prepare", {
      competition: "comp",
      plan_only: false,
      has_agent: true,
      timestamp: "T",
    }),
    {code: 0, message: null, summary_name: "arena-sweep-T.json"},
  );

  assert.deepEqual(engine.handle("arena_plan", {}), {
    plan_only: true,
    competition_id: null,
    competition_name: null,
    status: null,
    model_guard: {ok: false, detail: ""},
    challenges: [],
  });
  assert.deepEqual(engine.handle("arena_plan", null), {
    plan_only: true,
    competition_id: null,
    competition_name: null,
    status: null,
    model_guard: {ok: false, detail: ""},
    challenges: [],
  });
  assert.deepEqual(
    engine.handle("arena_plan", {
      competition: {id: "c", name: "n", status: "s"},
      model_guard: {ok: true, detail: "ok"},
      challenges: ["A"],
      cases: [
        {id: "A", domain: "web", metadata: {name: "a", offline: true}},
        {id: "B", domain: "pwn", metadata: {name: "b", offline: false}},
      ],
    }),
    {
      plan_only: true,
      competition_id: "c",
      competition_name: "n",
      status: "s",
      model_guard: {ok: true, detail: "ok"},
      challenges: [{id: "A", name: "a", domain: "web", offline: true}],
    },
  );

  assert.throws(
    () => engine.handle("arena_error", {}),
    (error: unknown) => error instanceof Error && error.name === "ValueError" &&
      error.message === "unknown arena error kind: ",
  );
  assert.deepEqual(engine.handle("arena_error", {kind: "config", message: "bad"}), {
    code: 2,
    message: "arena configuration invalid: bad",
  });
  assert.deepEqual(engine.handle("arena_error", {kind: "list", message: "down"}), {
    code: 3,
    message: "arena platform unusable: down",
  });
  assert.deepEqual(
    engine.handle("arena_error", {
      kind: "platform",
      kind_detail: "auth_failed",
      detail: "denied",
    }),
    {
      code: 3,
      message:
        "arena platform is not usable (auth_failed): denied\n" +
        "fix the token or permissions; do not retry in a loop.",
    },
  );
  assert.deepEqual(
    engine.handle("arena_error", {
      kind: "request",
      kind_detail: "forbidden",
      message: "no",
      platform: true,
    }),
    {code: 3, message: "arena platform is not usable (forbidden)"},
  );
  assert.deepEqual(
    engine.handle("arena_error", {kind: "request", message: "no", platform: false}),
    {code: 1, message: "arena request failed: no"},
  );
  assert.deepEqual(engine.handle("arena_error", {kind: "run", message: "boom"}), {
    code: 1,
    message: "arena run failed: boom",
  });

  assert.deepEqual(engine.handle("arena_outcome", {}), {code: 0, message: null});
  assert.deepEqual(engine.handle("arena_outcome", {output: "junk"}), {
    code: 0,
    message: null,
  });
  assert.deepEqual(engine.handle("arena_outcome", {output: {failures: {}}}), {
    code: 0,
    message: null,
  });
  assert.deepEqual(
    engine.handle("arena_outcome", {output: {failures: [{}]}, summary_path: "/s.json"}),
    {code: 4, message: "1 case(s) did not produce a run; see /s.json"},
  );

  assert.deepEqual(engine.handle("gc_scan", {}), {
    stdout: "",
    stderr: "0 empty run directory(ies) under \ndry run: pass --apply to delete them\n",
    apply: false,
  });
  assert.deepEqual(engine.handle("gc_scan", {paths: ["/a", "/b"], root: "/r", apply: true}), {
    stdout: "/a\n/b\n",
    stderr: "2 empty run directory(ies) under /r\n",
    apply: true,
  });

  assert.equal(engine.handle("gc_removed", {}), "removed 0 empty run directory(ies)\n");
  assert.equal(
    engine.handle("gc_removed", {
      outcomes: [
        "junk",
        null,
        {path: "/a", removed: true, strerror: "ignored"},
        {path: "/b", removed: false, strerror: "denied"},
      ],
    }),
    "could not remove : None\n" +
      "could not remove : None\n" +
      "could not remove /b: denied\n" +
      "removed 1 empty run directory(ies)\n",
  );

  assert.equal(
    engine.handle("capabilities_report", {}),
    '{\n  "docker": false,\n  "gvisor_runsc": false,\n  "pi": false,\n  "bwrap": false\n}',
  );
  assert.equal(
    engine.handle("capabilities_report", {
      capabilities: {docker: true, gvisor_runsc: true, pi: true, bwrap: true},
    }),
    '{\n  "docker": true,\n  "gvisor_runsc": true,\n  "pi": true,\n  "bwrap": true\n}',
  );

  assert.throws(
    () => engine.handle("bogus", {}),
    (error: unknown) => error instanceof RpcError && error.errorName === "ValueError" &&
      error.message === "unknown operation: bogus",
  );
  const rpcError = new RpcError("CustomError", "custom message");
  assert.equal(rpcError.name, "CustomError");
  assert.equal(rpcError.errorName, "CustomError");
});

test("encodeError preserves error names and falls back to stringification", () => {
  assert.deepEqual(encodeError(new RpcError("ValueError", "bad")), {
    name: "ValueError",
    message: "bad",
  });
  const named = new Error("boom");
  named.name = "RuntimeError";
  assert.deepEqual(encodeError(named), {name: "RuntimeError", message: "boom"});
  const unnamed = new Error("boom");
  unnamed.name = "";
  assert.deepEqual(encodeError(unnamed), {name: "Error", message: "boom"});
  assert.deepEqual(encodeError("plain failure"), {name: "Error", message: "plain failure"});
});
