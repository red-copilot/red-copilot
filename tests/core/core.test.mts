import assert from "node:assert/strict";
import {mkdtempSync, rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {DatabaseSync} from "node:sqlite";
import {test} from "node:test";
import {
  EventConflict,
  EventCorruption,
  InvalidEvent,
  TrustViolation,
  canonicalJson,
  contentHashForPayload,
  normalizeNewEvent,
  recordHash,
  trustTier,
} from "../../src/harness/core/events.mts";
import type {NewEvent} from "../../src/harness/core/events.mts";
import {
  Effects,
  InvalidTransition,
  intentDigest,
} from "../../src/harness/core/effect.mts";
import {EventLog} from "../../src/harness/core/log.mts";
import {
  VerdictAuthority,
  VerdictStatus,
} from "../../src/harness/core/evidence.mts";
import {stopDecision} from "../../src/harness/core/law.mts";
import {CoreLoop} from "../../src/harness/core/loop.mts";
import {buildView} from "../../src/harness/core/view.mts";

function tempDir(t: {after(fn: () => void): void}): string {
  const dir = mkdtempSync(join(tmpdir(), "core-"));
  t.after(() => rmSync(dir, {recursive: true, force: true}));
  return dir;
}

function claim(eventId = "c1", text = "hello"): NewEvent {
  return {
    kind: "claim.recorded",
    producer: "agent",
    run_id: "run-1",
    event_id: eventId,
    payload: {claim_id: eventId, producer: "agent", text},
  };
}

test("log assigns contiguous sequence, persists hashes and detects tampering", (t) => {
  const dir = tempDir(t);
  const path = join(dir, "core.db");
  const log = new EventLog(path, "run-1");
  const first = log.append(claim("c1"));
  const second = log.append(claim("c2", "world"));
  assert.deepEqual([first.seq, second.seq], [1, 2]);
  assert.equal(second.prev_hash, first.record_hash);
  assert.equal(second.trust_tier, "claim");
  log.verify();
  assert.deepEqual(log.records().map((event) => event.event_id), ["c1", "c2"]);
  log.close();

  const reopened = new EventLog(path, "run-1");
  const third = reopened.append(claim("c3", "again"));
  assert.equal(third.seq, 3);
  assert.equal(reopened.head()[0], 3);
  reopened.verify();
  reopened.close();

  const db = new DatabaseSync(path);
  db.prepare("UPDATE core_event SET payload = ? WHERE event_id = ?").run(
    '{"claim_id":"c1","producer":"agent","text":"tampered"}',
    "c1",
  );
  db.close();
  const corrupted = new EventLog(path, "run-1");
  assert.throws(() => corrupted.verify(), EventCorruption);
  corrupted.close();
});

test("log rejects trust upgrades, conflicts and foreign runs atomically", (t) => {
  const dir = tempDir(t);
  const log = new EventLog(join(dir, "core.db"), "run-1");
  for (const kind of ["observation.recorded", "evidence.recorded", "verdict.recorded", "run.terminal"]) {
    assert.throws(
      () => log.append({kind, producer: "agent", run_id: "run-1", payload: {}}),
      TrustViolation,
    );
  }
  assert.throws(
    () => log.append({kind: "made.up", producer: "harness", run_id: "run-1", payload: {}}),
    InvalidEvent,
  );
  assert.deepEqual(log.records(), []);
  log.append(claim("c1"));
  const again = log.append(claim("c1"));
  assert.equal(again.seq, 1);
  assert.throws(() => log.append(claim("c1", "different")), EventConflict);
  assert.throws(
    () => log.appendBatch([claim("dup"), claim("dup", "different")]),
    /different content/,
  );
  assert.equal(log.records().length, 1);
  log.close();

  const first = new EventLog(join(dir, "ledger"), "a");
  const second = new EventLog(join(dir, "ledger"), "b");
  first.append({kind: "run.opened", producer: "harness", run_id: "a", payload: {}});
  assert.throws(
    () => second.append({kind: "run.opened", producer: "harness", run_id: "b", payload: {}}),
    EventCorruption,
  );
  assert.throws(() => second.records(), EventCorruption);
  assert.throws(() => new EventLog(join(dir, "ledger"), "b"), EventCorruption);
  first.close();
  second.close();
});

test("canonical hashing matches the integrity reader envelope", () => {
  assert.equal(canonicalJson({b: 1, a: {"d": 2, "c": [3]}}), '{"a":{"c":[3],"d":2},"b":1}');
  const normalized = normalizeNewEvent(claim());
  const payloadJson = canonicalJson(normalized.payload);
  const digest = contentHashForPayload(normalized, "c1", payloadJson);
  assert.equal(digest.length, 64);
  assert.equal(recordHash("0".repeat(64), digest).length, 64);
  assert.equal(trustTier("verdict.recorded"), "verdict");
  assert.equal(trustTier("session.context_delivered"), "control");
});

test("usage batch is atomic when the log write fails", (t) => {
  const dir = tempDir(t);
  class FailingLog extends EventLog {
    interrupted = false;
    override appendBatch(events: readonly NewEvent[]): ReturnType<EventLog["appendBatch"]> {
      if (events.some((event) => event.kind === "budget.charged")) {
        this.interrupted = true;
        throw new Error("simulated write error");
      }
      return super.appendBatch(events);
    }
  }
  const log = new FailingLog(join(dir, "core.db"), "demo");
  const loop = new CoreLoop({log, effects: new Effects(log)});
  assert.throws(
    () => loop.ingest({type: "model.usage", data: {tokens: 3}, event_id: "m"}, 100),
    /simulated write error/,
  );
  assert.equal(log.interrupted, true);
  assert.deepEqual(log.records(), []);
  assert.equal(loop.effects.charged.tokens, 0);
  log.close();
});

test("effects reserve before dispatch and unknown never replays", (t) => {
  const dir = tempDir(t);
  const path = join(dir, "core.db");
  const log = new EventLog(path, "run-1");
  const effects = new Effects(log, {tokens: 100});
  const lease = effects.issueLease("attempt-1", {
    effects: ["shell", "model"],
    ttl_seconds: 600,
    now: 1000,
  });
  const admission = effects.admit(lease.lease_id, "shell", {
    payload: {cmd: "id"},
    requested: {tokens: 30},
    now: 1000,
  });
  assert.equal(admission.allowed, true);
  assert.ok(admission.action_id);
  assert.equal(effects.reserved.tokens, 30);
  assert.equal(effects.remaining().tokens, 70);
  const kinds = log.records().map((event) => event.kind);
  assert.ok(kinds.indexOf("action.admitted") < kinds.indexOf("budget.reserved"));
  assert.equal(
    effects.admit(lease.lease_id, "shell", {
      payload: {cmd: "id"},
      now: 1000,
    }).reason,
    "duplicate_intent",
  );
  const actionId = admission.action_id as string;
  effects.markDispatched(actionId);
  effects.markUnknown(actionId, "timeout", "benign");
  assert.equal(effects.reserved.tokens, 30);
  assert.equal(
    effects.admit(lease.lease_id, "shell", {payload: {cmd: "id"}, now: 1000}).reason,
    "duplicate_intent",
  );
  effects.reconcile(actionId, "applied", {tokens: 5});
  assert.equal(effects.reserved.tokens, 0);
  assert.equal(effects.charged.tokens, 5);
  effects.charge({tokens: 2});
  assert.equal(effects.charged.tokens, 7);
  log.close();

  const reopenedLog = new EventLog(path, "run-1");
  const reopened = new Effects(reopenedLog);
  assert.equal(reopened.charged.tokens, 7);
  const other = reopened.admit(lease.lease_id, "model", {
    payload: {x: 1},
    requested: {tokens: 1},
    now: 1000,
  });
  assert.equal(other.allowed, true);
  const otherId = other.action_id as string;
  reopened.markDispatched(otherId);
  reopenedLog.close();

  const thirdLog = new EventLog(path, "run-1");
  const third = new Effects(thirdLog);
  assert.deepEqual(third.recoverPending(), [otherId]);
  assert.equal(third.action(otherId).state, "unknown");
  assert.deepEqual(third.recoverPending(), []);
  thirdLog.close();
});

test("invalid amounts and transitions fail closed", (t) => {
  const dir = tempDir(t);
  const log = new EventLog(join(dir, "core.db"), "run-1");
  const effects = new Effects(log);
  const lease = effects.issueLease("a", {effects: ["shell"]});
  for (const amount of [-1, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(
      () =>
        effects.admit(lease.lease_id, "shell", {
          payload: {x: amount},
          requested: {tokens: amount},
        }),
      /finite and non-negative/,
    );
  }
  assert.throws(
    () => effects.admit(lease.lease_id, "shell", {requested: {widgets: 1}}),
    /unknown dimensions/,
  );
  const expired = effects.issueLease("b", {effects: ["shell"], ttl_seconds: 0});
  assert.equal(
    effects.admit(expired.lease_id, "shell", {now: expired.expires_at}).reason,
    "lease_expired",
  );
  const admission = effects.admit(lease.lease_id, "shell", {payload: {cmd: "id"}});
  const actionId = admission.action_id as string;
  effects.markDispatched(actionId);
  effects.settle(actionId, {tokens: 1});
  assert.throws(
    () => effects.settle(actionId, {tokens: 2}),
    InvalidTransition,
  );
  assert.equal(effects.action(actionId).state, "settled");
  log.close();
});

test("authority decides verified, refuted and inconclusive and stop law is ordered", () => {
  const authority = new VerdictAuthority("verifier.local");
  const observation = {
    observation_id: "obs-1",
    producer: "harness.verifier",
    kind: "http.status",
    payload: {status: 200},
  };
  assert.equal(authority.decide("p", [], {}).status, VerdictStatus.INCONCLUSIVE);
  assert.equal(authority.decide("p", [], {}).reason, "no_evidence");
  const evidence = {
    evidence_id: "ev-1",
    proposition: "p",
    observations: ["obs-1"],
    producer: "harness.verifier",
    supports: true,
  };
  const verified = authority.decide("p", [evidence], new Map([["obs-1", observation]]));
  assert.equal(verified.status, VerdictStatus.VERIFIED);
  assert.equal(
    authority.decide("p", [{...evidence, supports: false}], new Map([["obs-1", observation]])).status,
    VerdictStatus.REFUTED,
  );
  assert.throws(
    () => authority.decide("p", [{...evidence, producer: "agent"}], { "obs-1": observation }),
    TrustViolation,
  );
  assert.equal(stopDecision({}).reason, "within_bounds");
  assert.equal(stopDecision({cancelled: true}).reason, "cancelled");
  assert.equal(stopDecision({remaining_budget_fraction: 0}).reason, "budget_exhausted");
  assert.equal(
    stopDecision({consecutive_refusals: 3, max_consecutive_refusals: 3}).reason,
    "provider_refusal",
  );
  assert.throws(() => stopDecision({remaining_budget_fraction: Number.NaN}), /finite/);
  assert.throws(() => stopDecision({max_consecutive_refusals: 1.5}), /non-negative integer/);
});

test("core loop records claims, admits effects, closes on verdict and bounds context", (t) => {
  const dir = tempDir(t);
  const log = new EventLog(join(dir, "core.db"), "run-1");
  const effects = new Effects(log, {tokens: 10});
  const authority = new VerdictAuthority("verifier.local");
  const loop = new CoreLoop({
    log,
    effects,
    authority,
    objective: "objective",
    context_chars: 200,
    wall_time: 10,
    started: 100,
  });
  loop.open(100);
  const lease = effects.issueLease("attempt_1", {effects: ["shell"]});
  // CoreLoop issues its own lease on open only when none was supplied; use it.
  const loopLease = loop.lease_id as string;
  assert.ok(loopLease);
  assert.notEqual(loopLease, lease.lease_id);
  const payload = {cmd: "id"};
  const actionId = `act_${intentDigest("shell", payload).slice(0, 20)}`;
  loop.ingest({type: "action.intent", data: {effect: "shell", payload}, event_id: "e1"}, 100);
  loop.ingest(
    {type: "tool.result", data: {action_id: actionId, actual: {tokens: 3}}, event_id: "e2"},
    100,
  );
  loop.ingest({type: "model.usage", data: {tokens: 2}}, 100);
  loop.ingest({type: "agent.settled", data: {}, event_id: "e4"}, 100);
  assert.equal(effects.charged.tokens, 5);
  assert.equal(loop.ingest({type: "action.intent", data: {}, event_id: "bad"}, 100).denial, "invalid_intent");
  loop.recordObservation("obs-1", "harness.verifier", "http.status", {status: 200});
  loop.recordEvidence("ev-1", "objective", ["obs-1"], "harness.verifier", true);
  const view = loop.view();
  assert.equal(view.observations.length, 1);
  assert.equal(view.evidence.length, 1);
  const verdict = authority.decide(
    "objective",
    [{
      evidence_id: "ev-1",
      proposition: "objective",
      observations: ["obs-1"],
      producer: "harness.verifier",
      supports: true,
    }],
    new Map([["obs-1", {
      observation_id: "obs-1",
      producer: "harness.verifier",
      kind: "http.status",
      payload: {status: 200},
    }]]),
  );
  loop.recordVerdict(verdict);
  assert.equal(loop.decision(100).reason, "objective_closed");
  const terminated = loop.terminate("objective_closed");
  assert.equal(terminated.terminal_reason, "objective_closed");
  const context = loop.deliverPrepare().message.data["text"] as string;
  assert.ok(context.length <= 200);
  assert.ok(context.includes("truncated"));
  assert.equal(
    buildView(log.records(), effects, "run-1").event_count,
    log.records().length,
  );
  assert.ok(log.records().some((event) => event.kind === "session.context_delivered") === false);
  loop.deliverCommit(terminated.event_count);
  assert.ok(log.records().some((event) => event.kind === "session.context_delivered"));
  const drained = loop.ingest({type: "model.usage", data: {tokens: 10}}, 100);
  assert.equal(drained.denial, null);
  assert.equal(loop.decision(200).reason, "objective_closed");
  log.close();
  const wallLog = new EventLog(join(dir, "wall.db"), "run-2");
  const wallLoop = new CoreLoop({
    log: wallLog,
    effects: new Effects(wallLog),
    wall_time: 10,
    started: 100,
  });
  assert.equal(wallLoop.decision(200).reason, "deadline_exceeded");
  wallLog.close();
});
