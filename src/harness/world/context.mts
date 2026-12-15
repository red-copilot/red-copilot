import {buildFocus} from "./focus.mts";
import type {FocusItemData, FocusRequestFields, FocusSetData} from "./focus.mts";
import {
  TRUST_RANK,
  canonicalJson,
  cpLength,
  cpSlice,
  instantMicros,
  isValidAt,
  recordOf,
  trustOf,
  valuesOf,
} from "./util.mts";
import type {Fields, Snapshot} from "./util.mts";
import {retrieve} from "./retrieval.mts";

export const CHARS_PER_TOKEN = 4;
const RECENT_ACTION_LINES = 8;

const REACTIVATION_SIGNALS: Record<string, string> = {
  "credential": "missing_credential",
  "credential.access": "missing_credential",
  "session": "missing_session",
  "session.access": "missing_session",
  "privilege": "missing_privilege",
  "privilege.escalation": "missing_privilege",
  "network.access": "target_scope",
  "target.scope": "target_scope",
};

const EVIDENCE_LABELS: Record<string, string> = {
  "network.service": "surface",
  "web.endpoint": "surface",
  "web.technology": "version-match",
  "web.vulnerability": "confirmed-vuln",
  "credential.access": "credential",
};

export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.floor((cpLength(text) + CHARS_PER_TOKEN - 1) / CHARS_PER_TOKEN);
}

function clip(text: string | null | undefined, limit: number): string {
  if (!text) return "";
  if (cpLength(text) <= limit) return text;
  return cpSlice(text, limit).trimEnd() + " ...";
}

function focusLine(item: FocusItemData, withReason = false): string {
  const confidence = item.confidence !== null ? ` conf=${item.confidence.toFixed(2)}` : "";
  const reason = withReason && item.reason ? ` (${item.reason})` : "";
  return `- [${item.epistemic_status}] ${item.kind}:${item.type} ${item.label}${confidence}${reason}`;
}

function isBookkeepingRecord(record: Fields): boolean {
  return record["type"] === "tool.execution";
}

function stateMeta(record: Fields): Fields {
  const metadata: Fields = {};
  for (const field of ["observed_at", "valid_from", "expires_at"]) {
    if (record[field] !== null && record[field] !== undefined) metadata[field] = record[field];
  }
  for (const field of ["supersedes", "contradicts"]) {
    const value = record[field];
    if (Array.isArray(value) && value.length > 0) metadata[field] = value;
  }
  const trust = trustOf(record);
  if (trust !== "unclassified") metadata["epistemic_status"] = trust;
  return metadata;
}

function line(prefix: string, objectId: string, typeName: string, payload: Fields, label?: string): string {
  const compact = canonicalJson(payload, true);
  const tag = label ? ` [${label}]` : "";
  return `- ${prefix} ${objectId} [${typeName}]${tag} ${compact}`;
}

function evidenceLabel(item: Fields): string {
  if (trustOf(item) === "verified") return "verified";
  const type = String(item["type"] ?? "");
  return EVIDENCE_LABELS[type] ?? "observed";
}

function reactionSignals(snapshot: Snapshot, moment: bigint): Set<string> {
  const available = new Set<string>();
  for (const collection of ["observations", "capabilities"]) {
    for (const item of valuesOf(snapshot, collection)) {
      if (!isValidAt(item, moment)) continue;
      if ((TRUST_RANK[trustOf(item)] ?? 1) < (TRUST_RANK["evidence"] ?? 2)) continue;
      const condition = REACTIVATION_SIGNALS[String(item["type"] ?? "")];
      if (condition !== undefined) available.add(condition);
    }
  }
  return available;
}

function reactivatedHypotheses(snapshot: Snapshot, moment: bigint): Fields[] {
  const available = reactionSignals(snapshot, moment);
  if (available.size === 0) return [];
  const result: Fields[] = [];
  for (const item of valuesOf(snapshot, "hypotheses")) {
    const status = item["status"];
    if (status !== "refuted" && status !== "superseded") continue;
    if (!isValidAt(item, moment)) continue;
    const blocked = Array.isArray(item["blocked_by"]) ? item["blocked_by"].map(String) : [];
    if (!blocked.some((condition) => available.has(condition))) continue;
    result.push(item);
  }
  result.sort((a, b) => {
    const aid = String(a["id"]);
    const bid = String(b["id"]);
    return aid < bid ? -1 : aid > bid ? 1 : 0;
  });
  return result;
}

