import {
  KIND_COLLECTIONS,
  TRUST_RANK,
  canonicalJson,
  cpSlice,
  collapseWhitespace,
  instantMicros,
  isRecord,
  isValidAt,
  trustOf,
  valuesOf,
} from "./util.mts";
import type {Fields, Snapshot} from "./util.mts";
import {tokens} from "./retrieval.mts";

export const DEFAULT_FOCUS_CLAIM_THRESHOLD = 0.7;
export const DEFAULT_MAX_ESTABLISHED = 8;
export const DEFAULT_MAX_UNKNOWNS = 5;

const ESTABLISHED_KINDS = ["observation", "capability", "artifact", "entity", "relation"] as const;
const UNKNOWN_KINDS = ["hypothesis", "constraint", "failure"] as const;
const LEAD_KINDS = ESTABLISHED_KINDS;
const DISPLACING_STATUSES = new Set(["evidence", "verified"]);
const UNKNOWN_KIND_WEIGHT: Record<string, number> = {
  constraint: 1.5,
  hypothesis: 1.0,
  failure: 0.8,
};
const LEAD_KIND_WEIGHT: Record<string, number> = {
  observation: 1.2,
  capability: 1.2,
  entity: 1.0,
  artifact: 1.0,
  relation: 0.8,
};

function compact(value: unknown): string {
  if (value === null || value === undefined || value === false || value === 0 ||
      value === "" || (Array.isArray(value) && value.length === 0) ||
      (isRecord(value) && Object.keys(value).length === 0)) {
    return "";
  }
  let text: string;
  try {
    text = canonicalJson(value, true);
  } catch {
    text = String(value);
  }
  return cpSlice(text, 120);
}

function label(kind: string, record: Fields): string {
  let text: string;
  if (kind === "observation") {
    text = `${record["type"]} ${compact(record["content"])}`;
  } else if (kind === "entity") {
    text = `${record["type"]} ${compact(record["attributes"])}`;
  } else if (kind === "capability") {
    text = String(record["type"] ?? "") + (record["scope"] ? ` scope=${record["scope"]}` : "");
  } else if (kind === "artifact") {
    text = String(record["type"] ?? "") + (record["uri"] ? ` uri=${record["uri"]}` : "");
  } else if (kind === "relation") {
    text = `${record["type"]} ${record["source"]}->${record["target"]}`;
  } else if (kind === "hypothesis") {
    text = String(record["statement"] ?? "");
  } else if (kind === "constraint") {
    text = String(record["description"] ?? "");
  } else if (kind === "failure") {
    text = String(record["message"] ?? "");
  } else {
    text = String(record["type"] ?? kind);
  }
  return cpSlice(collapseWhitespace(text), 160);
}

function searchText(kind: string, record: Fields): string {
  const scope = typeof record["scope"] === "string" ? record["scope"] : "";
  const typeName = record["type"] ?? kind;
  return `${kind} ${typeName} ${scope} ${label(kind, record)}`;
}

function lexical(textTokens: Set<string>, queryTokens: Set<string>): number {
  if (queryTokens.size === 0) return 0.0;
  let overlap = 0;
  for (const token of queryTokens) if (textTokens.has(token)) overlap++;
  return overlap / queryTokens.size;
}

function recencyBonus(snapshot: Snapshot, kinds: readonly string[]): Map<string, number> {
  const dated: Fields[] = [];
  for (const kind of kinds) {
    for (const record of valuesOf(snapshot, KIND_COLLECTIONS[kind] ?? kind)) {
      if (record["observed_at"] != null) dated.push(record);
    }
  }
  dated.sort((a, b) => {
    const left = instantMicros(a["observed_at"]);
    const right = instantMicros(b["observed_at"]);
    if (left !== right) return left < right ? 1 : -1;
    const aid = String(a["id"]);
    const bid = String(b["id"]);
    return aid < bid ? 1 : aid > bid ? -1 : 0;
  });
  const result = new Map<string, number>();
  if (dated.length === 0) return result;
  const denominator = Math.max(1, dated.length - 1);
  dated.forEach((record, index) => {
    result.set(String(record["id"]), 1.0 - index / denominator);
  });
  return result;
}

