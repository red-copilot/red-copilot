import {createHash} from "node:crypto";
import {isRecord} from "./util.mts";
import {TrustViolation, ValueError, isAgentProducer} from "./events.mts";

export const VERIFIED = "verified";
export const REFUTED = "refuted";
export const INCONCLUSIVE = "inconclusive";

export const VerdictStatus = {
  VERIFIED,
  REFUTED,
  INCONCLUSIVE,
} as const;
export type VerdictStatus = typeof VerdictStatus[keyof typeof VerdictStatus];

const DEFAULT_AUTHORIZED_PRODUCERS = ["harness.verifier", "harness.evaluator"];

export interface Claim {
  claim_id: string;
  producer: string;
  text: string;
}

export function claimFromPayload(payload: Record<string, unknown>): Claim {
  return {
    claim_id: String(payload["claim_id"] ?? ""),
    producer: String(payload["producer"] ?? ""),
    text: String(payload["text"] ?? ""),
  };
}

export interface Observation {
  observation_id: string;
  producer: string;
  kind: string;
  payload: Record<string, unknown>;
}

export function observationFromPayload(payload: Record<string, unknown>): Observation {
  const raw = payload["payload"] ?? {};
  return {
    observation_id: String(payload["observation_id"] ?? ""),
    producer: String(payload["producer"] ?? ""),
    kind: String(payload["kind"] ?? ""),
    payload: isRecord(raw) ? {...raw} : {value: raw},
  };
}

export interface Evidence {
  evidence_id: string;
  proposition: string;
  observations: readonly string[];
  producer: string;
  supports: boolean;
}

export function evidenceFromPayload(payload: Record<string, unknown>): Evidence {
  const raw = payload["observations"] ?? [];
  const observations = Array.isArray(raw) ? raw.map((item) => String(item)) : [];
  return {
    evidence_id: String(payload["evidence_id"] ?? ""),
    proposition: String(payload["proposition"] ?? ""),
    observations,
    producer: String(payload["producer"] ?? ""),
    supports: Boolean(payload["supports"] ?? false),
  };
}

export interface Verdict {
  verdict_id: string;
  proposition: string;
  status: VerdictStatus;
  evidence: readonly string[];
  authority: string;
  reason: string;
}

export function verdictAsPayload(verdict: Verdict): Record<string, unknown> {
  return {
    verdict_id: verdict.verdict_id,
    proposition: verdict.proposition,
    status: String(verdict.status),
    evidence: [...verdict.evidence],
    authority: verdict.authority,
    reason: verdict.reason,
  };
}

function normalizeStatus(raw: unknown): VerdictStatus {
  if (raw === VERIFIED || raw === REFUTED || raw === INCONCLUSIVE) return raw;
  return INCONCLUSIVE;
}

export function verdictFromPayload(payload: Record<string, unknown>): Verdict {
  const raw = payload["evidence"] ?? [];
  return {
    verdict_id: String(payload["verdict_id"] ?? ""),
    proposition: String(payload["proposition"] ?? ""),
    status: normalizeStatus(String(payload["status"] ?? INCONCLUSIVE)),
    evidence: Array.isArray(raw) ? raw.map((item) => String(item)) : [],
    authority: String(payload["authority"] ?? ""),
    reason: String(payload["reason"] ?? ""),
  };
}

export function validateAuthority(
  authorityId: unknown,
  producers: unknown = DEFAULT_AUTHORIZED_PRODUCERS,
): {authority_id: string; producers: string[]} {
  if (typeof authorityId !== "string" || !authorityId) {
    throw new ValueError("authority_id is required");
  }
  if (!Array.isArray(producers) || producers.some((item) => typeof item !== "string")) {
    throw new ValueError("producers must be strings");
  }
  const unique = Array.from(new Set(producers as string[]));
  if (unique.length === 0) {
    throw new ValueError("an authority needs at least one authorized producer");
  }
  return {authority_id: authorityId, producers: unique};
}

export class VerdictAuthority {
  readonly authority_id: string;
  readonly producers: ReadonlySet<string>;

  constructor(authorityId: string, producers: readonly string[] = DEFAULT_AUTHORIZED_PRODUCERS) {
    const checked = validateAuthority(authorityId, [...producers]);
    this.authority_id = checked.authority_id;
    this.producers = new Set(checked.producers);
  }

  decide(
    proposition: string,
    evidence: readonly Evidence[],
    observations: ReadonlyMap<string, Observation> | Record<string, Observation>,
  ): Verdict {
    if (typeof proposition !== "string" || !proposition) {
      throw new ValueError("proposition is required");
    }
    const lookup = (key: string): Observation | undefined => {
      if (observations instanceof Map) return observations.get(key);
      return (observations as Record<string, Observation>)[key];
    };
    const usable: Evidence[] = [];
    let reason = "no_evidence";
    for (const item of evidence) {
      if (!this.producers.has(item.producer)) {
        throw new TrustViolation(
          `evidence producer '${item.producer}' is not authorized for '${this.authority_id}'`,
        );
      }
      if (item.proposition !== proposition) continue;
      if (item.observations.length === 0) {
        reason = "evidence_without_observation";
        continue;
      }
      const missing = item.observations.filter((key) => {
        const observation = lookup(key);
        return observation === undefined || observation.observation_id !== key;
      });
      if (missing.length > 0) {
        reason = `missing_observation:${missing[0]}`;
        continue;
      }
      const agentObservation = item.observations.some((obsId) => {
        const observation = lookup(obsId);
        return observation !== undefined && isAgentProducer(observation.producer);
      });
      if (agentObservation) {
        throw new TrustViolation("agent output cannot be referenced as observation");
      }
      usable.push(item);
    }
    if (usable.length === 0) {
      return this.buildVerdict(proposition, INCONCLUSIVE, [], reason);
    }
    const supports = new Set(usable.map((item) => item.supports));
    if (supports.size > 1) {
      return this.buildVerdict(proposition, INCONCLUSIVE, usable, "contradictory");
    }
    const status = supports.has(true) ? VERIFIED : REFUTED;
    return this.buildVerdict(proposition, status, usable, "evidence");
  }

  private buildVerdict(
    proposition: string,
    status: VerdictStatus,
    evidence: readonly Evidence[],
    reason: string,
  ): Verdict {
    const ids = evidence.map((item) => item.evidence_id);
    const digest = createHash("sha256").update(
      [proposition, String(status), ...ids, this.authority_id].join("|"),
    ).digest("hex");
    return {
      verdict_id: `verdict_${digest.slice(0, 20)}`,
      proposition,
      status,
      evidence: ids,
      authority: this.authority_id,
      reason,
    };
  }
}
