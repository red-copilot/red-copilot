export type Fields = Record<string, unknown>;

function isRecord(value: unknown): value is Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function present(value: unknown): boolean {
  return value !== null && value !== undefined;
}

function truthy(value: unknown): boolean {
  if (value === null || value === undefined || value === false) return false;
  if (typeof value === "string") return value.length > 0;
  if (typeof value === "number") return value !== 0 && !Number.isNaN(value);
  return Boolean(value);
}

function codePointLength(value: string): number {
  return Array.from(value).length;
}

function uniqueReasons(reasons: readonly unknown[]): string[] {
  const result: string[] = [];
  for (const reason of reasons) {
    const text = String(reason);
    if (!result.includes(text)) result.push(text);
  }
  return result;
}

function verdictPayload(input: {
  run_id: string;
  action_id: string;
  revision: number;
  execution_status: string;
  status: string;
  expected: string | null;
  actual: string | null;
  captured_at: string;
  evidence?: unknown[];
  reasons?: readonly unknown[];
  observation?: Fields | null;
}): Fields {
  const reasons = uniqueReasons(input.reasons ?? []);
  const observation = input.observation ?? null;
  return {
    run_id: input.run_id,
    action_id: input.action_id,
    producer: "harness_verifier",
    captured_at: input.captured_at,
    world_revision: input.revision,
    execution_status: input.execution_status,
    status: input.status,
    expected_observation: input.expected,
    actual_observation: input.actual,
    observation,
    evidence: input.evidence ?? [],
    replan_required:
      input.status === "contradicted" ||
      reasons.includes("action_failed") ||
      reasons.includes("stale_evidence_revision"),
    replan_reasons: reasons,
  };
}

function isoRank(value: unknown): number {
  if (typeof value !== "string") return 0;
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) return 0;
  const fraction = /\.(\d+)/.exec(value);
  const micros = fraction === null
    ? 0
    : Number((fraction[1] + "000000").slice(0, 6));
  const seconds = Math.floor(ms / 1000);
  return seconds * 1_000_000 + micros;
}

function latestObservation(
  observations: readonly Fields[],
  runId: string,
  revision: number | null,
): Fields | null {
  const candidates = observations.filter(
    (item) =>
      item["run_id"] === runId &&
      (revision === null || Number(item["world_revision"]) <= revision),
  );
  if (candidates.length === 0) return null;
  let best = candidates[0] as Fields;
  let bestRevision = Number(best["world_revision"]);
  let bestCaptured = isoRank(best["captured_at"]);
  for (let index = 1; index < candidates.length; index += 1) {
    const candidate = candidates[index] as Fields;
    const candidateRevision = Number(candidate["world_revision"]);
    const candidateCaptured = isoRank(candidate["captured_at"]);
    if (
      candidateRevision > bestRevision ||
      (candidateRevision === bestRevision && candidateCaptured >= bestCaptured)
    ) {
      best = candidate;
      bestRevision = candidateRevision;
      bestCaptured = candidateCaptured;
    }
  }
  return best;
}

