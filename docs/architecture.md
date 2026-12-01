# Modular monolith boundaries

> Target architecture: [first-principles architecture v3](superpowers/specs/2026-10-22-first-principles-architecture-design.md)
> (Chinese) is the proposed causality-and-trust kernel. Its M0 contract and M1 causal ledger shadow
> are implemented; v2 remains the production read path and M2 is not started. The incremental
> migration route is frozen in [the Stage 0-1 design](superpowers/specs/2026-10-23-causal-kernel-incremental-refactor-design.md)
> and [ADR 0002](adr/0002-incremental-causal-kernel.md); the shadow contract remains in
> [ADR 0001](adr/0001-causal-ledger.md).

The project-wide engineering principles are in [first-principles.md](first-principles.md).

Diagrams of the current topology, control loop and trust boundary:
[architecture-map.md](architecture-map.md).

Harness is one deployable Python application, not a collection of microservices.
Modules are separated by responsibilities and explicit composition points.
The single closed feedback loop that these modules form, the pruning rationale,
the Agent-facing cognition layer and the agent-side architecture as a whole
(adapter/session contracts, solver loop, world contracts, trust tiers, recovery)
are consolidated in [agent-architecture.md](agent-architecture.md) (Chinese).

- `runtime/`: application-level composition, solver initialization, run state.
- `kernel/`: narrow causal write ports. `LedgerAppender` is the trace-to-ledger seam; kernel code
  does not import infrastructure adapters or decide Run outcomes. `ActionAuthority` now models
  durable admission, budget reservation, dispatch, settlement, unknown severity and reconciliation
  in `harness.kernel.action` over that same append-only store. It is not yet consumed by Gateway, Orchestrator or
  BenchmarkRunner; v2 remains the production path.
- `world/`: domain state, event storage, snapshots, retrieval. No benchmark or HTTP dependencies.
- `benchmark/`: externally provisioned challenge lifecycle, submissions and adapters.
- `agent.py`, `session.py`, `pi_*.py`: agent/session integration and infrastructure.
- `tool_adapter.py`: domain-neutral async tool plugin contract; concrete tools are explicitly selected by application composition and remain subject to Gateway authorization.
- `solver_loop.py`, `solver_policy.py`: the interactive solver loop and the pure external stop
  law (budget/wall clock). `action_verifier.py`: authorized action verification.
  Cognition belongs to the Agent, which keeps its own notes and reads markdown knowledge roots.
- `ledger.py`: append-only SQLite causal ledger, hash chain, trace adapter and replay comparison.
  It is a shadow of the v2 trace in M1, not a production source of truth.
- `orchestrator.py`: local-run lifecycle and environment integration.

The first extraction is `runtime.bootstrap_solver`. Both local runs and
externally provisioned benchmarks create the same solver state through this
composition point. Runtime does not provision environments, contact the
benchmark SDK, or run verifiers.

Dependency direction (initial migration):

```text
         CLI
          |
local orchestrator       benchmark runner
          \                /
           runtime bootstrap
              |   |   |
         solver world progress
```

New modules must not import the CLI or benchmark-specific adapters from the
domain model. Avoid exposing database connection objects across module
boundaries. Preserve public import paths until migration is complete.

The control plane, worker queue, coordination blackboard and other open-loop
subsystems were removed during the control-spine simplification; the package is
now the closed loop plus its composition points.

## Causal ledger shadow (M0/M1)

Every Run can carry a `ledger.db` beside its existing v2 artifacts. `TraceRecorder` writes the v2
trace line first, then mirrors the same event through `harness.kernel.LedgerAppender` into the
ledger under store schema `harness/ledger-store/v1` and event schema `harness/ledger-event/v1`.
`SQLiteLedgerAppender` owns the concrete `LedgerStore`; batches append under one transaction and
roll back completely on conflict. The ledger is append-only, uses WAL with `synchronous=FULL`, and
verifies contiguous sequence numbers and a SHA-256 hash chain.
The chain detects accidental corruption and projection drift; it is not a cryptographic defense
against host administrators.

