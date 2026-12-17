import assert from "node:assert/strict";
import {chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {DatabaseSync} from "node:sqlite";
import {test} from "node:test";
import {buildFocus} from "../../src/harness/world/focus.mts";
import {configureContext, estimateTokens, render} from "../../src/harness/world/context.mts";
import {reduceEvent} from "../../src/harness/world/reducer.mts";
import {retrieve} from "../../src/harness/world/retrieval.mts";
import {WorldStore} from "../../src/harness/world/store.mts";
import {parseJsonLossless, stringifyJsonLossless} from "../../src/harness/world/util.mts";
import type {Fields, Snapshot} from "../../src/harness/world/util.mts";

function temp(t: {after(fn: () => void): void}): string {
  const dir = mkdtempSync(join(tmpdir(), "world-ts-"));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  return dir;
}

function event(kind: string, object: Fields, actor = "harness", id = "wevt-1"): Fields {
  return {
    schema_version: "harness/world/v1",
    id,
    ts: "2026-01-01T00:00:00Z",
    kind,
    op: "upsert",
    object,
    actor,
    source_event_id: null,
  };
}

function snapshot(records: {goals?: Fields[]; observations?: Fields[]; hypotheses?: Fields[];
  capabilities?: Fields[]} = {}): Snapshot {
  const base: Snapshot = {
    schema_version: "harness/world/v1",
    revision: 1,
    goals: {}, entities: {}, relations: {}, observations: {}, artifacts: {},
    capabilities: {}, hypotheses: {}, actions: {}, constraints: {}, failures: {},
  };
  for (const [collection, items] of Object.entries(records)) {
    for (const item of items ?? []) (base[collection] as Fields)[String(item["id"])] = item;
  }
  return base;
}

function obs(id: string, type = "note", extra: Fields = {}): Fields {
  return {
    provenance: {actor: "harness", source: null, event_id: "e", source_event_id: null,
      epistemic_status: "unclassified"},
    observed_at: null, valid_from: null, expires_at: null, supersedes: [], contradicts: [],
    id, type, content: {}, confidence: null, source: null, ...extra,
  };
}

test("reducer derives trust and normalizes defaults", () => {
  const agent = reduceEvent(event("goal", {id: "g", description: "do it"}, "agent:1"));
  assert.equal((agent.object["provenance"] as Fields)["epistemic_status"], "claim");
  assert.equal(agent.object["status"], "pending");
  assert.equal(agent.object["priority"], 0.5);
  assert.deepEqual(agent.object["attributes"], {});
  const evaluator = reduceEvent(event("observation", {id: "o", type: "note", content: {}},
    "benchmark:arena"));
  assert.equal((evaluator.object["provenance"] as Fields)["epistemic_status"], "evidence");
  const verified = reduceEvent(event("entity", {
    id: "e", type: "host", provenance: {epistemic_status: "verified"},
  }, "harness"));
  assert.equal((verified.object["provenance"] as Fields)["epistemic_status"], "verified");
  const remove = reduceEvent({...event("entity", {id: "e", type: "host"}), op: "remove"});
  assert.deepEqual(remove.object, {id: "e"});
  assert.throws(() => reduceEvent(event("entity", {})), /object\.id/);
});

test("retrieval ranks by query, confidence, recency and status", () => {
  const snap = snapshot({
    goals: [{
      ...reduceEvent(event("goal", {id: "g", description: "find admin flag"})).object,
      status: "active", priority: 0.8,
    }],
    observations: [
      obs("old", "note", {confidence: 0.9, observed_at: "2026-01-01T00:00:00Z"}),
      {...obs("admin", "note", {confidence: 0.2, observed_at: "2026-01-02T00:00:00Z"}),
        content: {summary: "admin endpoint exposed"}},
    ],
  });
  const ranked = retrieve(snap, "admin endpoint", {}, BigInt(Date.parse("2026-01-03T00:00:00Z")) * 1000n);
  assert.deepEqual(ranked["observations"], ["admin", "old"]);
  assert.equal(ranked["goals"]?.[0], "g");
  assert.equal(Object.keys(ranked).length, 10);
});

test("focus separates established facts, unknowns and missing inputs", () => {
  const snap = snapshot({
    goals: [reduceEvent(event("goal", {id: "g", description: "solve admin"})).object],
    observations: [obs("o", "note", {confidence: 0.9})],
    hypotheses: [{
      ...reduceEvent(event("hypothesis", {
        id: "h", statement: "admin unauthenticated", confidence: 0.3,
      })).object,
      provenance: {actor: "harness", source: null, event_id: "e", source_event_id: null,
        epistemic_status: "evidence"},
    }],
  });
  const request = {reference: "admin", subgoal: null, claim_threshold: 0.7,
    max_established: 8, max_unknowns: 5};
  const focus = buildFocus(snap, request, BigInt(Date.parse("2026-01-02T00:00:00Z")) * 1000n);
  assert.ok(focus.established.some((item) => item.id === "o"));
  assert.ok(focus.unknowns.some((item) => item.id === "h"));
  assert.equal(focus.next_focus?.id, "h");
  assert.ok(focus.next_focus?.reason.includes("uncertainty=0.70"));
  assert.deepEqual(focus.missing, []);
  const empty = buildFocus(snapshot(), {...request, reference: ""}, 0n);
  assert.deepEqual(empty.missing, ["reference", "established_facts", "open_unknowns"]);
});

test("context renders focus, reactivation, ruled out, actions and truncation", () => {
  const snap = snapshot({
    goals: [reduceEvent(event("goal", {
      id: "goal-1", description: "Find flag", status: "active",
    })).object],
    observations: [
      obs("cred", "credential.access", {confidence: 1.0,
        provenance: {actor: "harness", source: null, event_id: "e", source_event_id: null,
          epistemic_status: "evidence"}}),
      obs("tool-1", "tool.execution", {content: {status: "failed"}}),
      obs("tool-2", "tool.execution", {content: {status: "succeeded"}}),
    ],
    hypotheses: [
      {...reduceEvent(event("hypothesis", {
        id: "blocked", statement: "blocked path", confidence: 0.4, status: "refuted",
        blocked_by: ["missing_credential"],
      })).object, provenance: {actor: "harness", source: null, event_id: "e",
        source_event_id: null, epistemic_status: "evidence"}},
      {...reduceEvent(event("hypothesis", {
        id: "claimed", statement: "agent guess", confidence: 0.4, status: "refuted",
      }, "agent:1")).object},
    ],
  });
  (snap["actions"] as Fields)["a1"] = {
    ...reduceEvent(event("action", {id: "a1", type: "bash", status: "succeeded",
      attributes: {duration_ms: 5}})).object,
  };
  const focus = buildFocus(snap, {reference: "credential", subgoal: null,
    claim_threshold: 0.7, max_established: 8, max_unknowns: 5}, 0n);
  const text = render(snap, {
    max_observations: 20, max_failures: 10, max_ruled_out: 10, max_relations: 20,
    max_chars: 16000, focus_max_chars: 2000, focus_claim_threshold: 0.7,
    focus_enabled: true, retriever_limits: {},
  }, {query: "credential", focus, budget: ["wall_time 50% left"],
    telemetry: ["tokens 10 left"]});
  assert.match(text, /## Focus/);
  assert.match(text, /budget: wall_time 50% left/);
  assert.match(text, /## Run telemetry/);
  assert.match(text, /## Re-opened hypotheses/);
  assert.match(text, /## Unconfirmed negatives/);
  assert.match(text, /2 tool executions omitted; 1 failed/);
  assert.match(text, /1 recorded: 1 succeeded/);
  assert.ok(text.includes("epistemic_status"));
  assert.ok(!text.includes("wevt_"));

  const small = render(snap, {
    max_observations: 20, max_failures: 10, max_ruled_out: 10, max_relations: 20,
    max_chars: 120, focus_max_chars: 80, focus_claim_threshold: 0.7,
    focus_enabled: true, retriever_limits: {},
  }, {query: "credential", focus});
  assert.ok(small.includes("truncated"));
});

test("WorldStore persists events, isolates owners and detects corruption", (t) => {
  const dir = temp(t);
  const paths = {
    db_path: join(dir, "world.db"),
    export_event_path: join(dir, "world.events.jsonl"),
    snapshot_path: join(dir, "world.snapshot.json"),
    snapshot_interval: 200,
  };
  const store = new WorldStore(paths);
  const first = reduceEvent(event("goal", {id: "g", description: "do it"}, "harness", "e1"));
  const appendEvent = (ev: Fields, expected: number | null) =>
    store.append(ev, JSON.stringify(ev), expected);
  const appended = appendEvent(event("goal", {id: "g", description: "do it"}, "harness", "e1"), 0);
  assert.equal(appended["duplicate"], false);
  assert.equal(appended["revision"], 1);
  assert.equal((appended["record"] as Fields)["description"], "do it");
  const dup = appendEvent(event("goal", {id: "g", description: "do it"}, "harness", "e1"), 0);
  assert.equal(dup["duplicate"], true);
  assert.throws(() =>
    appendEvent(event("goal", {id: "g", description: "changed"}, "harness", "e1"), 0),
    /different payload/);
  assert.throws(() =>
    appendEvent(event("goal", {id: "x", description: "x"}, "harness", "e2"), 0),
    /revision conflict/);
  assert.throws(() =>
    appendEvent(event("goal", {id: "g", description: "other"}, "agent:2", "e3"), 1),
    /owner/);
  assert.throws(() =>
    appendEvent({...event("goal", {id: "g", description: "x"}, "agent:2", "e4"), op: "remove"}, 1),
    /owner/);
  const store2 = new WorldStore(paths);
  assert.equal(store2.revision(), 1);
  assert.equal((store2.snapshot()["goals"] as Fields)["g"] !== undefined, true);
  assert.equal(store2.events(null, null).length, 1);
  assert.equal(store2.sequencedEvents(null, null)[0]?.[0], 1);
  assert.equal(store2.replay()["revision"], 1);
  const exported = store2.exportData();
  assert.match(exported["events_text"], /"kind":"goal"/);
  assert.ok(JSON.parse(exported["snapshot_text"])["goals"]["g"]);
  assert.equal(store2.integrity()["ok"], true); // absent exports are not checks
  writeFileSync(paths.export_event_path, exported["events_text"]);
  writeFileSync(paths.snapshot_path, exported["snapshot_text"]);
  assert.equal(store2.integrity()["ok"], true, JSON.stringify(store2.integrity()));
  writeFileSync(paths.snapshot_path, "{broken");
  assert.ok((store2.integrity()["issues"] as string[]).includes("snapshot_corrupt"));
  store2.compact();
  store2.close();
  store.close();
  const db = new DatabaseSync(paths.db_path, {readOnly: true});
  assert.equal((db.prepare("SELECT COUNT(*) AS c FROM world_events").get() as {c: number}).c, 1);
  db.close();
  assert.equal(first.kind, "goal");
  assert.ok(readFileSync(paths.db_path).length > 0);
});

test("WorldStore replays and exports an event stream with removes", (t) => {
  const dir = temp(t);
  const paths = {
    db_path: join(dir, "world.db"),
    export_event_path: join(dir, "world.events.jsonl"),
    snapshot_path: join(dir, "world.snapshot.json"),
    snapshot_interval: 200,
  };
  const store = new WorldStore(paths);
  for (const [kind, object, op] of [
    ["entity", {id: "a", type: "host"}, "upsert"],
    ["entity", {id: "b", type: "host"}, "upsert"],
    ["entity", {id: "a", type: "host"}, "remove"],
  ] as const) {
    const ev = {...event(kind, object, "harness", `id-${Math.random()}`), op};
    store.append(ev, JSON.stringify(ev), null);
  }
  const replayed = store.replay();
  assert.deepEqual(Object.keys(replayed["entities"] as Fields), ["b"]);
  assert.equal(replayed["revision"], 3);
  writeFileSync(paths.export_event_path, store.exportData()["events_text"]);
  writeFileSync(paths.snapshot_path, store.exportData()["snapshot_text"]);
  assert.equal(store.integrity()["ok"], true);
  store.close();
});

test("context renders every collection, truncated focus and budget limits", () => {
  const snap: Snapshot = {
    schema_version: "harness/world/v1",
    revision: 7,
    goals: {},
    entities: {},
    relations: {},
    observations: {},
    artifacts: {},
    capabilities: {},
    hypotheses: {},
    actions: {},
    constraints: {},
    failures: {},
  };
  const add = (collection: string, kind: string, object: Fields, actor = "harness") => {
    const record = reduceEvent(event(kind, object, actor)).object;
    (snap[collection] as Fields)[String(object["id"])] = record;
  };
  add("entities", "entity", {id: "host-1", type: "host", attributes: {ip: "10.0.0.1"}});
  add("relations", "relation", {id: "rel-1", source: "host-1", target: "host-2", type: "connects",
    attributes: {port: 443}});
  add("capabilities", "capability", {id: "cap-1", type: "network.access", subject: "a",
    scope: "10.0.0.0/24", attributes: {}});
  add("artifacts", "artifact", {id: "art-1", type: "file", uri: "file://x", attributes: {size: 1}});
  add("constraints", "constraint", {id: "con-1", type: "rule", description: "no brute force",
    status: "active", scope: "target", attributes: {}});
  add("failures", "failure", {id: "fail-1", type: "tool", message: "timeout",
    action_id: "a1", recoverable: true, attributes: {}});
  add("hypotheses", "hypothesis", {id: "hyp-open", statement: "open lead", confidence: 0.4,
    status: "open", attributes: {}});
  add("actions", "action", {id: "act-1", type: "bash", status: "failed", target: "10.0.0.1",
    attributes: {duration_ms: 9}});
  add("actions", "action", {id: "act-2", type: "bash", status: "running", target: null,
    attributes: {}});
  add("observations", "observation", {id: "obs-1", type: "web.endpoint", content: {url: "/admin"},
    confidence: 0.8, source: "scanner"});
  add("observations", "observation", {id: "obs-2", type: "custom", content: {},
    confidence: null, source: null});
  add("observations", "observation", {id: "obs-claim", type: "note", content: {summary: "lead"},
    confidence: 0.9}, "agent:1");
  add("observations", "observation", {id: "obs-low", type: "note", content: {summary: "low"},
    confidence: 0.1}, "agent:1");
  add("observations", "observation", {id: "obs-expired", type: "note", content: {summary: "old"},
    expires_at: "2020-01-01T00:00:00Z"}, "harness");
  const config = {
    max_observations: 20, max_failures: 10, max_ruled_out: 1, max_relations: 20,
    max_chars: 16000, focus_max_chars: 2000, focus_claim_threshold: 0.7,
    focus_enabled: true, retriever_limits: {},
  };
  const focus = buildFocus(snap, {
    reference: "host agent", subgoal: "check web", claim_threshold: 0.7,
    max_established: 8, max_unknowns: 5,
  }, 0n);
  const full = render(snap, config, {query: "host admin", focus,
    budget: [], telemetry: []});
  for (const heading of ["## Goals", "## Entities", "## Capabilities", "## Open hypotheses",
    "## Artifacts", "## Observations", "## Actions", "## Constraints", "## Failures",
    "## Relations"]) {
    assert.ok(full.includes(heading), heading);
  }
  assert.ok(full.includes("web.endpoint"));
  assert.ok(full.includes("2 recorded: 1 failed, 1 running"));
  assert.ok(full.includes("hyp-open"));
  assert.ok(full.includes("fail-1"));
  assert.ok(full.includes("con-1"));
  assert.ok(full.includes("rel-1"));
  assert.ok(full.includes("act-1"));
  assert.ok(full.includes("act-2"));
  assert.ok(full.includes("art-1"));
  assert.ok(full.includes("cap-1"));
  assert.ok(full.includes("host-1"));
  assert.ok(full.includes("obs-1"));
  assert.ok(full.includes("obs-2"));
  assert.ok(!full.includes("obs-expired"));

  const trimmed = render(snap, {...config, max_chars: 200, focus_max_chars: 120},
    {query: "host", focus});
  assert.ok(trimmed.includes("truncated"));
  assert.ok(trimmed.includes("…") || trimmed.includes("[context truncated"));

  const noFocus = render(snap, {...config, focus_enabled: false}, {focus});
  assert.ok(!noFocus.includes("## Focus"));
  const longObs = render(snapshot({observations: [obs("long", "note", {
    content: {text: "x".repeat(20000)},
  })]}), {...config, max_chars: 500}, {});
  assert.ok(longObs.includes("truncated"));
});

test("retrieval handles default goal queries, expiry and empty snapshots", () => {
  const snap = snapshot({
    goals: [
      {...reduceEvent(event("goal", {id: "active", description: "reach admin"})).object,
        status: "active", priority: 0.9},
      {...reduceEvent(event("goal", {id: "pending", description: "later"})).object,
        status: "pending", priority: 0.2},
      {...reduceEvent(event("goal", {id: "done", description: "done"})).object,
        status: "completed"},
    ],
    observations: [
      obs("valid", "note", {content: {summary: "admin panel"}}),
      obs("expired", "note", {expires_at: "2020-01-01T00:00:00Z"}),
    ],
  });
  const now = BigInt(Date.parse("2026-01-02T00:00:00Z")) * 1000n;
  const ranked = retrieve(snap, null, {goals: 1, observations: 1}, now);
  assert.deepEqual(ranked["goals"], ["active"]);
  assert.deepEqual(ranked["observations"], ["valid"]);
  const empty = retrieve(snapshot(), "anything", {}, 0n);
  assert.deepEqual(empty["goals"], []);
  assert.equal(empty["observations"]?.length, 0);
});

test("focus handles claims, superseding records and validity windows", () => {
  const base = reduceEvent(event("observation", {
    id: "obs-1", type: "note", content: {summary: "admin"}, confidence: 0.9,
  })).object;
  const superseding = {
    ...reduceEvent(event("observation", {
      id: "obs-2", type: "note", content: {summary: "admin newer"}, confidence: 0.6,
    }, "harness")).object,
    provenance: {actor: "harness", source: null, event_id: "e", source_event_id: null,
      epistemic_status: "evidence"},
    supersedes: ["obs-1"],
  };
  const lowClaim = {
    ...reduceEvent(event("observation", {
      id: "obs-claim", type: "note", content: {summary: "admin claim"}, confidence: 0.2,
    }, "agent:1")).object,
  };
  const expired = {...obs("obs-exp", "note", {confidence: 0.9}),
    expires_at: "2020-01-01T00:00:00Z"};
  const snap = snapshot({observations: [base, superseding, lowClaim, expired]});
  const focus = buildFocus(snap, {
    reference: "admin", subgoal: "panel", claim_threshold: 0.7,
    max_established: 8, max_unknowns: 5,
  }, BigInt(Date.parse("2026-01-02T00:00:00Z")) * 1000n);
  const ids = focus.established.map((item) => item.id);
  assert.ok(ids.includes("obs-2"));
  assert.ok(!ids.includes("obs-claim"));
  assert.ok(!ids.includes("obs-1"));
  assert.ok(!ids.includes("obs-exp"));
  const unknownIds = focus.unknowns.map((item) => item.id);
  assert.ok(unknownIds.includes("obs-claim"));
  assert.equal(focus.unknowns.find((item) => item.id === "obs-claim")?.reason, "unverified lead");
});

test("util instant parsing, validity and canonical JSON edge cases", async () => {
  assert.equal(estimateTokens(""), 0);
  assert.equal(estimateTokens("abcd"), 1);
  assert.equal(estimateTokens("abcde"), 2);
  const util = await import("../../src/harness/world/util.mts");
  assert.equal(util.cpLength("😀a"), 2);
  assert.equal(util.cpSlice("😀abc", 2), "😀a");
  assert.equal(util.cpSliceEnd("abc", 2), "bc");
  assert.equal(util.cpSliceEnd("abc", 0), "");
  assert.equal(util.collapseWhitespace(" a \n b "), "a b");
  assert.equal(util.isAgentActor("agent"), true);
  assert.equal(util.isAgentActor("agent:1"), true);
  assert.equal(util.isAgentActor("harness"), false);
  assert.equal(util.instantMicros("2026-01-01T00:00:00Z"), 1767225600000000n);
  assert.equal(util.instantMicros("not-a-date"), 0n);
  assert.equal(util.instantMicros("2026-01-01T02:00:00+02:00"), 1767225600000000n);
  assert.equal(util.isValidAt({valid_from: "2026-01-01T00:00:00Z",
    expires_at: "2026-01-02T00:00:00Z"}, 1767225600000000n), true);
  assert.equal(util.isValidAt({valid_from: "2026-01-02T00:00:00Z"}, 1767225600000000n), false);
  assert.equal(util.canonicalJson({b: true, a: [1, null, "x"]}), '{"a":[1,null,"x"],"b":true}');
  assert.equal(util.canonicalJson(undefined), "null");
  assert.equal(util.canonicalJson(1.5), "1.5");
  assert.equal(util.canonicalJson("x"), '"x"');
  assert.equal(util.canonicalJson(Number.NaN), "null");
  assert.equal(util.canonicalJson([undefined]), "[null]");
});

test("focus block truncation and event export corruption are reported", (t) => {
  const item = {
    id: "obs-1", kind: "observation", type: "note", label: "x".repeat(300),
    epistemic_status: "evidence", scope: null, confidence: 0.9, score: 1, reason: "",
  };
  const focus = {
    reference: "r".repeat(400), subgoal: "s".repeat(300),
    established: [item, {...item, id: "obs-2"}],
    unknowns: [item], next_focus: item, missing: ["open_unknowns"],
  };
  const text = render(snapshot({observations: [obs("obs-1")]}), {
    max_observations: 20, max_failures: 10, max_ruled_out: 10, max_relations: 20,
    max_chars: 16000, focus_max_chars: 120, focus_claim_threshold: 0.7,
    focus_enabled: true, retriever_limits: {},
  }, {focus, budget: ["b".repeat(300)], telemetry: ["t".repeat(300)]});
  assert.ok(text.includes("[focus truncated to character budget]"));

  const dir = temp(t);
  const paths = {
    db_path: join(dir, "world.db"),
    export_event_path: join(dir, "world.events.jsonl"),
    snapshot_path: join(dir, "world.snapshot.json"),
    snapshot_interval: 200,
  };
  const store = new WorldStore(paths);
  const ev = event("goal", {id: "g", description: "do it"}, "harness", "e1");
  store.append(ev, JSON.stringify(ev), 0);
  const exported = store.exportData();
  writeFileSync(paths.snapshot_path, exported["snapshot_text"]);
  writeFileSync(paths.export_event_path, "not-json\n");
  const broken = store.integrity()["issues"] as string[];
  assert.ok(broken.includes("event_export_corrupt"), JSON.stringify(broken));
  writeFileSync(paths.export_event_path, JSON.stringify({...ev, object: {id: "g", description: "different"}}) + "\n");
  const mismatch = store.integrity()["issues"] as string[];
  assert.ok(mismatch.includes("event_export_mismatch"), JSON.stringify(mismatch));
  store.close();
});

test("focus labels every record kind and ranks open unknowns", () => {
  const snap: Snapshot = {
    schema_version: "harness/world/v1", revision: 1, goals: {}, entities: {}, relations: {},
    observations: {}, artifacts: {}, capabilities: {}, hypotheses: {}, actions: {},
    constraints: {}, failures: {},
  };
  const add = (collection: string, kind: string, object: Fields, actor = "harness") => {
    (snap[collection] as Fields)[String(object["id"])] =
      reduceEvent(event(kind, object, actor)).object;
  };
  add("entities", "entity", {id: "e1", type: "host", attributes: {}});
  add("relations", "relation", {id: "r1", source: "a", target: "b", type: "link", attributes: {}});
  add("artifacts", "artifact", {id: "a1", type: "file", uri: "u"});
  add("capabilities", "capability", {id: "c1", type: "cap", scope: "s"});
  add("constraints", "constraint", {id: "k1", type: "rule", description: "no brute", status: "active"});
  add("failures", "failure", {id: "f1", type: "tool", message: "failed", status: "ignored"});
  add("hypotheses", "hypothesis", {id: "h1", statement: "maybe", confidence: 0.5,
    status: "open"});
  add("hypotheses", "hypothesis", {id: "h2", statement: "closed", confidence: 0.5,
    status: "refuted"});
  const focus = buildFocus(snap, {
    reference: "", subgoal: null, claim_threshold: 0.7, max_established: 20,
    max_unknowns: 20,
  }, 0n);
  assert.ok(focus.established.some((i) => i.kind === "entity" && i.label.includes("host")));
  assert.ok(focus.established.some((i) => i.kind === "relation" && i.label.includes("a->b")));
  assert.ok(focus.established.some((i) => i.kind === "artifact" && i.label.includes("uri=u")));
  assert.ok(focus.established.some((i) => i.kind === "capability" && i.label.includes("scope=s")));
  assert.ok(focus.unknowns.some((i) => i.kind === "constraint" && i.reason === "blocking constraint"));
  assert.ok(focus.unknowns.some((i) => i.kind === "failure" && i.reason === "failed attempt"));
  assert.ok(focus.unknowns.some((i) => i.kind === "hypothesis" && i.id === "h1"));
  assert.ok(!focus.unknowns.some((i) => i.id === "h2"));
  assert.ok(focus.missing.includes("reference"));
});

test("context renders evidence-backed ruled out and paginated store events", (t) => {
  const snap = snapshot({
    hypotheses: [
      {...reduceEvent(event("hypothesis", {
        id: "r1", statement: "dead path", confidence: 0.7, status: "refuted",
        observed_at: "2026-01-01T00:00:00Z",
      })).object, provenance: {actor: "harness", source: null, event_id: "e",
        source_event_id: null, epistemic_status: "evidence"}},
      {...reduceEvent(event("hypothesis", {
        id: "r2", statement: "other dead", confidence: 0.6, status: "superseded",
        observed_at: "2026-01-02T00:00:00Z",
      })).object, provenance: {actor: "harness", source: null, event_id: "e",
        source_event_id: null, epistemic_status: "verified"}},
    ],
  });
  const text = render(snap, {
    max_observations: 20, max_failures: 10, max_ruled_out: 1, max_relations: 20,
    max_chars: 16000, focus_max_chars: 2000, focus_claim_threshold: 0.7,
    focus_enabled: true, retriever_limits: {},
  }, {});
  const ruled = text.split("## Ruled out", 2)[1] ?? "";
  assert.ok(ruled.includes("r2"));
  assert.ok(!ruled.includes("r1"));
  assert.match(ruled, /1 more ruled-out hypotheses omitted/);

  const dir = temp(t);
  const paths = {
    db_path: join(dir, "world.db"), export_event_path: join(dir, "world.events.jsonl"),
    snapshot_path: join(dir, "world.snapshot.json"), snapshot_interval: 200,
  };
  const store = new WorldStore(paths);
  for (const id of ["e1", "e2", "e3"]) {
    const ev = event("goal", {id: "g-" + id, description: id}, "harness", id);
    store.append(ev, JSON.stringify(ev), null);
  }
  assert.deepEqual(
    store.sequencedEvents(2, 1).map(([sequence]) => sequence),
    [2, 3],
  );
  assert.equal(store.events(1, 2).length, 1);
  store.close();
});

test("lossless JSON codec preserves integers beyond the JS safe range", () => {
  const text = '{"a":9007199254740993,"neg":-9007199254740993,"f":1.5,"s":"9007199254740993"}';
  const parsed = parseJsonLossless(text);
  assert.equal(stringifyJsonLossless(parsed), text);
  assert.equal(typeof (parsed as Fields)["a"], "object");
  assert.deepEqual(parseJsonLossless('{"x":[1,9007199254740993,true,null]}'), {
    x: [1, parseJsonLossless("9007199254740993"), true, null],
  });
  const prototype = parseJsonLossless('{"__proto__":{"polluted":true},"safe":1}') as Fields;
  assert.equal((Object.prototype as {polluted?: unknown}).polluted, undefined);
  assert.equal(Object.hasOwn(prototype, "__proto__"), true);
  assert.equal(stringifyJsonLossless(prototype), '{"__proto__":{"polluted":true},"safe":1}');
});

test("world store keeps large integers and reports actual event count", (t) => {
  const dir = temp(t);
  const paths = {
    db_path: join(dir, "world.db"), export_event_path: join(dir, "world.events.jsonl"),
    snapshot_path: join(dir, "world.snapshot.json"), snapshot_interval: 200,
  };
  const store = new WorldStore(paths);
  const payload = '{"schema_version":"harness/world/v1","id":"big","ts":"2026-01-01T00:00:00Z",' +
    '"kind":"entity","op":"upsert","object":{"id":"e1","type":"host","attributes":' +
    '{"big":9007199254740993,"neg":-9007199254740993,"items":[9007199254740993]}},' +
    '"actor":"harness","source_event_id":null}';
  const bigEvent = parseJsonLossless(payload) as Fields;
  store.append(bigEvent, payload, null);
  const snap = store.snapshot();
  assert.ok(stringifyJsonLossless(snap).includes("9007199254740993"));
  assert.ok(stringifyJsonLossless(snap).includes("-9007199254740993"));
  assert.equal(stringifyJsonLossless(store.replay()), stringifyJsonLossless(snap));
  const exported = store.exportData();
  assert.ok(exported.events_text.includes("9007199254740993"));
  assert.ok(exported.snapshot_text.includes("9007199254740993"));
  assert.equal(store.integrity()["ok"], true);
  const db = new DatabaseSync(paths.db_path);
  db.exec("UPDATE world_meta SET value='7' WHERE key='revision'");
  db.close();
  const report = store.integrity();
  assert.equal(report["event_count"], 1);
  assert.equal(report["ok"], false);
  assert.ok((report["issues"] as string[]).includes("event_replay_mismatch"));
  store.close();

  const arrayDir = temp(t);
  const arrayPaths = {
    db_path: join(arrayDir, "world.db"),
    export_event_path: join(arrayDir, "world.events.jsonl"),
    snapshot_path: join(arrayDir, "world.snapshot.json"),
    snapshot_interval: 500,
  };
  const arrayStore = new WorldStore(arrayPaths);
  const arrayEventData = event("entity", {
    id: "arr", type: "host", attributes: {items: [1, 2]},
  }, "harness", "arr-e1");
  arrayStore.append(
    arrayEventData,
    stringifyJsonLossless(arrayEventData),
    null,
  );
  arrayStore.flushExports();
  const exportedSnapshot = JSON.parse(readFileSync(arrayPaths.snapshot_path, "utf8")) as Fields;
  ((exportedSnapshot["entities"] as Fields)["arr"] as Fields)["attributes"] =
    {items: [1]};
  writeFileSync(arrayPaths.snapshot_path, stringifyJsonLossless(exportedSnapshot));
  const arrayReport = arrayStore.integrity();
  assert.ok((arrayReport["issues"] as string[]).includes("snapshot_mismatch"));
  arrayStore.close();
});

test("reducer normalizes every kind and trust actor branch", () => {
  const kinds = ["entity", "relation", "observation", "artifact", "capability",
    "hypothesis", "goal", "action", "constraint", "failure"];
  for (const kind of kinds) {
    const reduced = reduceEvent(event(kind, {id: "x"}, "harness"));
    assert.equal(reduced.kind, kind);
    assert.equal(reduced.object["id"], "x");
  }
  const actors: Array<[string, string, string]> = [
    ["agent:test", "verified", "claim"],
    ["agent", "evidence", "claim"],
    ["benchmark:arena", "claim", "evidence"],
    ["grader", "claim", "evidence"],
    ["verifier", "claim", "evidence"],
    ["harness", "verified", "verified"],
    ["harness", "evidence", "evidence"],
    ["harness", "claim", "unclassified"],
    ["outsider", "verified", "unclassified"],
  ];
  for (const [actor, declared, expected] of actors) {
    const reduced = reduceEvent(event("entity", {
      id: "e", type: "host", provenance: {epistemic_status: declared},
    }, actor));
    assert.equal((reduced.object["provenance"] as Fields)["epistemic_status"], expected,
      `${actor}:${declared}`);
  }
  const removed = reduceEvent({
    ...event("entity", {id: "e", type: "host"}), op: "remove",
  });
  assert.deepEqual(removed.object, {id: "e"});
  const sourced = reduceEvent({
    ...event("entity", {id: "e", type: "host"}), source_event_id: "src",
  });
  assert.equal((sourced.object["provenance"] as Fields)["source_event_id"], "src");
  assert.throws(() => reduceEvent({...event("entity", {id: "e"}), kind: "bogus"}), /unknown world/);
  assert.throws(() => reduceEvent({...event("entity", {id: "e"}), object: null}), /object\.id/);
  assert.throws(() => reduceEvent({...event("entity", {id: 3})}), /object\.id/);
});

test("world store error branches and integrity mismatches", (t) => {
  const dir = temp(t);
  const paths = {
    db_path: join(dir, "world.db"), export_event_path: join(dir, "world.events.jsonl"),
    snapshot_path: join(dir, "world.snapshot.json"), snapshot_interval: 1,
  };
  const store = new WorldStore(paths);
  const first = event("entity", {id: "e1", type: "host"}, "agent:one", "ev1");
  const payload = JSON.stringify(first);
  store.append(first, payload, null);
  assert.equal((store.append(first, payload, null) as Fields)["duplicate"], true);
  assert.throws(() => store.append(first, payload + " ", null), /different payload/);
  assert.throws(() => store.append(event("entity", {id: "e2", type: "host"}, "harness", "ev2"),
    JSON.stringify(event("entity", {id: "e2", type: "host"}, "harness", "ev2")), 0),
  /world revision conflict/);
  const second = event("entity", {id: "e1", type: "other"}, "agent:two", "ev2");
  assert.throws(() => store.append(second, JSON.stringify(second), null), /only the owner/);
  assert.throws(
    () => store.append({...first, id: "ev4", object: {}}, JSON.stringify(first), null),
    /object\.id/,
  );
  const remove = {...event("entity", {id: "e1"}, "harness", "ev3"), op: "remove"};
  store.append(remove, JSON.stringify(remove), null);
  assert.equal(Object.keys((store.snapshot() as Fields)["entities"] as Fields).length, 0);
  assert.equal(store.events(1, 0).length, 1);
  assert.equal(store.sequencedEvents(1, 0).length, 1);
  writeFileSync(paths.snapshot_path, "{bad");
  writeFileSync(paths.export_event_path, "{bad\n");
  const broken = store.integrity();
  assert.equal(broken["ok"], false);
  assert.ok((broken["issues"] as string[]).includes("snapshot_corrupt"));
  assert.ok((broken["issues"] as string[]).includes("event_export_corrupt"));
  writeFileSync(paths.snapshot_path, "{}");
  writeFileSync(
    paths.export_event_path,
    JSON.stringify(event("goal", {id: "other-goal", description: "x"}, "harness", "other")) + "\n",
  );
  const mismatch = store.integrity();
  assert.ok((mismatch["issues"] as string[]).includes("snapshot_mismatch"));
  assert.ok((mismatch["issues"] as string[]).includes("event_export_mismatch"));
  store.close();
  const reopened = new WorldStore(paths);
  assert.equal(reopened.revision(), 2);
  reopened.close();
});

test("context configure applies token budgets and rejects invalid budgets", () => {
  const base = {
    max_observations: 20, max_failures: 10, max_ruled_out: 10, max_relations: 20,
    max_chars: 16000, focus_max_chars: 2000, focus_claim_threshold: 0.7,
    focus_enabled: true, retriever_limits: {},
  };
  const untouched = configureContext({...base, token_budget: null});
  assert.equal(untouched.focus_max_chars, 2000);
  assert.equal(untouched.max_chars, 16000);
  const omitted = configureContext(base);
  assert.equal(omitted.max_chars, 16000);
  const limited = configureContext({...base, token_budget: 100});
  assert.equal(limited.focus_max_chars, 100);
  assert.equal(limited.max_chars, 300);
  assert.throws(() => configureContext({...base, token_budget: 0}), /positive number of tokens/);
});

test("WorldStore flushes exports, backs up and imports legacy JSONL", (t) => {
  const root = temp(t);
  const paths = {
    db_path: join(root, "world.db"),
    export_event_path: join(root, "world.events.jsonl"),
    snapshot_path: join(root, "world.snapshot.json"),
    snapshot_interval: 500,
  };
  const store = new WorldStore(paths);
  t.after(() => store.close());
  const first = event("goal", {id: "goal-1", description: "durable"});
  store.append(first, stringifyJsonLossless(first), null);
  store.flushExports();
  assert.equal(existsSync(paths.export_event_path), true);
  assert.equal(existsSync(paths.snapshot_path), true);
  assert.equal(JSON.parse(readFileSync(paths.snapshot_path, "utf8"))["revision"], 1);
  assert.equal(existsSync(paths.export_event_path + ".tmp"), false);

  const backupPath = join(root, "backup", "world.db");
  store.backup(backupPath);
  assert.equal(existsSync(backupPath), true);
  const backupStore = new WorldStore({
    db_path: backupPath,
    export_event_path: join(root, "backup", "world.events.jsonl"),
    snapshot_path: join(root, "backup", "world.snapshot.json"),
    snapshot_interval: 500,
  });
  t.after(() => backupStore.close());
  assert.equal(backupStore.revision(), 1);
  assert.equal(backupStore.integrity()["ok"], true);
  assert.throws(() => store.backup(backupPath), /backup destination is in use/);
  backupStore.close();
  store.backup(backupPath);
  const restoredBackup = new WorldStore({
    db_path: backupPath,
    export_event_path: join(root, "backup", "world.events.jsonl"),
    snapshot_path: join(root, "backup", "world.snapshot.json"),
    snapshot_interval: 500,
  });
  t.after(() => restoredBackup.close());
  assert.equal(restoredBackup.revision(), 1);
  assert.equal(restoredBackup.integrity()["ok"], true);
  assert.throws(() => store.backup(paths.db_path), /must not overwrite/);
  assert.throws(() => store.backup(paths.snapshot_path), /must not overwrite/);
  assert.throws(() => store.backup(paths.export_event_path), /must not overwrite/);
  assert.throws(() => store.backup(paths.db_path + "-wal"), /must not overwrite/);

  const legacyDir = join(root, "legacy");
  mkdirSync(legacyDir);
  const legacyExport = join(legacyDir, "world.events.jsonl");
  const legacyEvent = event("goal", {id: "legacy-goal", description: "legacy"}, "harness", "wevt-1");
  const defaultsOnly = {kind: "observation", object: {id: "legacy-obs", type: "note", content: {}}};
  writeFileSync(
    legacyExport,
    stringifyJsonLossless(legacyEvent) + "\n\n" + stringifyJsonLossless(defaultsOnly) + "\n",
  );
  const legacyStore = new WorldStore({
    db_path: join(legacyDir, "world.db"),
    export_event_path: legacyExport,
    snapshot_path: join(legacyDir, "world.snapshot.json"),
    snapshot_interval: 500,
  });
  t.after(() => legacyStore.close());
  assert.equal(legacyStore.importLegacy(), null);
  assert.equal(legacyStore.revision(), 2);
  const legacySnap = legacyStore.snapshot();
  assert.equal((legacySnap["goals"] as Fields)["legacy-goal"] !== undefined, true);
  assert.equal((legacySnap["observations"] as Fields)["legacy-obs"] !== undefined, true);
  assert.equal(legacyStore.importLegacy(), null);
  assert.equal(legacyStore.revision(), 2);

  const missingExport = join(root, "missing");
  mkdirSync(missingExport);
  const emptyStore = new WorldStore({
    db_path: join(missingExport, "world.db"),
    export_event_path: join(missingExport, "world.events.jsonl"),
    snapshot_path: join(missingExport, "world.snapshot.json"),
    snapshot_interval: 500,
  });
  t.after(() => emptyStore.close());
  assert.equal(emptyStore.importLegacy(), null);
  assert.equal(emptyStore.revision(), 0);
});

test("WorldStore importLegacy accepts every valid kind and remove events", (t) => {
  const root = temp(t);
  const exportPath = join(root, "world.events.jsonl");
  const records: Array<[string, Fields]> = [
    ["entity", {id: "e", type: "host", attributes: {}}],
    ["relation", {id: "r", source: "e", target: "e2", type: "link", attributes: {}}],
    ["observation", {id: "o", type: "note", content: {}, confidence: 0.5, source: "s"}],
    ["artifact", {id: "a", type: "file", uri: "file://x", attributes: {}}],
    ["capability", {id: "c", type: "cap", subject: "s", scope: "x", attributes: {}}],
    ["hypothesis", {id: "h", statement: "s", confidence: 0.5, status: "open",
      blocked_by: ["target_scope"], attributes: {}}],
    ["goal", {id: "g", description: "d", status: "active", priority: 0.5,
      parent_id: null, attributes: {}}],
    ["action", {id: "act", type: "bash", status: "running", target: null, attributes: {}}],
    ["constraint", {id: "k", type: "rule", description: "d", status: "active",
      scope: null, attributes: {}}],
    ["failure", {id: "f", type: "tool", message: "m", action_id: null,
      recoverable: false, attributes: {}}],
  ];
  const lines = records.map(([kind, object], index) =>
    stringifyJsonLossless(event(kind, object, "harness", `evt-${index}`))
  );
  lines.push(stringifyJsonLossless({
    ...event("goal", {id: "g"}, "harness", "evt-remove"), op: "remove",
  }));
  writeFileSync(exportPath, lines.join("\n") + "\n");
  const store = new WorldStore({
    db_path: join(root, "world.db"),
    export_event_path: exportPath,
    snapshot_path: join(root, "world.snapshot.json"),
    snapshot_interval: 500,
  });
  t.after(() => store.close());
  assert.equal(store.importLegacy(), null);
  assert.equal(store.revision(), 11);
  const snapshot = store.snapshot();
  assert.equal(Object.keys(snapshot["goals"] as Fields).length, 0);
  assert.equal(Object.keys(snapshot["failures"] as Fields).length, 1);
  assert.equal(store.integrity()["ok"], true);
});

test("WorldStore rejects invalid append timestamps and invalid UTF-8 legacy files", (t) => {
  const root = temp(t);
  const paths = {
    db_path: join(root, "world.db"),
    export_event_path: join(root, "world.events.jsonl"),
    snapshot_path: join(root, "world.snapshot.json"),
    snapshot_interval: 500,
  };
  const store = new WorldStore(paths);
  t.after(() => store.close());
  const badTimestamp = {
    ...event("goal", {id: "g", description: "x"}, "harness", "e-bad-ts"),
    ts: "not-a-timestamp",
  };
  assert.throws(
    () => store.append(badTimestamp, stringifyJsonLossless(badTimestamp), null),
    /timestamp is invalid/,
  );
  assert.equal(store.revision(), 0);

  const badDir = temp(t);
  const badExport = join(badDir, "world.events.jsonl");
  writeFileSync(badExport, Buffer.from([0xff, 0xfe, 0xfd]));
  const badStore = new WorldStore({
    db_path: join(badDir, "world.db"),
    export_event_path: badExport,
    snapshot_path: join(badDir, "world.snapshot.json"),
    snapshot_interval: 500,
  });
  t.after(() => badStore.close());
  assert.throws(() => badStore.importLegacy(), /invalid legacy world event/);
  assert.equal(badStore.revision(), 0);

  const blocker = join(root, "blocker");
  writeFileSync(blocker, "x");
  assert.throws(() => store.backup(""), /backup destination is required/);
  assert.throws(
    () => store.backup(join(blocker, "world.db")),
    (error: unknown) => error instanceof Error && error.name === "FileExistsError",
  );
  const dirExportDir = temp(t);
  const dirExport = join(dirExportDir, "world.events.jsonl");
  mkdirSync(dirExport);
  const dirStore = new WorldStore({
    db_path: join(dirExportDir, "world.db"),
    export_event_path: dirExport,
    snapshot_path: join(dirExportDir, "world.snapshot.json"),
    snapshot_interval: 500,
  });
  t.after(() => dirStore.close());
  assert.throws(
    () => dirStore.importLegacy(),
    (error: unknown) => error instanceof Error && error.name === "IsADirectoryError",
  );
  assert.throws(
    () => dirStore.flushExports(),
    (error: unknown) => error instanceof Error && error.name === "IsADirectoryError",
  );
  const readonlyDir = join(root, "readonly");
  mkdirSync(readonlyDir, {mode: 0o500});
  t.after(() => {
    try { chmodSync(readonlyDir, 0o700); } catch { /* cleanup */ }
  });
  assert.throws(
    () => store.backup(join(readonlyDir, "world.db")),
    (error: unknown) => error instanceof Error && error.name === "OSError",
  );
});

test("WorldStore importLegacy rejects malformed events before appending", (t) => {
  const badPayloads: unknown[] = [
    "not-json",
    "[]",
    {...event("entity", {id: "x", type: "host"}), schema_version: "bad"},
    {...event("unknown-kind", {id: "x"}), kind: "unknown"},
    {...event("entity", {id: "x", type: "host"}), op: "bad"},
    {...event("entity", {id: "x", type: "host"}), id: 7},
    {...event("entity", {id: "x", type: "host"}), ts: 7},
    {...event("entity", {id: "x", type: "host"}), actor: 7},
    {...event("entity", {id: "x", type: "host"}), source_event_id: 7},
    {...event("entity", {id: "x", type: "host"}), object: null},
    {...event("goal", {description: "missing id"}), id: "wevt-no-id"},
    {...event("entity", {id: "x", type: "host"}), ts: "not-a-timestamp"},
    {...event("entity", {id: "x", type: "host", observed_at: "2026-01-01T00:00:00"})},
    {...event("entity", {id: "x", type: "host", expires_at: "2026-01-01T00:00:00Z",
      valid_from: "2026-01-02T00:00:00Z"})},
    {...event("entity", {id: "x", type: "host", supersedes: ["a", "a"]})},
    {...event("entity", {id: "x", type: ""})},
    {...event("goal", {id: "x", description: ""})},
    {...event("goal", {id: "x", description: "ok", status: "bogus"})},
    {...event("goal", {id: "x", description: "ok", priority: 2})},
    {...event("observation", {id: "x", type: "note", content: {}, confidence: 2})},
    {...event("hypothesis", {id: "x", statement: "s", confidence: 0.5,
      blocked_by: ["bogus"]})},
    {...event("hypothesis", {id: "x", statement: "s"})},
    {...event("failure", {id: "x", type: "tool", message: "m", recoverable: "yes"})},
    {...event("entity", {id: "x", type: "host", provenance: {source: 7}})},
    {...event("relation", {id: "x", type: "link"})},
    {...event("relation", {id: "x", source: "a", target: "b", type: ""})},
    {...event("artifact", {id: "x", type: ""})},
    {...event("artifact", {id: "x", type: "file", uri: 7})},
    {...event("capability", {id: "x", type: ""})},
    {...event("capability", {id: "x", type: "cap", subject: 7})},
    {...event("capability", {id: "x", type: "cap", scope: 7})},
    {...event("goal", {id: "x", description: "d", parent_id: 7})},
    {...event("action", {id: "x", type: ""})},
    {...event("action", {id: "x", type: "bash", status: "bad"})},
    {...event("action", {id: "x", type: "bash", target: 7})},
    {...event("constraint", {id: "x", type: ""})},
    {...event("constraint", {id: "x", type: "rule", description: ""})},
    {...event("constraint", {id: "x", type: "rule", description: "d", status: "bad"})},
    {...event("constraint", {id: "x", type: "rule", description: "d", scope: 7})},
    {...event("failure", {id: "x", type: "tool", message: "m", action_id: 7})},
    {...event("hypothesis", {id: "x", statement: "", confidence: 0.5})},
    {...event("hypothesis", {id: "x", statement: "s", confidence: 0.5, status: "bad"})},
    {...event("hypothesis", {id: "x", statement: "s", confidence: 0.5, blocked_by: "bad"})},
    {...event("observation", {id: "x", type: "note", content: []})},
    {...event("observation", {id: "x", type: "note", content: {}, source: 7})},
  ];
  for (const [index, bad] of badPayloads.entries()) {
    const root = temp(t);
    const exportPath = join(root, "world.events.jsonl");
    const valid = event("goal", {id: "goal-ok", description: "ok"}, "harness", "wevt-ok");
    const badLine = typeof bad === "string" ? bad : stringifyJsonLossless(bad as Fields);
    writeFileSync(exportPath, stringifyJsonLossless(valid) + "\n" + badLine + "\n");
    const store = new WorldStore({
      db_path: join(root, `world-${index}.db`),
      export_event_path: exportPath,
      snapshot_path: join(root, "world.snapshot.json"),
      snapshot_interval: 500,
    });
    t.after(() => store.close());
    assert.throws(() => store.importLegacy(), /invalid legacy world event/);
    assert.equal(store.revision(), 0);
  }
});
