import {
  canonicalJson,
  instantMicros,
  isValidAt,
  recordOf,
  serializableRecord,
  valuesOf,
} from "./util.mts";
import type {Fields, Snapshot} from "./util.mts";

const TOKEN_RE = /[A-Za-z0-9]{3,}/g;

export const KIND_WEIGHTS: Readonly<Record<string, number>> = {
  goals: 5.0,
  constraints: 4.0,
  capabilities: 3.5,
  hypotheses: 3.0,
  failures: 2.5,
  observations: 2.0,
  entities: 2.0,
  actions: 1.5,
  artifacts: 1.5,
  relations: 1.0,
};

export const DEFAULT_LIMITS: Readonly<Record<string, number>> = {
  goals: 8,
  constraints: 12,
  capabilities: 16,
  hypotheses: 12,
  failures: 10,
  observations: 24,
  entities: 20,
  actions: 16,
  artifacts: 16,
  relations: 20,
};

export function tokens(text: string): Set<string> {
  const result = new Set<string>();
  TOKEN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = TOKEN_RE.exec(text)) !== null) result.add(match[0].toLowerCase());
  return result;
}

const tokenCache = new Map<string, Set<string>>();

export function serializedTokens(record: Fields): Set<string> {
  const key = canonicalJson(serializableRecord(record), true);
  let value = tokenCache.get(key);
  if (value === undefined) {
    value = tokens(key);
    if (tokenCache.size > 4096) tokenCache.clear();
    tokenCache.set(key, value);
  }
  return value;
}

export function cacheSizes(): {tokens: number} {
  return {tokens: tokenCache.size};
}

function queryText(snapshot: Snapshot, query: string | null | undefined, moment: bigint): string {
  if (typeof query === "string" && query.trim()) return query;
  const active: string[] = [];
  for (const goal of valuesOf(snapshot, "goals")) {
    const status = goal["status"];
    if ((status === "active" || status === "pending") && isValidAt(goal, moment)) {
      active.push(String(goal["description"] ?? ""));
    }
  }
  return active.join("\n");
}

function recencyBonus(items: Fields[]): Map<string, number> {
  const dated = items.filter((item) => item["observed_at"] != null);
  dated.sort((a, b) => {
    const left = instantMicros(a["observed_at"]);
    const right = instantMicros(b["observed_at"]);
    return left < right ? 1 : left > right ? -1 : 0;
  });
  const result = new Map<string, number>();
  if (dated.length === 0) return result;
  const denominator = Math.max(1, dated.length - 1);
  dated.forEach((item, index) => {
    result.set(String(item["id"]), 1.0 - index / denominator);
  });
  return result;
}

function score(
  kind: string,
  item: Fields,
  textTokens: Set<string>,
  queryTokens: Set<string>,
  recency: Map<string, number>,
): number {
  let overlap = 0;
  for (const token of queryTokens) if (textTokens.has(token)) overlap++;
  const lexical = overlap / Math.max(1, queryTokens.size);
  const confidence = item["confidence"];
  const confidenceBonus = typeof confidence === "number" ? confidence : 0.0;
  const status = item["status"];
  const statusBonus = status === "active" || status === "open" ||
      status === "supported" || status === "running" ? 0.5 : 0.0;
  return (
    (KIND_WEIGHTS[kind] ?? 1.0) +
    5.0 * lexical +
    0.75 * confidenceBonus +
    0.5 * (recency.get(String(item["id"])) ?? 0.0) +
    statusBonus
  );
}

/** Rank the snapshot collections for one query; returns ids per collection in rank order. */
export function retrieve(
  snapshot: Snapshot,
  query: string | null,
  limits: Record<string, number>,
  moment: bigint,
): Record<string, string[]> {
  const queryTokens = tokens(queryText(snapshot, query, moment));
  const output: Record<string, string[]> = {};
  for (const kind of Object.keys(KIND_WEIGHTS)) {
    const valid = valuesOf(snapshot, kind).filter((item) => isValidAt(item, moment));
    const tokenMap = new Map<string, Set<string>>();
    for (const item of valid) tokenMap.set(String(item["id"]), serializedTokens(item));
    const recency = recencyBonus(valid);
    const ranked = [...valid].sort((a, b) => {
      const left = score(kind, a, tokenMap.get(String(a["id"]))!, queryTokens, recency);
      const right = score(kind, b, tokenMap.get(String(b["id"]))!, queryTokens, recency);
      if (left !== right) return right - left;
      const aid = String(a["id"]);
      const bid = String(b["id"]);
      return aid < bid ? -1 : aid > bid ? 1 : 0;
    });
    const limit = limits[kind] ?? ranked.length;
    output[kind] = ranked.slice(0, limit).map((item) => String(item["id"]));
  }
  return output;
}

/** Resolve ids returned by the engine back to the caller's records. */
export function resolveRetrieved(
  snapshot: Snapshot,
  idsByKind: Record<string, string[]>,
): Record<string, Fields[]> {
  const result: Record<string, Fields[]> = {};
  for (const [kind, ids] of Object.entries(idsByKind)) {
    const collection = recordOf(snapshot, kind);
    result[kind] = ids.map((id) => collection[id]).filter((item): item is Fields => !!item);
  }
  return result;
}