The shadow is enabled by default and can be disabled per process with `HARNESS_LEDGER_SHADOW=0`.
A ledger error never changes the Run status or `result.json`: the first failure writes
`ledger.error.json` and disables further shadow appends for that recorder. After terminal result
persistence, best-effort replay compares terminal, objective, action, budget and submission state
with v2 and writes `ledger.comparison.json`. World, Context, Result, Progress and Checkpoint still
read only their v2 sources. See [ADR 0001](adr/0001-causal-ledger.md) for the shadow contract and
[ADR 0002](adr/0002-incremental-causal-kernel.md) for the Stage 0-1 appender seam and rollback rule.

## Enforced dependency direction

`tests/test_architecture.py` parses package imports without importing modules.
It rejects reverse imports from world into benchmark, runtime or entry points,
from runtime into benchmark or entry points, and from benchmark adapters into
CLI, gateway or entry points. It also prevents `world` and `runtime` from
importing FastAPI, Starlette, Docker, subprocess, httpx, or the TSec SDK, and
prevents benchmark adapters from importing web-server or Docker implementations.
Negative fixtures verify that the guard detects these infrastructure
dependencies. A frozen-closure test keeps the import closure of the control
spine (`runtime.bootstrap`, `benchmark.runner`, `solver_loop`) within a declared
set, so open-loop subsystems cannot silently reappear on the loop.

CI executes the boundary check in the regular pytest suite. A boundary
exception should be explicit, documented and reviewed rather than hidden
behind runtime import aliases.

## Planned migration sequence

1. Extract shared bootstrapping (completed in this branch).
2. Introduce import-boundary tests (completed in this branch).
3. Move run-result persistence/serialization behind a runtime service (done),
   then unify local and external benchmark lifecycle states.
4. Separate SDK/network, Docker and Pi infrastructure from policy logic.
5. Consolidate composition at the CLI entry point, preserving existing external
   interfaces and the world event format.

## Lifecycle status policy

`runtime.lifecycle.resolve_run_status` centralizes the existing priority order
for externally evaluated runs: confirmed objective completion takes priority,
then timeout, budget exhaustion and ordinary finish. Local-run error and
verification branches remain in `Orchestrator`; this extraction does not
change the environment, SDK or teardown semantics. Runtime result persistence
and world projections are shared, but resource ownership stays with the
individual run entry points.

## Minimal core spine (`harness.core`)

`harness.core` is the irreducible part of the Harness, implemented as an opt-in
package beside the v2 write path: one append-only log, one effect admission
port, one typed evidence/verdict port, one pure stop law, one loop and one read
model. It does not plan, rank, steer or grade.

| Module | Single responsibility |
| --- | --- |
| `core/events` | Envelope, frozen kind set, kind-to-tier mapping, content/record hashes |
| `core/log` | Single-writer SQLite append, sequence, hash chain, idempotent replay, `verify()` |
| `core/effect` | Lease, action admission, budget reservation, settle, unknown, reconcile |
| `core/evidence` | `Claim` / `Observation` / `Evidence` / `Verdict` and the verdict authority |
| `core/law` | `Bounds -> Decision`; the whole stop law, no cognition inputs |
| `core/view` | Deterministic, bounded fold of the log into the Agent-facing context |
| `core/loop` | Ingest untrusted events, admit effects, close on verdict, stop on bounds |

Rules enforced by tests (`tests/test_core_*.py`):

- `harness.core` imports only the standard library and itself; adapters may
  depend on it, never the reverse (`tests/test_core_boundaries.py`).
- The log is the only writer. An agent producer can only write the claim tier,
  so Agent text, tool exits and submissions cannot become observations,
  evidence or verdicts by being recorded.
- An action is admitted and its budget reserved before dispatch; a crash turns
  in-flight actions into explicit `unknown`, and the same intent digest is never
  admitted again until it is reconciled.
- A verdict requires authorized evidence that is bound to a recorded,
  independently produced observation. No evidence, missing evidence or
  contradictory evidence yields `inconclusive`, never `verified`.
- The loop stops only on an external bound: cancel, authorized objective
  verdict, unsafe unknown, deadline, budget exhaustion or the provider-refusal
  ceiling.
- The core has its own 2,000-line / 8-module budget, and the package ceilings
  were raised by exactly this slice; they must be ratcheted back down when the
  v2 write path it replaces is deleted.

Status: implemented and tested; **not yet wired** into `harness run` or the
benchmark runners. ADR 0001/0002 and the v2 read path remain authoritative
until a run path is migrated and its old authority deleted.