function compareIds(a: Fields, b: Fields): number {
  const aid = String(a["id"]);
  const bid = String(b["id"]);
  return aid < bid ? -1 : aid > bid ? 1 : 0;
}

interface RenderConfig {
  max_observations: number;
  max_failures: number;
  max_ruled_out: number;
  max_relations: number;
  max_chars: number;
  focus_max_chars: number;
  focus_claim_threshold: number;
  focus_enabled: boolean;
  retriever_limits: Record<string, number>;
}

function renderTelemetry(lines: readonly string[]): string {
  const rendered = ["## Run telemetry", "- (Harness-measured facts about this run, not instructions)"];
  rendered.push(...lines.map((item) => `- ${item}`));
  return rendered.join("\n") + "\n";
}

function renderFocus(
  focus: FocusSetData,
  config: RenderConfig,
  budgetLines: readonly string[] | null,
): string {
  const budget = Math.max(1, config.focus_max_chars);
  const marker = "[focus truncated to character budget]";
  const lines: string[] = [];
  let used = 0;
  let truncated = false;

  const add = (text: string, isMarker = false): boolean => {
    const addition = cpLength(text) + 1;
    const reserve = isMarker ? 0 : cpLength(marker) + 1;
    if (used + addition + reserve > budget) {
      if (!isMarker) truncated = true;
      return false;
    }
    lines.push(text);
    used += addition;
    return true;
  };
  const addSection = (title: string, items: readonly FocusItemData[]): void => {
    if (!add("") || !add(`### ${title}`)) return;
    if (items.length === 0) {
      add("- none");
      return;
    }
    for (const item of items) {
      if (!add(focusLine(item))) return;
    }
  };
  add("## Focus");
  add(`reference: ${clip(focus.reference, 300) || "none"}`);
  for (const item of budgetLines ?? []) add(`budget: ${clip(item, 200)}`);
  add(`subgoal: ${focus.subgoal ? clip(focus.subgoal, 300) : "none"}`);
  addSection("Established facts", focus.established);
  addSection("Open unknowns", focus.unknowns);
  if (add("") && add("### Next focus")) {
    if (focus.next_focus === null) add("- none");
    else add(focusLine(focus.next_focus, true));
  }
  if (focus.missing.length > 0) {
    add("");
    add("missing: " + focus.missing.join(", "));
  }
  if (truncated) add(marker, true);
  return lines.join("\n") + "\n";
}

