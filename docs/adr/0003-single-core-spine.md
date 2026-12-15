# ADR 0003: Make `harness.core` the single core spine

- **Status:** Accepted
- **Date:** 2026-12-01
- **Scope:** Core consolidation; Arena/CTF path migration
- **Supersedes:** [ADR 0001](0001-causal-ledger.md), [ADR 0002](0002-incremental-causal-kernel.md)
- **Related design:** [single-core architecture](../single-core-architecture.md)

## Context

Three write paths existed at once:

1. The v2 production path (`trace.jsonl`, World events, `progress.json`, `checkpoint.json`,
   `result.json`), used by every run entry point.
2. A shadow causal ledger (`harness.ledger` plus `harness.kernel.appender`) written by default on
   every run, with `ledger.project_records` independently re-deriving budget. No read path consumed
   it.
3. `harness.kernel.action.ActionAuthority`, a 1,040-line durable action authority that duplicated
   admission, reservation, unknown reconciliation and hash chaining. Only its own tests imported it.

`harness.core` implemented the same invariants once, in eight standard-library-only modules, with
tests, and no production consumer.

Two consequences followed. Budget was derived three times (progress, budget module, ledger replay),
the stop law existed twice (`solver_policy`, `core.law`), and the evidence/verdict model existed four
times (`verification`, `action_verifier`, `runtime.evidence`, `core.evidence`). An operator could not
tell which artefact was authoritative without reading call sites.

The external evidence reviewed in [single-core architecture](../single-core-architecture.md) supports
a single deterministic mediator around a stochastic model policy rather than additional harness-side
orchestration or memory layers.

## Decision

`harness.core` is the single core spine.

1. Delete `harness.kernel` (appender and action authority) and `harness.ledger`, together with their
   tests. The shadow ledger is not replaced: the trace remains the v2 record for the unmigrated run
   paths, and the core log is the authoritative record for the migrated Arena path.
2. `harness.solver_policy` delegates to `core.law.stop_decision` and keeps its public return type and
   reason strings so existing callers and tests are unaffected.
3. `harness.core` enters the frozen `CONTROL_SPINE` deliberately, module by module, because the Arena
   path now reaches it. The core stays stdlib-only; the direction rule is enforced by
   `tests/test_core_boundaries.py`.
4. The Arena/CTF path is migrated first: `benchmark.arena_runner` drives
   `benchmark.core_arena`, which uses `benchmark.core_session` to translate Pi events into core
   events and closes the objective only on an authorized verdict built from an independently
   produced observation.
5. `harness run` and `harness tsec` keep the v2 write path until separate slices migrate them with
   their own fault-injection acceptance.

## Invariants

1. One core. No second admission, reservation or stop-law implementation exists outside
   `harness.core`.
2. The core imports only the standard library and itself; adapters depend on the core, never the
   reverse.
3. The log is the only writer. An agent producer can only append to the claim tier.
4. Actions are admitted and reserved before dispatch; `unknown` never re-enters admission until it is
   reconciled.
5. A verdict requires authorized evidence bound to a recorded, independently produced observation.
6. The stop law consumes only external bounds.
7. Deleting every projection and rebuilding from the log yields the same view.

## Rollback

Each slice is a separate commit. Reverting the Arena wiring commit restores the v2 benchmark path
without touching the core; reverting the deletion commit restores the shadow ledger and kernel
packages. The v2 trace, World state, progress and checkpoints are never rewritten by this change, so
existing run directories stay readable.

## Non-goals

- No exactly-once guarantee, no cryptographic tamper proof, no defence against a malicious host
  administrator.
- No migration of `harness run` or `harness tsec`.
- No harness-side planning, memory, retrieval or role choreography.
- The hosted Arena image (`src/harness/hosted/agent.mjs`, bundled from the standalone
  TypeScript driver) remains an out-of-package platform image and is out of scope.
