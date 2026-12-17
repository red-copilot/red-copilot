import assert from "node:assert/strict";
import {test} from "node:test";
import {Accounting} from "../../src/harness/integrity/accounting.mts";
import {EVENT_SCHEMA, InvalidLedger} from "../../src/harness/integrity/contract.mts";
import type {Fields, Kind, LedgerEvent} from "../../src/harness/integrity/contract.mts";
import {EvidenceBook} from "../../src/harness/integrity/evidence.mts";
import {Chain, contentHash, digest} from "../../src/harness/integrity/ledger.mts";

const base = {
  seq: 1, event_id: "e1", run_id: "r", producer: "harness", trust_tier: "control",
  kind: "run.opened", schema_version: EVENT_SCHEMA, prev_hash: "0".repeat(64),
  attempt_id: null, causation_id: null, correlation_id: null,
  occurred_at: "2026-01-01T00:00:00Z",
  payload: '{"cost":1.0,"note":"你好","run_id":"r"}',
};
function sealed(changes: Fields = {}) {
  const row = {...base, ...changes};
  const hash = contentHash(row);
  return {...row, content_hash: hash, record_hash: digest(row.prev_hash + ":" + hash)};
}

test("Python canonical v1 vector retains float spelling and UTF-8", () => {
  const row = sealed();
  assert.equal(row.content_hash, "c69070d81a067544565623d93c7e0eda02acb62e66c2f74ff02f6390f589628d");
  assert.equal(new Chain("r").read(row).payload.note, "你好");
  assert.throws(() => new Chain("r").read({...row, payload: "{}"}), InvalidLedger);
});

test("a recomputed hash cannot legitimize an invalid tier, sequence or duplicate ID", () => {
  for (const changes of [{producer:"agent:x"}, {trust_tier:"claim"}, {seq:2}, {kind:"toString"}]) {
    assert.throws(() => new Chain("r").read(sealed(changes)), InvalidLedger);
  }
  const chain = new Chain("r");
  const first = sealed();
  chain.read(first);
  assert.throws(() => chain.read(sealed({seq:2, prev_hash:first.record_hash})), InvalidLedger);
});

const authority = "harness.evaluator";
function event(kind: Kind, payload: Fields, id = "evt", cause: string | null = null): LedgerEvent {
  return {kind, payload, producer:authority, id, cause};
}

function reserved() {
  const book = new Accounting();
  book.accept(event("lease.issued", {lease_id:"L"}));
  book.accept(event("action.admitted", {action_id:"a", lease_id:"L", reserved:{tokens:3}}));
  book.accept(event("budget.reserved", {action_id:"a", amounts:{tokens:3}}));
  book.accept(event("action.settled", {action_id:"a", actual:{tokens:2}}));
  return book;
}

test("only a matching release and debit complete settlement", () => {
  assert.throws(() => reserved().finish(), InvalidLedger);
  assert.throws(() => reserved().accept(event("budget.released", {
    action_id:"a", amounts:{tokens:2},
  })), InvalidLedger);
  const book = reserved();
  book.accept(event("budget.released", {action_id:"a", amounts:{tokens:3}}));
  book.accept(event("budget.charged", {action_id:"a", amounts:{tokens:2}}));
  assert.equal(book.finish().tokens, 2);
});

test("debits cannot carry unknown, negative or nonfinite dimensions", () => {
  for (const amounts of [{other:1}, {tokens:-1}, {cost_usd:Infinity}, {tokens:true}]) {
    assert.throws(() => new Accounting().accept(event("budget.charged", {
      action_id:null, amounts,
    })), InvalidLedger);
  }
});

test("a model usage event can be charged only once", () => {
  const book = new Accounting();
  book.accept(event("claim.recorded", {agent_type:"model.usage"}, "usage"));
  const debit = event("budget.charged", {action_id:null, amounts:{tokens:1}}, "debit", "usage");
  book.accept(debit);
  assert.throws(() => book.accept({...debit, id:"other"}), InvalidLedger);
});

const objective = "demo:objective-complete";
function decision(status: string, evidence: string[], reason: string) {
  const hash = digest([objective, status, ...evidence, authority].join("|"));
  return event("verdict.recorded", {
    verdict_id:"verdict_" + hash.slice(0, 20), proposition:objective, authority, status, reason, evidence,
  });
}
function vote(id: string, supports: boolean, proposition = objective) {
  return event("evidence.recorded", {
    evidence_id:id, proposition, producer:authority, supports, observations:["witness"],
  });
}
function observed(kind = "benchmark.evaluation") {
  const book = new EvidenceBook(objective);
  book.accept(event("observation.recorded", {
    observation_id:"witness", producer:authority, kind, payload:{success:true, score:12, accepted:true},
  }));
  book.accept(vote("yes", true));
  return book;
}
const verified = decision("verified", ["yes"], "evidence");