function displacedIds(snapshot: Snapshot): Set<string> {
  const displaced = new Set<string>();
  for (const kind of ESTABLISHED_KINDS) {
    for (const record of valuesOf(snapshot, KIND_COLLECTIONS[kind] ?? kind)) {
      if (DISPLACING_STATUSES.has(trustOf(record))) {
        for (const field of ["supersedes", "contradicts"]) {
          const links = record[field];
          if (Array.isArray(links)) for (const link of links) displaced.add(String(link));
        }
      }
    }
  }
  return displaced;
}

export interface FocusItemData {
  id: string;
  kind: string;
  type: string;
  label: string;
  epistemic_status: string;
  scope: string | null;
  confidence: number | null;
  score: number;
  reason: string;
}

interface Candidate {
  score: number;
  kind: string;
  record: Fields;
  reason: string;
}

function focusItem(kind: string, record: Fields, scoreValue: number, reason: string): FocusItemData {
  return {
    id: String(record["id"]),
    kind,
    type: String(record["type"] ?? kind),
    label: label(kind, record),
    epistemic_status: trustOf(record),
    scope: typeof record["scope"] === "string" ? record["scope"] : null,
    confidence: typeof record["confidence"] === "number" ? record["confidence"] : null,
    score: scoreValue,
    reason,
  };
}

function select(candidates: Candidate[], limit: number): FocusItemData[] {
  candidates.sort((a, b) => {
    if (a.score !== b.score) return b.score - a.score;
    const aid = String(a.record["id"]);
    const bid = String(b.record["id"]);
    return aid < bid ? -1 : aid > bid ? 1 : 0;
  });
  return candidates.slice(0, limit).map((entry) =>
    focusItem(entry.kind, entry.record, entry.score, entry.reason)
  );
}

export interface FocusRequestFields {
  reference: string;
  subgoal: string | null;
  claim_threshold: number;
  max_established: number;
  max_unknowns: number;
}

export interface FocusSetData {
  reference: string;
  subgoal: string | null;
  established: FocusItemData[];
  unknowns: FocusItemData[];
  next_focus: FocusItemData | null;
  missing: string[];
}

function textFor(kind: string, record: Fields): {labelText: string; searchTokens: Set<string>} {
  const labelText = label(kind, record);
  return {labelText, searchTokens: tokens(searchText(kind, record))};
}

// A tiny cache keyed by record content; the engine receives fresh JSON
// objects per call, so identity caching cannot cross the RPC boundary.
const textCache = new Map<string, {labelText: string; searchTokens: Set<string>}>();
function cachedText(kind: string, record: Fields) {
  const key = `${kind}:${canonicalJson(record, true)}`;
  let value = textCache.get(key);
  if (value === undefined) {
    value = textFor(kind, record);
    if (textCache.size > 4096) textCache.clear();
    textCache.set(key, value);
  }
  return value;
}

function established(
  snapshot: Snapshot,
  request: FocusRequestFields,
  queryTokens: Set<string>,
  displaced: Set<string>,
  moment: bigint,
): Candidate[] {
  const recency = recencyBonus(snapshot, ESTABLISHED_KINDS);
  const candidates: Candidate[] = [];
  for (const kind of ESTABLISHED_KINDS) {
    for (const record of valuesOf(snapshot, KIND_COLLECTIONS[kind] ?? kind)) {
      if (!isValidAt(record, moment) || displaced.has(String(record["id"]))) continue;
      const status = trustOf(record);
      const confidence = typeof record["confidence"] === "number" ? record["confidence"] : null;
      if (status === "claim" &&
          (confidence === null || confidence < request.claim_threshold)) {
        continue;
      }
      const scoreValue = (
        3.0 * (TRUST_RANK[status] ?? 1) +
        5.0 * lexical(cachedText(kind, record).searchTokens, queryTokens) +
        (confidence ?? 0.0) +
        0.5 * (recency.get(String(record["id"])) ?? 0.0)
      );
      candidates.push({score: scoreValue, kind, record, reason: ""});
    }
  }
  return candidates;
}

