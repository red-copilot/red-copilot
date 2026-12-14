import { createHash } from "node:crypto";
import { check, fields, isAgent, string, tiers, EVENT_SCHEMA } from "./contract.mts";
import type { Fields, Kind, LedgerEvent } from "./contract.mts";

export function digest(text: string | Buffer): string {
  return createHash("sha256").update(text).digest("hex");
}

function identifier(raw: unknown) {
  const value = string(raw);
  check(value.length <= 512 && Array.from(value).length <= 256);
  return value;
}

function optional(raw: unknown) {
  return raw === null ? null : identifier(raw);
}

/** Reconstruct the sorted v1 envelope from the exact canonical payload bytes.
 * A JS parse/stringify round trip would convert 1.0 into 1 and change the hash. */
export function contentHash(row: Fields): string {
  const keys = ["attempt_id", "causation_id", "correlation_id", "event_id", "kind",
                "payload", "producer", "run_id", "schema_version", "trust_tier"];
  const parts = keys.map(key => JSON.stringify(key) + ":" +
    (key === "payload" ? string(row.payload) : JSON.stringify(row[key])));
  return digest("{" + parts.join(",") + "}");
}

export class Chain {
  #head = "0".repeat(64);
  #seen = new Set<string>();
  #run: string;
  constructor(runId: string) { this.#run = identifier(runId); }
  get count() { return this.#seen.size; }

  read(row: Fields): LedgerEvent {
    check(row.seq === this.count + 1 && row.prev_hash === this.#head);
    check(row.run_id === this.#run && row.schema_version === EVENT_SCHEMA);
    const id = identifier(row.event_id);
    check(!this.#seen.has(id));
    const producer = identifier(row.producer);
    const cause = optional(row.causation_id);
    optional(row.attempt_id);
    optional(row.correlation_id);
    const kind = string(row.kind) as Kind;
    check(Object.hasOwn(tiers, kind) && row.trust_tier === tiers[kind]);
    check(!isAgent(producer) || tiers[kind] === "claim");
    const payload = fields(JSON.parse(string(row.payload)));
    const content = contentHash(row);
    check(row.content_hash === content);
    const head = digest(this.#head + ":" + content);
    check(row.record_hash === head);
    this.#head = head;
    this.#seen.add(id);
    return {kind, producer, payload, id, cause};
  }
}