test("a benchmark decision requires a referenced successful evaluation", () => {
  const book = observed();
  book.accept(verified);
  assert.equal(book.finish().score, 12);
  assert.throws(() => observed("benchmark.submission").accept(verified), InvalidLedger);
  assert.throws(() => new EvidenceBook(objective).accept(verified), InvalidLedger);
});

test("missing references and unrelated evidence cannot close the objective", () => {
  const book = new EvidenceBook(objective);
  book.accept(vote("yes", true));
  book.accept(vote("other", true, "different"));
  book.accept(decision("inconclusive", [], "missing_observation:witness"));
  assert.equal(book.finish().success, false);
});

test("conflicting votes require an inconclusive verdict", () => {
  const book = observed();
  book.accept(vote("no", false));
  assert.throws(() => book.accept(verified), InvalidLedger);
  book.accept(decision("inconclusive", ["yes", "no"], "contradictory"));
  assert.equal(book.finish().score, 0);
});

test("accounting covers dispatch, unknown, reconcile and unlinked debits", () => {
  const book = new Accounting();
  const ev = (kind: Kind, payload: Fields, id = "evt", cause: string | null = null): LedgerEvent =>
    ({kind, payload, producer: authority, id, cause});
  book.accept(ev("claim.recorded", {agent_type: "model.usage"}, "usage"));
  book.accept(ev("lease.issued", {lease_id: "L"}));
  assert.throws(() => book.accept(ev("lease.issued", {lease_id: "L"})), InvalidLedger);
  assert.throws(
    () => book.accept(ev("action.admitted", {action_id: "a", lease_id: "missing", reserved: {}})),
    InvalidLedger,
  );
  book.accept(ev("action.admitted", {action_id: "a", lease_id: "L", reserved: {tokens: 4}}));
  book.accept(ev("budget.reserved", {action_id: "a", amounts: {tokens: 4}}));
  assert.throws(
    () => book.accept(ev("action.admitted", {action_id: "a", lease_id: "L", reserved: {}})),
    InvalidLedger,
  );
  book.accept(ev("action.dispatched", {action_id: "a"}));
  assert.throws(() => book.accept(ev("action.dispatched", {action_id: "a"})), InvalidLedger);
  assert.throws(
    () => book.accept(ev("action.unknown", {action_id: "a", severity: "weird"})),
    InvalidLedger,
  );
  book.accept(ev("action.unknown", {action_id: "a", severity: "benign"}));
  assert.throws(
    () => book.accept(ev("action.reconciled", {action_id: "a", outcome: "nope"})),
    InvalidLedger,
  );
  assert.throws(
    () => book.accept(ev("action.settled", {action_id: "a", actual: {}})),
    InvalidLedger,
  );
  book.accept(ev("action.reconciled", {action_id: "a", outcome: "not_applied"}));
  book.accept(ev("budget.released", {action_id: "a", amounts: {tokens: 4}}));
  assert.throws(
    () => book.accept(ev("action.reconciled", {action_id: "a", outcome: "not_applied"})),
    InvalidLedger,
  );
  assert.throws(
    () => book.accept(ev("budget.charged", {action_id: "a", amounts: {tokens: 1}})),
    InvalidLedger,
  );
  assert.throws(
    () => book.accept(ev("budget.charged", {action_id: null, amounts: {tokens: 1}}, "d0", "missing")),
    InvalidLedger,
  );
  book.accept(ev("budget.charged", {action_id: null, amounts: {tokens: 1}}, "d1", null));
  book.accept(ev("budget.charged", {action_id: null, amounts: {tokens: 2}}, "d2", "usage"));
  assert.throws(
    () => book.accept(ev("budget.charged", {action_id: null, amounts: {tokens: 2}}, "d3", "usage")),
    InvalidLedger,
  );
  assert.equal(book.finish().tokens, 3);

  const pending = new Accounting();
  pending.accept(ev("lease.issued", {lease_id: "L"}));
  pending.accept(ev("action.admitted", {action_id: "a", lease_id: "L", reserved: {tokens: 1}}));
  assert.throws(() => pending.finish(), InvalidLedger);
  assert.throws(
    () => pending.accept(ev("budget.released", {action_id: "a", amounts: {tokens: 1}})),
    InvalidLedger,
  );
});
