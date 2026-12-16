import {
  ValueError,
  RuntimeError,
  asNumber,
  isRecord,
} from "./util.mts";
import type {Fields} from "./util.mts";

export const MAX_CHECKPOINT_BYTES = 8 * 1024 * 1024;

export type BudgetUsageEntry = readonly [string, boolean, boolean];

export function validateBudgetUsageTypes(
  entries: readonly BudgetUsageEntry[] | null,
  counters: readonly string[],
): void {
  if (entries === null) return;
  for (const entry of entries) {
    if (entry[1]) {
      throw new ValueError("checkpoint budget usage must contain numeric values");
    }
  }
  const counterSet = new Set(counters);
  for (const entry of entries) {
    if (counterSet.has(entry[0]) && entry[2]) {
      throw new ValueError("checkpoint token and call usage must be integers");
    }
  }
}

export function validateRecoveryData(
  finite: readonly (readonly [boolean, boolean])[],
  actionIds: readonly (string | false | null)[],
): void {
  if (finite.some(([isFinite, negative]) => !isFinite || negative)) {
    throw new ValueError("checkpoint budget usage must be finite and non-negative");
  }
  const seen = new Set<string>();
  for (const actionId of actionIds) {
    if (actionId === null) continue;
    if (typeof actionId !== "string" || actionId.length === 0) {
      throw new ValueError("checkpoint action IDs must be non-empty strings");
    }
    if (seen.has(actionId)) {
      throw new ValueError("checkpoint pending action IDs must be unique");
    }
    seen.add(actionId);
  }
}

export function serializeCheckpoint(record: Fields): string {
  return `${JSON.stringify(record, null, 2)}\n`;
}

export function encodeCheckpoint(record: Fields): string {
  const payload = serializeCheckpoint(record);
  if (Buffer.byteLength(payload, "utf8") > MAX_CHECKPOINT_BYTES) {
    throw new ValueError("checkpoint exceeds the 8 MiB recovery limit");
  }
  return payload;
}

export function migrateCheckpoint(data: unknown): unknown {
  if (!isRecord(data) || data["schema_version"] !== "harness/checkpoint/v1") return data;
  const migrated: Fields = {...data, schema_version: "harness/checkpoint/v2"};
  const pending = data["pending_actions"];
  if (Array.isArray(pending)) {
    migrated["pending_actions"] = pending.map((action) => {
      if (!isRecord(action) || Object.prototype.hasOwnProperty.call(action, "tool_call_id")) {
        return action;
      }
      const legacyId = action["id"];
      if (typeof legacyId === "string" && legacyId) {
        return {...action, tool_call_id: legacyId};
      }
      return action;
    });
  }
  return migrated;
}

export interface SessionRecordInput {
  run_id: string;
  world_revision: number;
  cursor: Fields;
  active_actions: Fields | null;
  last_action: Fields | null;
  budget_used: Fields | null;
  usage_metrics: Fields | null;
  processed_event_ids: Fields | null;
  progress_event_count: number | null;
}

export function buildSessionRecord(input: SessionRecordInput): Fields {
  const active = isRecord(input.active_actions) ? input.active_actions : {};
  let pending = Object.values(active)
    .filter((action): action is Fields => isRecord(action))
    .map((action) => ({...action}));
  const last = input.last_action;
  if (pending.length === 0 && isRecord(last) && last["status"] === "running") {
    pending = [{...last}];
  }
  let budgetUsed: Fields = {};
  if (input.budget_used !== null && input.budget_used !== undefined) {
    budgetUsed = input.budget_used;
  } else if (input.usage_metrics !== null && input.usage_metrics !== undefined) {
    budgetUsed = input.usage_metrics;
  } else {
    budgetUsed = {};
  }
  const cursor = input.cursor;
  const record: Fields = {
    schema_version: "harness/checkpoint/v2",
    run_id: input.run_id,
    world_revision: input.world_revision,
    event_offset: asNumber(cursor["event_offset"]),
    feedback_offset: asNumber(cursor["feedback_offset"]),
    gateway_event_offset: asNumber(cursor["gateway_event_offset"] ?? 0),
    budget_used: budgetUsed,
    pending_actions: pending,
    agent_session_id: cursor["session_id"] ?? null,
    session_checkpoint_id: cursor["id"] ?? null,
    processed_event_ids: isRecord(input.processed_event_ids)
      ? input.processed_event_ids
      : {},
    progress_event_count: input.progress_event_count ?? null,
  };
  const encodedSize = Buffer.byteLength(serializeCheckpoint(record), "utf8");
  if (encodedSize > MAX_CHECKPOINT_BYTES && Object.keys(record["processed_event_ids"] as Fields).length > 0) {
    const entries = Object.entries(record["processed_event_ids"] as Fields);
    let low = 0;
    let high = entries.length;
    while (low < high) {
      const middle = Math.floor((low + high) / 2);
      const candidate = {
        ...record,
        processed_event_ids: Object.fromEntries(entries.slice(middle)),
      };
      const candidateSize = Buffer.byteLength(serializeCheckpoint(candidate), "utf8");
      if (candidateSize <= MAX_CHECKPOINT_BYTES) {
        high = middle;
      } else {
        low = middle + 1;
      }
    }
    record["processed_event_ids"] = Object.fromEntries(entries.slice(low));
  }
  return record;
}