function unknowns(
  snapshot: Snapshot,
  request: FocusRequestFields,
  queryTokens: Set<string>,
  displaced: Set<string>,
  moment: bigint,
): Candidate[] {
  const recency = recencyBonus(snapshot, [...UNKNOWN_KINDS, ...LEAD_KINDS]);
  const candidates: Candidate[] = [];
  for (const kind of UNKNOWN_KINDS) {
    for (const record of valuesOf(snapshot, KIND_COLLECTIONS[kind] ?? kind)) {
      if (!isValidAt(record, moment)) continue;
      const status = record["status"];
      if (kind === "hypothesis" && status !== "open") continue;
      if (kind === "constraint" && status !== "active") continue;
      const confidence = typeof record["confidence"] === "number" ? record["confidence"] : null;
      const uncertainty = confidence !== null ? 1.0 - confidence : 1.0;
      const weight = UNKNOWN_KIND_WEIGHT[kind] ?? 1.0;
      const scoreValue = weight * (
        5.0 * lexical(cachedText(kind, record).searchTokens, queryTokens) +
        2.0 * uncertainty
      ) + 0.5 * (recency.get(String(record["id"])) ?? 0.0);
      const reason = kind === "hypothesis"
        ? `uncertainty=${uncertainty.toFixed(2)}`
        : kind === "constraint"
        ? "blocking constraint"
        : kind === "failure"
        ? "failed attempt"
        : "";
      candidates.push({score: scoreValue, kind, record, reason});
    }
  }
  for (const kind of LEAD_KINDS) {
    for (const record of valuesOf(snapshot, KIND_COLLECTIONS[kind] ?? kind)) {
      if (!isValidAt(record, moment) || displaced.has(String(record["id"]))) continue;
      if (trustOf(record) !== "claim") continue;
      const confidence = typeof record["confidence"] === "number" ? record["confidence"] : null;
      if (confidence !== null && confidence >= request.claim_threshold) continue;
      const uncertainty = confidence !== null ? 1.0 - confidence : 1.0;
      const weight = LEAD_KIND_WEIGHT[kind] ?? 1.0;
      const scoreValue = weight * (
        5.0 * lexical(cachedText(kind, record).searchTokens, queryTokens) +
        2.0 * uncertainty
      ) + 0.5 * (recency.get(String(record["id"])) ?? 0.0);
      candidates.push({score: scoreValue, kind, record, reason: "unverified lead"});
    }
  }
  return candidates;
}

export function buildFocus(
  snapshot: Snapshot,
  request: FocusRequestFields,
  moment: bigint,
): FocusSetData {
  const queryTokens = tokens(`${request.reference} ${request.subgoal ?? ""}`);
  const displaced = displacedIds(snapshot);
  const establishedItems = select(
    established(snapshot, request, queryTokens, displaced, moment),
    request.max_established,
  );
  const unknownItems = select(
    unknowns(snapshot, request, queryTokens, displaced, moment),
    request.max_unknowns,
  );
  const missing: string[] = [];
  if (!request.reference.trim()) missing.push("reference");
  if (establishedItems.length === 0) missing.push("established_facts");
  if (unknownItems.length === 0) missing.push("open_unknowns");
  return {
    reference: request.reference,
    subgoal: request.subgoal,
    established: establishedItems,
    unknowns: unknownItems,
    next_focus: unknownItems.length > 0 ? unknownItems[0]! : null,
    missing,
  };
}