export function verifyAction(input: Fields): Fields | null {
  const runId = String(input["run_id"] ?? "");
  const expectedRaw = input["expected_observation"];
  const expected = typeof expectedRaw === "string" ? expectedRaw : null;
  const actualRaw = input["actual_observation"];
  const actual = typeof actualRaw === "string" ? actualRaw : null;
  const lastAction: Fields = isRecord(input["last_action"]) ? input["last_action"] : {};
  const actionId = lastAction["tool_call_id"];
  if (typeof actionId !== "string" || !actionId || codePointLength(actionId) > 256) {
    return null;
  }

  const rawExecution = lastAction["status"];
  const executionStatus =
    rawExecution === "succeeded" || rawExecution === "failed" ? rawExecution : "unknown";

  const reasons: string[] = [];
  const plannedRaw = input["planned_world_revision"];
  const currentRaw = input["current_world_revision"];
  const evidenceRaw = input["evidence_world_revision"];
  const planned = present(plannedRaw) ? Number(plannedRaw) : null;
  const current = present(currentRaw) ? Number(currentRaw) : null;
  const evidence = present(evidenceRaw) ? Number(evidenceRaw) : null;
  const revision = current !== null ? current : planned !== null ? planned : 0;
  const trustedRevision = evidence !== null ? evidence : current;

  const worldRevisionChanged =
    planned !== null && current !== null && planned !== current;
  if (worldRevisionChanged) reasons.push("world_revision_changed");

  const capturedAt = String(input["captured_at"] ?? "");
  if (executionStatus === "failed") {
    return verdictPayload({
      run_id: runId,
      action_id: actionId,
      revision,
      execution_status: "failed",
      status: "pending",
      expected,
      actual,
      captured_at: capturedAt,
      reasons: ["action_failed"],
    });
  }

  const trusted: Fields = isRecord(input["trusted_verdict"]) ? input["trusted_verdict"] : {};
  const trustedVerdict = isRecord(input["trusted_verdict"]) ? trusted : null;
  if (trustedVerdict !== null) {
    const verdict = trustedVerdict;
    const verdictEvidence = Array.isArray(verdict["evidence"])
      ? (verdict["evidence"] as unknown[]).filter((item): item is Fields => isRecord(item))
      : [];
    const refsMatch =
      verdictEvidence.length > 0 &&
      verdictEvidence.every(
        (ref) =>
          ref["run_id"] === runId &&
          ref["action_id"] === actionId &&
          ref["producer"] === verdict["producer"] &&
          trustedRevision !== null &&
          Number(ref["world_revision"]) === trustedRevision,
      );
    const producer = verdict["producer"];
    const verdictMatches =
      verdict["run_id"] === runId &&
      verdict["action_id"] === actionId &&
      (producer === "tool_adapter" ||
        producer === "task_verifier" ||
        producer === "benchmark_evaluator") &&
      verdict["execution_status"] === "succeeded" &&
      trustedRevision !== null &&
      Number(verdict["world_revision"]) === trustedRevision &&
      refsMatch;
    if (verdictMatches) {
      const verdictReasons = Array.isArray(verdict["replan_reasons"])
        ? [...(verdict["replan_reasons"] as unknown[])]
        : [];
      if (verdict["status"] === "contradicted") {
        verdictReasons.push("trusted_evidence_contradicted");
      }
      const verdictActual = truthy(verdict["actual_observation"])
        ? (verdict["actual_observation"] as string)
        : actual;
      return verdictPayload({
        run_id: runId,
        action_id: actionId,
        revision: trustedRevision as number,
        execution_status: "succeeded",
        status: String(verdict["status"]),
        expected,
        actual: verdictActual,
        captured_at: capturedAt,
        evidence: verdictEvidence,
        reasons: verdictReasons,
      });
    }
    const hasStaleRevision =
      trustedRevision !== null &&
      (Number(verdict["world_revision"]) !== trustedRevision ||
        verdictEvidence.some(
          (ref) => Number(ref["world_revision"]) !== trustedRevision,
        ));
    if (
      verdict["run_id"] === runId &&
      verdict["action_id"] === actionId &&
      hasStaleRevision
    ) {
      return verdictPayload({
        run_id: runId,
        action_id: actionId,
        revision: trustedRevision !== null ? trustedRevision : revision,
        execution_status: executionStatus,
        status: "pending",
        expected,
        actual: truthy(verdict["actual_observation"])
          ? (verdict["actual_observation"] as string)
          : actual,
        captured_at: capturedAt,
        reasons: ["stale_evidence_revision"],
      });
    }
  }

  if (expected === null) return null;

  const observationList = Array.isArray(input["observations"])
    ? (input["observations"] as unknown[]).filter((item): item is Fields => isRecord(item))
    : [];
  const observation = latestObservation(observationList, runId, revision);
  if (observation === null) {
    reasons.push("observation_unavailable");
    return verdictPayload({
      run_id: runId,
      action_id: actionId,
      revision,
      execution_status: executionStatus,
      status: "unavailable",
      expected,
      actual,
      captured_at: capturedAt,
      reasons,
    });
  }
  reasons.push("observation_recorded");
  return verdictPayload({
    run_id: runId,
    action_id: actionId,
    revision,
    execution_status: executionStatus,
    status: "pending",
    expected,
    actual: String(observation["summary"] ?? ""),
    captured_at: capturedAt,
    observation,
    reasons,
  });
}