function renderBody(snapshot: Snapshot, query: string | null | undefined, config: RenderConfig): string {
  const moment = BigInt(Date.now()) * 1000n;
  const selected = retrieve(snapshot, query ?? null, config.retriever_limits, moment);
  const selectedRecords: Record<string, Fields[]> = {};
  for (const [kind, ids] of Object.entries(selected)) {
    const collection = recordOf(snapshot, kind);
    selectedRecords[kind] = ids.map((id) => collection[id]).filter((item): item is Fields => !!item);
  }
  const reactivated = reactivatedHypotheses(snapshot, moment);
  const reactivatedIds = new Set(reactivated.map((item) => String(item["id"])));
  const lines: string[] = [
    "# Red Harness World Context",
    `revision: ${snapshot.revision ?? 0}`,
    "",
  ];
  if (reactivated.length > 0) {
    lines.push(
      "## Re-opened hypotheses",
      "- (blocked earlier; a matching capability or observation is now" +
        " present - re-test only if it still applies)",
    );
    for (const hypothesis of reactivated.slice(0, config.max_ruled_out)) {
      lines.push(line(
        "re-opened",
        String(hypothesis["id"]),
        "hypothesis",
        {
          statement: hypothesis["statement"],
          blocked_by: hypothesis["blocked_by"],
          confidence: hypothesis["confidence"],
          ...(hypothesis["attributes"] as Fields ?? {}),
          ...stateMeta(hypothesis),
        },
      ));
    }
    const omitted = reactivated.length - config.max_ruled_out;
    if (omitted > 0) lines.push(`- (${omitted} more re-opened hypotheses omitted)`);
    lines.push("");
  }
  lines.push("## Goals");

  const goals = [...(selectedRecords["goals"] ?? [])].sort((a, b) => {
    const left = Number(a["priority"] ?? 0);
    const right = Number(b["priority"] ?? 0);
    if (left !== right) return right - left;
    return compareIds(a, b);
  });
  if (goals.length > 0) {
    for (const goal of goals) {
      lines.push(line(
        String(goal["status"]),
        String(goal["id"]),
        "goal",
        {
          description: goal["description"],
          priority: goal["priority"],
          parent_id: goal["parent_id"],
          ...(goal["attributes"] as Fields ?? {}),
          ...stateMeta(goal),
        },
      ));
    }
  } else {
    lines.push("- none");
  }

  lines.push("", "## Entities");
  const entities = [...(selectedRecords["entities"] ?? [])].sort(compareIds);
  if (entities.length > 0) {
    for (const entity of entities) {
      lines.push(line(
        "entity",
        String(entity["id"]),
        String(entity["type"]),
        {...(entity["attributes"] as Fields ?? {}), ...stateMeta(entity)},
      ));
    }
  } else {
    lines.push("- none");
  }

  lines.push("", "## Capabilities");
  const capabilities = [...(selectedRecords["capabilities"] ?? [])].sort(compareIds);
  if (capabilities.length > 0) {
    for (const capability of capabilities) {
      lines.push(line(
        "capability",
        String(capability["id"]),
        String(capability["type"]),
        {
          subject: capability["subject"],
          scope: capability["scope"],
          ...(capability["attributes"] as Fields ?? {}),
          ...stateMeta(capability),
        },
      ));
    }
  } else {
    lines.push("- none");
  }

  lines.push("", "## Open hypotheses");
  let hypotheses = [...(selectedRecords["hypotheses"] ?? [])].sort((a, b) => {
    const left = Number(a["confidence"] ?? 0);
    const right = Number(b["confidence"] ?? 0);
    if (left !== right) return right - left;
    return compareIds(a, b);
  });
  hypotheses = hypotheses.filter((item) =>
    item["status"] === "open" || item["status"] === "supported"
  );
  if (hypotheses.length > 0) {
    for (const hypothesis of hypotheses) {
      lines.push(line(
        String(hypothesis["status"]),
        String(hypothesis["id"]),
        "hypothesis",
        {
          statement: hypothesis["statement"],
          confidence: hypothesis["confidence"],
          ...(hypothesis["attributes"] as Fields ?? {}),
          ...stateMeta(hypothesis),
        },
      ));
    }
  } else {
    lines.push("- none");
  }

  let ruledOut = valuesOf(snapshot, "hypotheses").filter((item) => {
    const status = item["status"];
    return (status === "refuted" || status === "superseded") &&
      isValidAt(item, moment) && !reactivatedIds.has(String(item["id"]));
  });
  const unconfirmed = ruledOut.filter((item) => {
    const trust = trustOf(item);
    return trust !== "evidence" && trust !== "verified";
  });
  const unconfirmedIds = new Set(unconfirmed.map((item) => String(item["id"])));
  ruledOut = ruledOut.filter((item) => !unconfirmedIds.has(String(item["id"])));
  if (ruledOut.length > 0) {
    ruledOut.sort(compareIds);
    ruledOut.sort((a, b) => {
      const left = a["observed_at"] != null ? instantMicros(a["observed_at"]) : -(1n << 80n);
      const right = b["observed_at"] != null ? instantMicros(b["observed_at"]) : -(1n << 80n);
      return left < right ? 1 : left > right ? -1 : 0;
    });
    lines.push("", "## Ruled out");
    for (const hypothesis of ruledOut.slice(0, config.max_ruled_out)) {
      lines.push(line(
        String(hypothesis["status"]),
        String(hypothesis["id"]),
        "hypothesis",
        {
          statement: hypothesis["statement"],
          confidence: hypothesis["confidence"],
          ...(hypothesis["attributes"] as Fields ?? {}),
          ...stateMeta(hypothesis),
        },
      ));
    }
    const omitted = ruledOut.length - config.max_ruled_out;
    if (omitted > 0) lines.push(`- (${omitted} more ruled-out hypotheses omitted)`);
  }

  if (unconfirmed.length > 0) {
    lines.push(
      "",
      "## Unconfirmed negatives",
      "- (your own earlier conclusions, not verified facts - a miss" +
        " is not proof; re-open any of these when coverage was thin)",
    );
    for (const hypothesis of unconfirmed.slice(0, config.max_ruled_out)) {
      lines.push(line(
        String(hypothesis["status"]),
        String(hypothesis["id"]),
        "hypothesis",
        {
          statement: hypothesis["statement"],
          ...stateMeta(hypothesis),
        },
      ));
    }
  }

  lines.push("", "## Artifacts");
  const artifacts = [...(selectedRecords["artifacts"] ?? [])].sort(compareIds);
  if (artifacts.length > 0) {
    for (const artifact of artifacts) {
      lines.push(line(
        "artifact",
        String(artifact["id"]),
        String(artifact["type"]),
        {
          uri: artifact["uri"],
          ...(artifact["attributes"] as Fields ?? {}),
          ...stateMeta(artifact),
        },
      ));
    }
  } else {
    lines.push("- none");
  }

  const allObservations = valuesOf(snapshot, "observations").filter((item) => isValidAt(item, moment));
  const semanticAll = allObservations.filter((item) => !isBookkeepingRecord(item));
  const bookkeeping = allObservations.filter(isBookkeepingRecord);
  lines.push("", "## Observations");
  semanticAll.sort(compareIds);
  const semantic = semanticAll.slice(-config.max_observations);
  if (semantic.length > 0) {
    for (const observation of semantic) {
      lines.push(line(
        "observation",
        String(observation["id"]),
        String(observation["type"]),
        {
          confidence: observation["confidence"],
          source: observation["source"],
          ...(observation["content"] as Fields ?? {}),
          ...stateMeta(observation),
        },
        evidenceLabel(observation),
      ));
    }
  } else {
    lines.push("- none");
  }
  if (bookkeeping.length > 0) {
    const failed = bookkeeping.filter((item) => {
      const content = item["content"];
      return content && typeof content === "object" &&
        String((content as Fields)["status"]) === "failed";
    }).length;
    lines.push(
      `- (${bookkeeping.length} tool executions omitted; ${failed} failed. ` +
        "See Actions for the call tally.)",
    );
  }

  lines.push("", "## Actions");
  const actions = valuesOf(snapshot, "actions")
    .filter((item) => isValidAt(item, moment))
    .sort(compareIds);
  if (actions.length > 0) {
    const tally = new Map<string, number>();
    for (const action of actions) {
      const key = String(action["status"]);
      tally.set(key, (tally.get(key) ?? 0) + 1);
    }
    const tallyText = [...tally.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([status, count]) => `${count} ${status}`).join(", ");
    lines.push(`- ${actions.length} recorded: ${tallyText}`);
    for (const action of actions.slice(-RECENT_ACTION_LINES)) {
      const payload: Fields = {target: action["target"]};
      const attributes = action["attributes"];
      const duration = attributes && typeof attributes === "object"
        ? (attributes as Fields)["duration_ms"]
        : undefined;
      if (duration !== null && duration !== undefined) payload["duration_ms"] = duration;
      const filtered: Fields = {};
      for (const [key, value] of Object.entries(payload)) {
        if (value !== null && value !== undefined) filtered[key] = value;
      }
      lines.push(line(
        String(action["status"]),
        String(action["id"]),
        String(action["type"]),
        {...filtered, ...stateMeta(action)},
      ));
    }
    const omitted = actions.length - RECENT_ACTION_LINES;
    if (omitted > 0) lines.push(`- (${omitted} earlier calls omitted; the tally above counts them)`);
  } else {
    lines.push("- none");
  }

  lines.push("", "## Constraints");
  const constraints = [...(selectedRecords["constraints"] ?? [])].sort(compareIds);
  if (constraints.length > 0) {
    for (const constraint of constraints) {
      lines.push(line(
        String(constraint["status"]),
        String(constraint["id"]),
        String(constraint["type"]),
        {
          description: constraint["description"],
          scope: constraint["scope"],
          ...(constraint["attributes"] as Fields ?? {}),
          ...stateMeta(constraint),
        },
      ));
    }
  } else {
    lines.push("- none");
  }

  lines.push("", "## Failures");
  const failures = [...(selectedRecords["failures"] ?? [])].sort(compareIds)
    .slice(-config.max_failures);
  if (failures.length > 0) {
    for (const failure of failures) {
      lines.push(line(
        "failure",
        String(failure["id"]),
        String(failure["type"]),
        {
          message: failure["message"],
          action_id: failure["action_id"],
          recoverable: failure["recoverable"],
          ...(failure["attributes"] as Fields ?? {}),
          ...stateMeta(failure),
        },
      ));
    }
  } else {
    lines.push("- none");
  }

  lines.push("", "## Relations");
  const relations = [...(selectedRecords["relations"] ?? [])].sort(compareIds)
    .slice(-config.max_relations);
  if (relations.length > 0) {
    for (const relation of relations) {
      lines.push(line(
        "relation",
        String(relation["id"]),
        String(relation["type"]),
        {
          source: relation["source"],
          target: relation["target"],
          ...(relation["attributes"] as Fields ?? {}),
          ...stateMeta(relation),
        },
      ));
    }
  } else {
    lines.push("- none");
  }

  lines.push(
    "",
    "Use this as durable task state, not as ground truth. Observations and " +
      "hypotheses may be incomplete, stale, or conflicting.",
  );
  const rendered = lines.join("\n") + "\n";
  if (cpLength(rendered) <= config.max_chars) return rendered;

  const marker = "[context truncated to character budget]";
  const compactLines: string[] = [];
  let index = 0;
  while (index < lines.length) {
    if (lines[index]!.startsWith("## ") && index + 1 < lines.length &&
        lines[index + 1] === "- none") {
      index += 2;
      continue;
    }
    compactLines.push(lines[index]!);
    index += 1;
  }
  const kept: string[] = [];
  let used = 0;
  for (const current of compactLines) {
    const addition = cpLength(current) + 1;
    if (used + addition + cpLength(marker) + 1 <= config.max_chars) {
      kept.push(current);
      used += addition;
      continue;
    }
    if (current.startsWith("- ") && used + cpLength(marker) + 8 < config.max_chars) {
      const available = config.max_chars - used - cpLength(marker) - 6;
      kept.push(cpSlice(current, available).trimEnd() + " …");
      used += cpLength(kept[kept.length - 1]!) + 1;
    }
    break;
  }
  kept.push(marker);
  return kept.join("\n") + "\n";
}


