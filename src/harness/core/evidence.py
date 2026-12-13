"""Claim, observation, evidence and verdict as separate producers.

The types are the trust boundary. An Agent can create a ``Claim``; only an
authorized observer can create an ``Observation``; only a ``VerdictAuthority``
can turn usable evidence into a ``Verdict``. Missing or contradictory evidence
produces ``inconclusive`` - never a guess.
"""

from __future__ import annotations

import hashlib
from dataclasses import dataclass
from enum import StrEnum
from typing import Any, Iterable, Mapping

from .events import TrustViolation, is_agent_producer

VERIFIED = "verified"
REFUTED = "refuted"
INCONCLUSIVE = "inconclusive"


class VerdictStatus(StrEnum):
    VERIFIED = VERIFIED
    REFUTED = REFUTED
    INCONCLUSIVE = INCONCLUSIVE


DEFAULT_AUTHORIZED_PRODUCERS = frozenset({"harness.verifier", "harness.evaluator"})


@dataclass(frozen=True, slots=True)
class Claim:
    claim_id: str
    producer: str
    text: str

    @classmethod
    def from_payload(cls, payload: Mapping[str, Any]) -> Claim:
        return cls(
            claim_id=str(payload.get("claim_id", "")),
            producer=str(payload.get("producer", "")),
            text=str(payload.get("text", "")),
        )


@dataclass(frozen=True, slots=True)
class Observation:
    observation_id: str
    producer: str
    kind: str
    payload: Mapping[str, Any]

    @classmethod
    def from_payload(cls, payload: Mapping[str, Any]) -> Observation:
        raw = payload.get("payload", {})
        return cls(
            observation_id=str(payload.get("observation_id", "")),
            producer=str(payload.get("producer", "")),
            kind=str(payload.get("kind", "")),
            payload=dict(raw) if isinstance(raw, Mapping) else {"value": raw},
        )


@dataclass(frozen=True, slots=True)
class Evidence:
    """One observation bound to one proposition, recorded by a verifier."""

    evidence_id: str
    proposition: str
    observations: tuple[str, ...]
    producer: str
    supports: bool

    @classmethod
    def from_payload(cls, payload: Mapping[str, Any]) -> Evidence:
        raw = payload.get("observations", ())
        return cls(
            evidence_id=str(payload.get("evidence_id", "")),
            proposition=str(payload.get("proposition", "")),
            observations=tuple(str(item) for item in raw),
            producer=str(payload.get("producer", "")),
            supports=bool(payload.get("supports", False)),
        )


@dataclass(frozen=True, slots=True)
class Verdict:
    verdict_id: str
    proposition: str
    status: VerdictStatus
    evidence: tuple[str, ...]
    authority: str
    reason: str

    def as_payload(self) -> dict[str, Any]:
        return {
            "verdict_id": self.verdict_id,
            "proposition": self.proposition,
            "status": str(self.status),
            "evidence": list(self.evidence),
            "authority": self.authority,
            "reason": self.reason,
        }

    @classmethod
    def from_payload(cls, payload: Mapping[str, Any]) -> Verdict:
        raw = payload.get("evidence", ())
        try:
            status = VerdictStatus(str(payload.get("status", INCONCLUSIVE)))
        except ValueError:
            status = VerdictStatus.INCONCLUSIVE
        return cls(
            verdict_id=str(payload.get("verdict_id", "")),
            proposition=str(payload.get("proposition", "")),
            status=status,
            evidence=tuple(str(item) for item in raw),
            authority=str(payload.get("authority", "")),
            reason=str(payload.get("reason", "")),
        )


class VerdictAuthority:
    """The only object allowed to construct a verdict.

    It is a typed capability: the loop receives one at composition time, and no
    payload or adapter can fabricate it. Evidence from a producer outside the
    authorized set is a trust violation, not a degraded verdict.
    """

    def __init__(
        self,
        authority_id: str,
        *,
        producers: Iterable[str] = DEFAULT_AUTHORIZED_PRODUCERS,
    ) -> None:
        if not authority_id:
            raise ValueError("authority_id is required")
        self.authority_id = authority_id
        self.producers = frozenset(producers)
        if not self.producers:
            raise ValueError("an authority needs at least one authorized producer")

    def decide(
        self,
        proposition: str,
        evidence: Iterable[Evidence],
        observations: Mapping[str, Observation],
    ) -> Verdict:
        if not proposition:
            raise ValueError("proposition is required")
        usable: list[Evidence] = []
        reason = "no_evidence"
        for item in evidence:
            if item.producer not in self.producers:
                raise TrustViolation(
                    f"evidence producer {item.producer!r} is not authorized for {self.authority_id!r}"
                )
            if item.proposition != proposition:
                continue
            if not item.observations:
                reason = "evidence_without_observation"
                continue
            missing = [key for key in item.observations if key not in observations
                       or observations[key].observation_id != key]
            if missing:
                reason = f"missing_observation:{missing[0]}"
                continue
            if any(is_agent_producer(observations[obs_id].producer) for obs_id in item.observations):
                raise TrustViolation("agent output cannot be referenced as observation")
            usable.append(item)

        if not usable:
            return self._verdict(proposition, VerdictStatus.INCONCLUSIVE, (), reason)
        supports = {item.supports for item in usable}
        if len(supports) > 1:
            return self._verdict(proposition, VerdictStatus.INCONCLUSIVE, usable, "contradictory")
        status = VerdictStatus.VERIFIED if supports.pop() else VerdictStatus.REFUTED
        return self._verdict(proposition, status, usable, "evidence")

    def _verdict(
        self,
        proposition: str,
        status: VerdictStatus,
        evidence: Iterable[Evidence],
        reason: str,
    ) -> Verdict:
        ids = tuple(item.evidence_id for item in evidence)
        digest = hashlib.sha256(
            "|".join((proposition, str(status), *ids, self.authority_id)).encode("utf-8")
        ).hexdigest()
        return Verdict(
            verdict_id=f"verdict_{digest[:20]}",
            proposition=proposition,
            status=status,
            evidence=ids,
            authority=self.authority_id,
            reason=reason,
        )

