"""Minimal core spine: one log, three ports, one stop law.

The core is the irreducible part of the Harness. Adapters, projections and
benchmark lifecycles sit outside it and may import it, never the reverse.
"""

from __future__ import annotations

from .effect import (
    ZERO,
    ActionState,
    Admission,
    Amounts,
    Effects,
    InvalidTransition,
    Lease,
    intent_digest,
)
from .events import (
    CLAIM,
    CONTROL,
    EVIDENCE,
    GENESIS_HASH,
    OBSERVATION,
    SCHEMA_VERSION,
    VERDICT,
    CoreError,
    Event,
    EventConflict,
    EventCorruption,
    InvalidEvent,
    NewEvent,
    TrustViolation,
)
from .evidence import (
    Claim,
    Evidence,
    Observation,
    Verdict,
    VerdictAuthority,
    VerdictStatus,
)
from .law import Bounds, Decision, SolverAction, stop_decision
from .log import EventLog
from .loop import CoreLoop, ObservationMessage, RunResult, Session
from .view import RunView, build_view

__all__ = [
    "CLAIM",
    "CONTROL",
    "CoreError",
    "CoreLoop",
    "EVIDENCE",
    "GENESIS_HASH",
    "OBSERVATION",
    "SCHEMA_VERSION",
    "VERDICT",
    "ZERO",
    "ActionState",
    "Admission",
    "Amounts",
    "Bounds",
    "Claim",
    "Decision",
    "Event",
    "EventConflict",
    "EventCorruption",
    "EventLog",
    "Evidence",
    "Effects",
    "InvalidEvent",
    "InvalidTransition",
    "Lease",
    "NewEvent",
    "Observation",
    "ObservationMessage",
    "RunResult",
    "RunView",
    "Session",
    "SolverAction",
    "TrustViolation",
    "Verdict",
    "VerdictAuthority",
    "VerdictStatus",
    "build_view",
    "intent_digest",
    "stop_decision",
]