export function checkRecoveryCheckpoint(
  checkpoint: Fields,
  runIdExpected: string,
  currentWorldRevision: number | null,
): void {
  if (checkpoint["run_id"] !== runIdExpected) {
    throw new ValueError("checkpoint run ID mismatch");
  }
  if (
    currentWorldRevision !== null &&
    checkpoint["world_revision"] !== currentWorldRevision
  ) {
    throw new ValueError("checkpoint world revision mismatch");
  }
  const pending = Array.isArray(checkpoint["pending_actions"])
    ? checkpoint["pending_actions"].filter((action): action is Fields => isRecord(action))
    : [];
  if (pending.some((action) => action["status"] === "unknown")) {
    throw new RuntimeError("unknown action effects require explicit resolution");
  }
  if (pending.length > 0) {
    throw new RuntimeError("unresolved actions require manual reconciliation");
  }
}

export interface RecoveryProgressResult {
  skew: number;
  checkpoint_event_count: number | null;
  progress_event_count: number;
}

export function checkRecoveryProgress(
  checkpoint: Fields,
  progress: Fields,
): RecoveryProgressResult {
  const active = progress["active_actions"];
  const last = progress["last_action"];
  if (
    (isRecord(active) && Object.keys(active).length > 0) ||
    (isRecord(last) && last["status"] === "running")
  ) {
    throw new RuntimeError("unresolved actions remain in progress ledger");
  }
  const checkpointCount = checkpoint["progress_event_count"];
  const checkpointEventCount = typeof checkpointCount === "number" ? checkpointCount : null;
  const progressCount = asNumber(progress["event_count"] ?? 0);
  const skew = checkpointEventCount === null ? 0 : progressCount - checkpointEventCount;
  const processed = isRecord(checkpoint["processed_event_ids"])
    ? checkpoint["processed_event_ids"]
    : {};
  const lastEventId = progress["last_event_id"];
  if (
    typeof lastEventId === "string" &&
    lastEventId.length > 0 &&
    !Object.prototype.hasOwnProperty.call(processed, lastEventId) &&
    skew !== 1
  ) {
    throw new RuntimeError("progress ledger contains events newer than its checkpoint");
  }
  if (checkpointEventCount !== null && skew !== 0 && skew !== 1) {
    throw new RuntimeError("progress and checkpoint event counts do not match");
  }
  return {
    skew,
    checkpoint_event_count: checkpointEventCount,
    progress_event_count: progressCount,
  };
}

export interface ReconcileInput {
  checkpoint: Fields;
  progress: Fields;
  outcomes: Fields;
  run_id_expected: string;
  terminal: boolean;
  report_exists: boolean;
  prior_report: Fields | null;
  reconciled_at: string;
}

export interface ReconcileResult {
  mode: "prior" | "recorded" | "updated";
  reconciliation: Fields;
  updates: Fields | null;
  unresolved: Fields[] | null;
}

function makeReconciliation(
  runId: string,
  outcomes: Fields,
  reconciledAt: string,
): Fields {
  return {run_id: runId, reconciled_at: reconciledAt, outcomes};
}

function sameOutcomes(left: unknown, right: Fields): boolean {
  if (!isRecord(left)) return false;
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length !== rightKeys.length) return false;
  return leftKeys.every(
    (key) =>
      Object.prototype.hasOwnProperty.call(right, key) && left[key] === right[key],
  );
}