export function configureContext(input: RenderConfig & {token_budget?: number | null}): RenderConfig {
  const config: RenderConfig = {
    max_observations: input.max_observations,
    max_failures: input.max_failures,
    max_ruled_out: input.max_ruled_out,
    max_relations: input.max_relations,
    max_chars: input.max_chars,
    focus_max_chars: input.focus_max_chars,
    focus_claim_threshold: input.focus_claim_threshold,
    focus_enabled: input.focus_enabled,
    retriever_limits: input.retriever_limits,
  };
  const budget = input.token_budget;
  if (budget !== null && budget !== undefined) {
    if (!(budget >= 1)) {
      const error = new Error("token_budget must be a positive number of tokens");
      error.name = "ValueError";
      throw error;
    }
    const totalChars = budget * CHARS_PER_TOKEN;
    config.focus_max_chars = Math.min(config.focus_max_chars, Math.floor(totalChars / 4));
    config.max_chars = Math.min(config.max_chars, totalChars - config.focus_max_chars);
  }
  return config;
}

export interface RenderOptions {
  query?: string | null;
  focus?: FocusSetData | null;
  budget?: readonly string[] | null;
  telemetry?: readonly string[] | null;
}

export function render(
  snapshot: Snapshot,
  config: RenderConfig,
  options: RenderOptions,
): string {
  const body = renderBody(snapshot, options.query ?? null, config);
  const blocks: string[] = [];
  if (options.focus && config.focus_enabled) {
    blocks.push(renderFocus(options.focus, config, options.budget ?? null));
  }
  if (options.telemetry && options.telemetry.length > 0) {
    blocks.push(renderTelemetry(options.telemetry));
  }
  blocks.push(body);
  return blocks.join("\n");
}

export function buildFocusFor(snapshot: Snapshot, request: FocusRequestFields, moment: bigint): FocusSetData {
  return buildFocus(snapshot, request, moment);
}

export function defaultFocusRequest(reference: string, subgoal: string | null, claimThreshold: number): FocusRequestFields {
  return {
    reference,
    subgoal,
    claim_threshold: claimThreshold,
    max_established: 8,
    max_unknowns: 5,
  };
}

