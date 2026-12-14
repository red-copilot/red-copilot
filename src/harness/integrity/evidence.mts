import {check, fields, isAgent, string} from "./contract.mts";
import type {Fields, LedgerEvent} from "./contract.mts";
import {digest} from "./ledger.mts";

type Status = "verified" | "refuted" | "inconclusive";
interface Evidence { id: string; proposition: string; observations: string[]; supports: boolean }
interface Observation { kind: string; data: Fields }

function ids(value: unknown): string[] {
  check(Array.isArray(value));
  return value.map(string);
}

/** Reconstruct the verdict independently from earlier, scoped observations. */
export class EvidenceBook {
  #observations = new Map<string, Observation>();
  #evidence = new Map<string, Evidence>();
  #objective: string | undefined;
  #dirty = false;
  #status: Status | null = null;
  #score = 0;
  #attempted = 0;
  #accepted = 0;
  constructor(objective?: string) { this.#objective = objective; }

  accept({kind, producer, payload: p}: LedgerEvent) {
    if (kind === "observation.recorded") {
      const key = string(p.observation_id);
      check(!this.#observations.has(key) && p.producer === producer && !isAgent(producer));
      const data = fields(p.payload);
      const type = string(p.kind);
      if (type === "benchmark.evaluation" || type === "benchmark.submission") {
        check(producer === "harness.evaluator");
      }
      this.#observations.set(key, {kind: type, data});
      if (type === "benchmark.submission") {
        this.#attempted++;
        if (data.accepted === true) this.#accepted++;
      }
      this.#dirty = true;
    } else if (kind === "evidence.recorded") {
      const key = string(p.evidence_id);
      check(!this.#evidence.has(key) && p.producer === producer && typeof p.supports === "boolean");
      check(producer === "harness.evaluator" || producer === "harness.verifier");
      this.#evidence.set(key, {
        id:key, proposition:string(p.proposition), observations:ids(p.observations), supports:p.supports,
      });
      this.#dirty = true;
    } else if (kind === "verdict.recorded") {
      this.#verify(producer, p);
    }
  }

  #verify(producer: string, p: Fields) {
    const proposition = string(p.proposition);
    check(p.authority === producer && (!this.#objective || proposition === this.#objective));
    const benchmark = proposition.endsWith(":objective-complete");
    if (benchmark) check(producer === "harness.evaluator");
    this.#objective = proposition;
    let reason = "no_evidence";
    let score = 0;
    const usable: string[] = [];
    const votes = new Set<boolean>();
    for (const item of this.#evidence.values()) {
      if (item.proposition !== proposition) continue;
      if (!item.observations.length) { reason = "evidence_without_observation"; continue; }
      const missing = item.observations.find(id => !this.#observations.has(id));
      if (missing) { reason = "missing_observation:" + missing; continue; }
      let witnessed = false;
      for (const id of item.observations) {
        const observation = this.#observations.get(id)!;
        if (observation.kind === "benchmark.evaluation" && item.supports) {
          check(observation.data.success === true && typeof observation.data.score === "number");
          check(Number.isFinite(observation.data.score));
          score = observation.data.score;
          witnessed = true;
        }
      }
      if (benchmark && item.supports) check(witnessed);
      usable.push(item.id);
      votes.add(item.supports);
    }
    let status: Status = "inconclusive";
    if (votes.size === 1) {
      status = votes.has(true) ? "verified" : "refuted";
      reason = "evidence";
    } else if (votes.size > 1) {
      reason = "contradictory";
    }
    const fingerprint = digest([proposition, status, ...usable, producer].join("|"));
    check(p.verdict_id === "verdict_" + fingerprint.slice(0, 20));
    check(p.reason === reason && p.status === status);
    check(JSON.stringify(ids(p.evidence)) === JSON.stringify(usable));
    this.#score = status === "verified" ? score : 0;
    this.#status = status;
    this.#dirty = false;
  }

  finish() {
    if (this.#status !== null) check(!this.#dirty);
    return {
      verdict: this.#status, success: this.#status === "verified", score: this.#score,
      submissions_attempted: this.#attempted, submissions_accepted: this.#accepted,
    };
  }
}