export function reconcilePendingActions(input: ReconcileInput): ReconcileResult {
  if (Object.keys(input.outcomes).length === 0) {
    throw new ValueError("at least one pending action outcome is required");
  }
  if (input.terminal) {
    throw new ValueError("terminal runs cannot be reconciled");
  }
  const checkpoint = input.checkpoint;
  if (checkpoint["run_id"] !== input.run_id_expected) {
    throw new ValueError("checkpoint run ID mismatch");
  }
  const progress = input.progress;
  const pending = Array.isArray(checkpoint["pending_actions"])
    ? checkpoint["pending_actions"].filter((action): action is Fields => isRecord(action))
    : [];
  const pendingIds = new Set(
    pending
      .map((action) => action["tool_call_id"])
      .filter((value): value is string => typeof value === "string"),
  );
  if (pendingIds.size === 0) {
    if (input.report_exists) {
      const prior = input.prior_report;
      if (
        prior === null ||
        prior["run_id"] !== checkpoint["run_id"] ||
        !sameOutcomes(prior["outcomes"], input.outcomes)
      ) {
        throw new ValueError("checkpoint has no pending actions for the supplied outcomes");
      }
      return {
        mode: "prior",
        reconciliation: prior,
        updates: null,
        unresolved: null,
      };
    }
    const reconciled = isRecord(progress["reconciled_actions"])
      ? progress["reconciled_actions"]
      : {};
    const matches = Object.entries(input.outcomes).every(
      ([key, value]) => reconciled[key] === value,
    );
    if (!matches) {
      throw new ValueError("checkpoint has no identifiable pending actions");
    }
    return {
      mode: "recorded",
      reconciliation: makeReconciliation(
        String(checkpoint["run_id"]),
        input.outcomes,
        input.reconciled_at,
      ),
      updates: null,
      unresolved: null,
    };
  }
  const outcomeKeys = Object.keys(input.outcomes);
  if (
    outcomeKeys.length !== pendingIds.size ||
    !outcomeKeys.every((key) => pendingIds.has(key))
  ) {
    throw new ValueError("reconciliation outcomes must match pending action IDs exactly");
  }
  const activeActions: Fields = isRecord(progress["active_actions"])
    ? {...progress["active_actions"]}
    : {};
  const reconciled: Fields = isRecord(progress["reconciled_actions"])
    ? {...progress["reconciled_actions"]}
    : {};
  const lastAction: Fields = isRecord(progress["last_action"])
    ? {...progress["last_action"]}
    : {};
  let executionSucceeded = asNumber(progress["execution_succeeded"] ?? 0);
  let noProgressCount = asNumber(progress["no_progress_count"] ?? 0);
  let failureCount = asNumber(progress["failure_count"] ?? 0);
  const lastId = lastAction["tool_call_id"];
  let lastActionChanged = false;
  for (const [callId, rawOutcome] of Object.entries(input.outcomes)) {
    const outcome = String(rawOutcome);
    delete activeActions[callId];
    if (Object.prototype.hasOwnProperty.call(reconciled, callId)) {
      const previous = reconciled[callId];
      if (previous === outcome) continue;
      if (previous !== "unknown" || outcome === "unknown") {
        throw new ValueError(`action ${callId} was already reconciled differently`);
      }
    }
    reconciled[callId] = outcome;
    if (callId === lastId) {
      lastAction["status"] = outcome;
      lastActionChanged = true;
    }
    if (outcome === "succeeded") {
      executionSucceeded += 1;
      noProgressCount += 1;
    } else if (outcome === "failed") {
      failureCount += 1;
      noProgressCount += 1;
    }
  }
  const unresolved = pending
    .filter((action) => input.outcomes[String(action["tool_call_id"])] === "unknown")
    .map((action) => ({...action, status: "unknown"}));
  const updates: Fields = {
    active_actions: activeActions,
    reconciled_actions: reconciled,
    execution_succeeded: executionSucceeded,
    no_progress_count: noProgressCount,
    failure_count: failureCount,
  };
  if (lastActionChanged) updates["last_action"] = lastAction;
  return {
    mode: "updated",
    reconciliation: makeReconciliation(
      String(checkpoint["run_id"]),
      input.outcomes,
      input.reconciled_at,
    ),
    updates,
    unresolved,
  };
}
