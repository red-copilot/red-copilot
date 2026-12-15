from ..world_engine import (
    CHARS_PER_TOKEN,
    DEFAULT_FOCUS_CLAIM_THRESHOLD,
    FocusBuilder,
    FocusItem,
    FocusRequest,
    FocusSet,
    WorldContextBuilder,
    WorldReducer,
    WorldRetriever,
    estimate_tokens,
)
from .live import WorldInboxCursor
from .models import (
    TRUST_RANK,
    ActionRecord,
    Artifact,
    Capability,
    Constraint,
    Entity,
    Failure,
    Goal,
    Hypothesis,
    Observation,
    Provenance,
    Relation,
    WorldEvent,
    WorldRecord,
    WorldSnapshot,
    agent_actor,
    is_agent_actor,
    is_bookkeeping_record,
)
from .protocol import IngestReport, WorldSubmission, write_submission
from .repository import WorldConflictError, WorldRepository
from .sqlite import SQLiteWorldRepository

__all__ = [
    "CHARS_PER_TOKEN",
    "DEFAULT_FOCUS_CLAIM_THRESHOLD",
    "TRUST_RANK",
    "ActionRecord",
    "Artifact",
    "Capability",
    "Constraint",
    "Entity",
    "Failure",
    "FocusBuilder",
    "FocusItem",
    "FocusRequest",
    "FocusSet",
    "Goal",
    "Hypothesis",
    "IngestReport",
    "Observation",
    "Provenance",
    "Relation",
    "SQLiteWorldRepository",
    "WorldConflictError",
    "WorldContextBuilder",
    "WorldEvent",
    "WorldInboxCursor",
    "WorldRecord",
    "WorldReducer",
    "WorldRepository",
    "WorldRetriever",
    "WorldSnapshot",
    "WorldSubmission",
    "agent_actor",
    "estimate_tokens",
    "is_agent_actor",
    "is_bookkeeping_record",
    "write_submission",
]


# Preserve historical submodule import paths for Python callers.
def _install_compat_submodules() -> None:
    import sys
    import types

    models_module = sys.modules[__name__ + ".models"]

    def module(name: str, **attrs: object) -> None:
        created = types.ModuleType(f"harness.world.{name}")
        for key, value in attrs.items():
            setattr(created, key, value)
        sys.modules[f"harness.world.{name}"] = created
        globals()[name] = created

    module("context", CHARS_PER_TOKEN=CHARS_PER_TOKEN,
           WorldContextBuilder=WorldContextBuilder, estimate_tokens=estimate_tokens)
    module("focus", DEFAULT_FOCUS_CLAIM_THRESHOLD=DEFAULT_FOCUS_CLAIM_THRESHOLD,
           FocusBuilder=FocusBuilder, FocusItem=FocusItem,
           FocusRequest=FocusRequest, FocusSet=FocusSet)
    module("retrieval", WorldRetriever=WorldRetriever)
    module("reducer", WorldReducer=WorldReducer)
    module("models", **{name: getattr(models_module, name) for name in dir(models_module)
                        if not name.startswith("__")})


_install_compat_submodules()
