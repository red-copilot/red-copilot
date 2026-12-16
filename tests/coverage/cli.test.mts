import assert from "node:assert/strict";
import {spawnSync} from "node:child_process";
import {mkdtempSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {test} from "node:test";
import {fileURLToPath} from "node:url";
import "../../src/harness/hosted/cli.mts";
import {RpcEngine as WorldRpc} from "../../src/harness/world/rpc.mts";
import {RpcEngine as CoreRpc} from "../../src/harness/core/rpc.mts";
import type {Fields} from "../../src/harness/world/util.mts";

function temp(t: {after(fn: () => void): void}): string {
  const dir = mkdtempSync(join(tmpdir(), "coverage-cli-"));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  return dir;
}

function cliPath(name: string): string {
  return fileURLToPath(new URL(`../../src/harness/${name}/cli.mjs`, import.meta.url));
}

test("every JSONL engine CLI serves ping and encodes malformed input", () => {
  const input = [
    "",
    JSON.stringify({id: 1, op: "ping", args: {}}),
    JSON.stringify({id: 2, op: "bogus", args: {}}),
    "not-json",
  ].join("\n") + "\n";
  for (const name of ["world", "agent", "agent_workspace", "verifier", "core", "solver_loop"]) {
    const result = spawnSync(
      process.execPath,
      ["--disable-warning=ExperimentalWarning", cliPath(name), "--rpc"],
      {input, encoding: "utf8"},
    );
    assert.equal(result.status, 0, `${name}: ${result.stderr}`);
    const lines = result.stdout.trim().split("\n").map((line) =>
      JSON.parse(line) as Fields);
    assert.equal(lines.length, 3, name);
    assert.deepEqual(lines[0], {id: 1, ok: true, result: {ok: true}});
    assert.equal(lines[1]?.["ok"], false);
    assert.equal(lines[2]?.["ok"], false);
  }
});

test("offline, integrity and CTF entry points run and report usage errors", (t) => {
  const dir = temp(t);
  const result = join(dir, "run");
  writeFileSync(join(dir, "puzzle.txt"), "flag{hello}");
  const offline = spawnSync(
    process.execPath,
    ["--disable-warning=ExperimentalWarning", cliPath("offline"), "--help"],
    {encoding: "utf8"},
  );
  assert.equal(offline.status, 0);
  assert.match(offline.stdout, /Usage: npm start/);
  const offlineBad = spawnSync(
    process.execPath,
    ["--disable-warning=ExperimentalWarning", cliPath("offline"), "nonsense"],
    {encoding: "utf8"},
  );
  assert.equal(offlineBad.status, 2);
  assert.match(offlineBad.stderr, /Usage: npm start/);
  const integrityHelp = spawnSync(
    process.execPath,
    ["--disable-warning=ExperimentalWarning", cliPath("integrity"), "--help"],
    {encoding: "utf8"},
  );
  assert.equal(integrityHelp.status, 0);
  assert.match(integrityHelp.stderr, /Usage: harness-integrity/);
  const missing = spawnSync(
    process.execPath,
    ["--disable-warning=ExperimentalWarning", cliPath("integrity"), result],
    {encoding: "utf8"},
  );
  assert.equal(missing.status, 2);
  assert.match(missing.stdout, /run_directory_missing/);
  const ctf = spawnSync(
    process.execPath,
    ["--disable-warning=ExperimentalWarning", cliPath("offline/ctf"), "--text", join(dir, "puzzle.txt")],
    {encoding: "utf8"},
  );
  assert.equal(ctf.status, 0, ctf.stderr);
  const solved = JSON.parse(ctf.stdout) as Fields;
  assert.equal(solved["total"], 1);
  const ctfBad = spawnSync(
    process.execPath,
    ["--disable-warning=ExperimentalWarning", cliPath("offline/ctf"), "a", "b"],
    {encoding: "utf8"},
  );
  assert.equal(ctfBad.status, 2);
});

test("world RPC engine covers every operation", (t) => {
  const dir = temp(t);
  const engine = new WorldRpc();
  const snapshot: Fields = {
    schema_version: "harness/world/v1", revision: 0, goals: {}, entities: {}, relations: {},
    observations: {}, artifacts: {}, capabilities: {}, hypotheses: {}, actions: {},
    constraints: {}, failures: {},
  };
  const event: Fields = {
    schema_version: "harness/world/v1", id: "we1", ts: "2026-01-01T00:00:00Z",
    kind: "goal", op: "upsert", object: {id: "g1", description: "solve"},
    actor: "harness", source_event_id: null,
  };
  assert.deepEqual(engine.handle("ping", {}), {ok: true});
  assert.equal((engine.handle("reduce", {event}) as Fields)["kind"], "goal");
  const retrieved = engine.handle("retrieve", {snapshot, query: "", limits: {}}) as Fields;
  assert.ok(Object.keys(retrieved).length > 0);
  assert.ok(Object.values(retrieved).every(Array.isArray));
  assert.equal((engine.handle("focus", {snapshot, request: {reference: ""}}) as Fields)["reference"], "");
  assert.equal(
    (engine.handle("context.configure", {config: {
      max_observations: 20, max_failures: 10, max_ruled_out: 10, max_relations: 20,
      max_chars: 1000, focus_max_chars: 200, focus_claim_threshold: 0.7,
      focus_enabled: true, retriever_limits: {}, token_budget: null,
    }}) as Fields)["max_chars"],
    1000,
  );
  assert.equal(typeof engine.handle("render", {
    snapshot,
    config: {
      max_observations: 20, max_failures: 10, max_ruled_out: 10, max_relations: 20,
      max_chars: 1000, focus_max_chars: 200, focus_claim_threshold: 0.7,
      focus_enabled: true, retriever_limits: {},
    },
    options: {},
  }), "string");
  const opened = engine.handle("store.open", {
    db_path: join(dir, "world.db"), export_event_path: join(dir, "events.jsonl"),
    snapshot_path: join(dir, "snapshot.json"), snapshot_interval: 10,
  }) as Fields;
  const storeId = opened["store_id"];
  assert.equal(engine.handle("store.revision", {store_id: storeId}), 0);
  assert.equal((engine.handle("store.snapshot", {store_id: storeId}) as Fields)["revision"], 0);
  const eventText = JSON.stringify(event);
  assert.equal(
    (engine.handle("store.append", {
      store_id: storeId, event, payload_json: eventText, expected_revision: null,
    }) as Fields)["revision"],
    1,
  );
  assert.equal((engine.handle("store.events", {store_id: storeId, limit: null, after_sequence: null}) as string[]).length, 1);
  assert.equal((engine.handle("store.sequenced_events", {store_id: storeId, limit: 1, after_sequence: 0}) as unknown[]).length, 1);
  assert.equal((engine.handle("store.replay", {store_id: storeId}) as Fields)["revision"], 1);
  assert.match((engine.handle("store.export_data", {store_id: storeId}) as Fields)["events_text"] as string, /we1/);
  assert.equal((engine.handle("store.integrity", {store_id: storeId}) as Fields)["ok"], true);
  assert.equal(engine.handle("store.compact", {store_id: storeId}), null);
  assert.equal(engine.handle("estimate_tokens", {text: "hello"}), 2);
  assert.equal(engine.handle("store.close", {store_id: storeId}), null);
  const openedMinimal = engine.handle("store.open", {
    db_path: join(dir, "world2.db"), export_event_path: join(dir, "events2.jsonl"),
    snapshot_path: join(dir, "snapshot2.json"),
  }) as Fields;
  engine.handle("store.append", {
    store_id: openedMinimal["store_id"], event, payload_json: eventText,
  });
  engine.handle("store.events", {store_id: openedMinimal["store_id"]});
  engine.handle("store.sequenced_events", {store_id: openedMinimal["store_id"]});
  engine.handle("store.close", {store_id: openedMinimal["store_id"]});
  engine.handle("focus", {snapshot, request: {
    reference: "", subgoal: null, claim_threshold: 0.7, max_established: 8, max_unknowns: 5,
  }});
  assert.throws(() => engine.handle("store.revision", {store_id: 999}), /unknown world store/);
  assert.throws(() => engine.handle("bogus", {}), /unknown operation/);
});

test("core RPC engine covers operations, handles and errors", (t) => {
  const dir = temp(t);
  const engine = new CoreRpc();
  const call = (op: string, args: unknown): unknown => {
    try {
      return engine.handle(op, args);
    } catch (error) {
      return error;
    }
  };
  assert.deepEqual(engine.handle("ping", {}), {ok: true});
  assert.ok(Array.isArray((engine.handle("wire.schema", {}) as Fields)["Amounts"]));
  const log = engine.handle("log.open", {path: join(dir, "core.db"), run_id: "r", read_only: false}) as Fields;
  const logId = log["log_id"];
  const newEvent = {kind: "run.opened", producer: "harness", run_id: "r", payload: {}};
  const record = engine.handle("log.append", {log_id: logId, event: newEvent}) as Fields;
  assert.ok(Array.isArray(engine.handle("log.append_batch", {log_id: logId, events: []})));
  assert.ok(Array.isArray(engine.handle("log.records", {log_id: logId, since_seq: 0, limit: -1})));
  assert.equal(engine.handle("log.latest_verdict", {log_id: logId}), null);
  assert.ok(Array.isArray(engine.handle("log.head", {log_id: logId})));
  assert.equal(engine.handle("log.verify", {log_id: logId}), null);
  const effects = engine.handle("effects.create", {log_id: logId, limits: {tokens: 100}}) as Fields;
  const effectsId = effects["effects_id"];
  assert.ok(effects["limits"]);
  assert.ok(engine.handle("effects.reserved", {effects_id: effectsId}));
  assert.ok(engine.handle("effects.charged", {effects_id: effectsId}));
  assert.ok(engine.handle("effects.remaining", {effects_id: effectsId}));
  assert.ok(engine.handle("effects.remaining_fraction", {effects_id: effectsId}));
  assert.deepEqual(engine.handle("effects.actions", {effects_id: effectsId}), []);
  assert.deepEqual(engine.handle("effects.in_flight", {effects_id: effectsId}), []);
  assert.deepEqual(engine.handle("effects.unsafe_unknown", {effects_id: effectsId}), []);
  call("effects.action", {effects_id: effectsId, action_id: "missing"});
  const lease = engine.handle("effects.issue_lease", {
    effects_id: effectsId, attempt_id: "a1", effects: ["tool"], network: "none", ttl_seconds: 60,
    lease_id: "lease-1", now: 1000,
  }) as Fields;
  const leaseId = String(lease["lease_id"]);
  const admitted = engine.handle("effects.admit", {
    effects_id: effectsId, lease_id: leaseId, effect: "tool",
    payload: {x: 1}, requested: {tool_calls: 1}, event_id: "e", now: 1001,
  }) as Fields;
  const actionId = String(admitted["action_id"]);
  engine.handle("effects.mark_dispatched", {effects_id: effectsId, action_id: actionId});
  engine.handle("effects.settle", {effects_id: effectsId, action_id: actionId, actual: {tool_calls: 1}});
  call("effects.settle", {effects_id: effectsId, action_id: "missing", actual: null});
  const admitted2 = engine.handle("effects.admit", {
    effects_id: effectsId, lease_id: leaseId, effect: "tool",
    payload: {x: 2}, requested: {tool_calls: 1}, event_id: "e2", now: 1002,
  }) as Fields;
  const unknownId = String(admitted2["action_id"]);
  engine.handle("effects.mark_unknown", {
    effects_id: effectsId, action_id: unknownId, reason: "lost", severity: "benign",
  });
  engine.handle("effects.reconcile", {
    effects_id: effectsId, action_id: unknownId, outcome: "not_applied", actual: null,
  });
  engine.handle("effects.charge", {
    effects_id: effectsId, usage: {tokens: 1, model_calls: 1, cost_usd: 0},
    claim: record,
  });
  engine.handle("effects.recover_pending", {effects_id: effectsId});
  for (const method of ["plus", "minus", "exceeds"]) {
    const viaEffects = engine.handle("effects.method", {
      effects_id: effectsId, method, left: {tokens: 2}, right: {tokens: 1},
    });
    const viaAmounts = engine.handle("amounts.op", {
      method, left: {tokens: 2}, right: {tokens: 1},
    });
    assert.deepEqual(viaEffects, viaAmounts);
  }
  call("effects.method", {effects_id: effectsId, method: "bogus", right: {}});
  call("amounts.op", {method: "bogus", left: {}, right: {}});
  engine.handle("amounts.parse", {value: {tokens: 2}, field: "usage"});
  engine.handle("amounts.parse_limits", {value: {tokens: 2}});
  engine.handle("lease.permits", {
    lease: {lease_id: leaseId, attempt_id: "a1", effects: ["tool"], network: "none", expires_at: 2000},
    effect: "tool", now: 1001,
  });
  engine.handle("law.stop", {bounds: {
    remaining_budget_fraction: 1, deadline_exceeded: false, cancelled: false,
    objective_closed: false, unsafe_unknown: false, consecutive_refusals: 0,
    max_consecutive_refusals: 0,
  }});
  engine.handle("intent_digest", {effect: "tool", payload: {a: 1}});
  engine.handle("newevent.normalize", {event: newEvent});
  call("authority.check", {authority_id: "harness.verifier", producers: ["harness.verifier"]});
  engine.handle("authority.decide", {
    authority_id: "harness.verifier", producers: ["harness.verifier"],
    proposition: "p", evidence: [], observations: {},
  });
  const loop = engine.handle("loop.create", {
    log_id: logId, effects_id: effectsId, run_id: "r", objective: "p",
    authority: {authority_id: "harness.verifier", producers: ["harness.verifier"]},
    lease_id: leaseId, wall_time: 60, context_chars: 500, max_consecutive_refusals: 0, started: 1000,
  }) as Fields;
  const loopId = loop["loop_id"];
  engine.handle("loop.open", {loop_id: loopId, now: 1000});
  engine.handle("loop.ingest", {
    loop_id: loopId, event: {type: "model.usage", data: {tokens: 1, model_calls: 1, cost_usd: 0}, event_id: "ev1"},
    now: 1001,
  });
  assert.ok(engine.handle("loop.decision", {loop_id: loopId, now: 1002, cancelled: false}));
  assert.ok(engine.handle("loop.view", {loop_id: loopId}));
  engine.handle("loop.operator_hint", {loop_id: loopId, text: "hint", hint_id: "h1"});
  engine.handle("loop.record_observation", {
    loop_id: loopId, observation_id: "o1", producer: "harness.verifier", kind: "k", payload: {},
  });
  engine.handle("loop.record_evidence", {
    loop_id: loopId, evidence_id: "e1", proposition: "p", observations: ["o1"],
    producer: "harness.verifier", supports: true,
  });
  call("loop.record_verdict", {loop_id: loopId, verdict: {
    verdict_id: "v1", proposition: "p", status: "inconclusive", evidence: [],
    authority: "harness.verifier", reason: "missing",
  }});
  engine.handle("loop.deliver_prepare", {loop_id: loopId});
  engine.handle("loop.deliver_commit", {loop_id: loopId, revision: 1});
  engine.handle("loop.terminate", {loop_id: loopId, reason: "ended"});
  const view = {
    run_id: "r", claims: [], observations: [], evidence: [], verdict: null, actions: [],
    limits: {}, reserved: {}, charged: {}, terminal_reason: null, event_count: 0,
  };
  engine.handle("view.method", {view, method: "context", max_chars: 200});
  engine.handle("view.method", {view, method: "objective_closed"});
  engine.handle("view.method", {view, method: "open_unknown"});
  engine.handle("view.method", {view, method: "remaining_fraction"});
  call("view.method", {view, method: "bogus"});
  engine.handle("trust_tier", {kind: "claim.recorded"});
  engine.handle("view.build", {effects_id: effectsId, records: [], run_id: "r"});
  engine.handle("content_hash", {event: newEvent, event_id: "e1"});
  const minimalEffects = engine.handle("effects.create", {log_id: logId}) as Fields;
  call("effects.admit", {
    effects_id: minimalEffects["effects_id"], lease_id: "",
    effect: "",
  });
  const lease2 = engine.handle("effects.issue_lease", {
    effects_id: minimalEffects["effects_id"], attempt_id: "a2",
  }) as Fields;
  call("effects.admit", {
    effects_id: minimalEffects["effects_id"], lease_id: lease2["lease_id"], effect: "tool",
  });
  call("effects.mark_unknown", {
    effects_id: effectsId, action_id: unknownId, reason: "again",
  });
  engine.handle("amounts.parse", {value: null, field: "x"});
  engine.handle("amounts.parse_limits", {value: null});
  engine.handle("lease.permits", {lease: {}, effect: "tool", now: 0});
  engine.handle("authority.check", {authority_id: "harness.verifier"});
  engine.handle("authority.decide", {authority_id: "harness.verifier", proposition: "p"});
  const minimalLoop = engine.handle("loop.create", {
    log_id: logId, effects_id: minimalEffects["effects_id"],
  }) as Fields;
  engine.handle("loop.open", {loop_id: minimalLoop["loop_id"], now: 1000});
  engine.handle("loop.ingest", {loop_id: minimalLoop["loop_id"], event: {}});
  engine.handle("loop.decision", {loop_id: minimalLoop["loop_id"]});
  engine.handle("loop.record_observation", {loop_id: minimalLoop["loop_id"],
    observation_id: "o", producer: "harness.verifier", kind: "k"});
  engine.handle("loop.record_evidence", {loop_id: minimalLoop["loop_id"],
    evidence_id: "e", proposition: "p", producer: "harness.verifier"});
  engine.handle("loop.view", {loop_id: minimalLoop["loop_id"]});
  engine.handle("view.method", {view, method: "context"});
  engine.handle("view.build", {effects_id: effectsId});
  engine.handle("content_hash", {event: newEvent, event_id: "e1"});
  assert.equal(engine.handle("log.close", {log_id: logId}), null);
  call("log.close", {log_id: logId});
  call("effects.reserved", {effects_id: 999});
  call("loop.view", {loop_id: 999});
  call("newevent.normalize", {event: null});
  engine.closeAll();
});
