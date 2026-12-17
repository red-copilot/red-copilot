# Modular monolith boundaries

> Architectures with a single deterministic core: [single-core architecture](single-core-architecture.md)
> (Chinese) reviews the external evidence and freezes `harness.core` as the one core spine. Its
> decision record is [ADR 0003](adr/0003-single-core-spine.md), which supersedes the shadow-ledger
> route in [ADR 0001](adr/0001-causal-ledger.md) and [ADR 0002](adr/0002-incremental-causal-kernel.md).
> [ADR 0004](adr/0004-harness-commander.md) records one scoped exception: the Arena hosted driver
> may run a bounded commander that reorders the pending queue and distils family tactics, but
> never verifies, submits, mutates World state or stops a run.
> The Arena/CTF path now runs on the core; `harness run` and `harness tsec` keep the v2 write path
> until separate slices migrate them.

The project-wide engineering principles are in [first-principles.md](first-principles.md).

Diagrams of the current topology, control loop and trust boundary:
[architecture-map.md](architecture-map.md).

The TypeScript [core spine](typescript-core.md) owns the single event ledger, effect admission,
evidence/verdict, stop law and loop. The [TypeScript offline core](typescript-offline.md) owns
text-puzzle computation, saved result presentation, resource comparisons and the
[SQLite audit](typescript-integrity.md). The Python runtime owns local orchestration and the
v2 write paths; Python `harness.core` is a thin compatibility adapter over the TypeScript
engine. Offline commands have no service endpoint and cannot update a run.
Modules are separated by responsibilities and explicit composition points.
The single closed feedback loop that these modules form, the pruning rationale,
the Agent-facing cognition layer and the agent-side architecture as a whole
(adapter/session contracts, solver loop, world contracts, trust tiers, recovery)
are consolidated in [agent-architecture.md](agent-architecture.md) (Chinese).

- `core/` is the TypeScript core spine (events, law, evidence, effects, SQLite log,
  loop, view and RPC). `core.py` is the compatibility adapter for remaining Python
  callers; no ledger, admission, evidence or stop-law logic remains in Python.
- `offline/cli.mts` is the repository CLI. It calls the network-isolated text-puzzle
  launcher and the standalone audit program through fixed entry points.
- `offline/ctf/` owns text input, transformations and per-question digest checks. Its
  compiled artifact runs with Node.js alone. It does not import the Harness control spine.
- `offline/events.mts` pairs recorded lifecycle timestamps for aggregate post-run
  diagnostics. Open intervals remain distinct from closed observations. The reducer
  has no access to the live runtime or platform and emits no free-form cell values.
- `offline/report.mts` and `offline/metrics.mts` read one bounded result at a time,
  normalize resource fields and compare repeated runs of a single task. Python
  `harness report` calls the full renderer without forwarding the host environment.
- `hosted/` owns the standalone Cyber Arena hosted driver: triage, fair rotation
  scheduling, Pi RPC workers, solver API calls and the bounded commander. `npm run build`
  bundles it into `hosted/agent.mjs`, which the image copies as `/opt/arena/agent.mjs`;
  it imports nothing from the Python package or control spine.
- `integrity/` owns offline SQLite input checks, chain validation, accounting replay,
  evidence checks and terminal comparison. It receives a directory path and returns
  a versioned JSON report. No code on the control spine consumes this report.
- `audit.py` exposes the Python report contract, the bounded prefetch durability seam
  and the fail-closed RPC boundary; the TypeScript audit engine reads the inputs and
  decides both SQLite-core and legacy trace-only runs.
- `runtime/`: TypeScript lifecycle, result finalization, executor planning, checkpoint/recovery,
  objective evidence and summary projections (`runtime/*.mts`, bundled as `runtime/engine.mjs`),
  with `runtime.py` as the transitional Python RPC adapter and the remaining solver composition.
- `core/`: the single core spine. One append-only log, one effect-admission port, one typed
  evidence/verdict port, one pure stop law, one loop and one read model. It imports only the
  standard library and itself, so it cannot become a hidden second write path; adapters depend on
  it, never the reverse. See [single-core architecture](single-core-architecture.md).
- `world/`: TypeScript reducer, retrieval, focus, context projection and SQLite event store
  (`world/*.mts`, bundled as `world/engine.mjs`), with thin Python schema/adapter modules.
  No benchmark or HTTP dependencies.
- `benchmark/`: externally provisioned challenge lifecycle, submissions and adapters. Pure rules
  (Pi-to-core mapping, Arena/TSec parsing, targets/budgets/sweep summaries and metric folds) live in
  `benchmark/*.mts`, bundled as `benchmark/engine.mjs`; `benchmark.py` is the transitional adapter
  that keeps async orchestration, HTTP/SDK clients and the legacy submodule import aliases.
- `agent/`, `verifier/`, `agent_workspace/`, `pi_adapter/`, `audit/`, `extract/`, `hints/`,
  `network_policy/`, `policy/`, `solver_policy/`, `agent_events/`: TypeScript engines for the
  top-level execution, policy, workspace file operations and audit logic, each bundled to
  `engine.mjs`; the historical Python modules (including `agent_workspace.py` and `audit.py`) are
  thin RPC adapters over `ts_runtime.py`. `session.py`, `progress.py`, `trace.py`,
  `gateway.py`, `pi_container.py`, `orchestrator.py`, `solver_loop.py` and `cli.py` still hold the
  remaining async orchestration until their next migration slices.
- `tool_adapter.py`: domain-neutral async tool plugin contract; concrete tools are explicitly selected by application composition and remain subject to Gateway authorization.
- `solver_loop.py`, `solver_policy.py`: the interactive solver loop and the pure external stop
  law (budget/wall clock), which delegates to `core.law`. `action_verifier.py`: authorized action
  verification. Cognition belongs to the Agent, which keeps its own notes and reads markdown
  knowledge roots.
- `trace.py`: the v2 trace record for the unmigrated `harness run` / `harness tsec` paths. The core
  log, not a shadow ledger, is authoritative on the Arena path.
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

## Removed: the shadow ledger (M0/M1)

ADR 0001 and ADR 0002 introduced `harness.ledger` and `harness.kernel.appender` as a shadow of the
v2 trace, and `harness.kernel.action` as a durable action authority. No read path ever consumed the
shadow, and no production path ever called the action authority: it duplicated the core's admission,
reservation, unknown reconciliation and hash chaining. [ADR 0003](adr/0003-single-core-spine.md)
supersedes both and deletes `harness.kernel`, `harness.ledger` and the shadow-ledger environment
switch. The v2 trace written by `TraceRecorder` remains the record for `harness run` and
`harness tsec`; the core log is authoritative on the Arena path.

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

## The core spine (`harness.core`)

`harness.core` is the irreducible part of the Harness and the only core: one append-only log, one
effect admission port, one typed evidence/verdict port, one pure stop law, one loop and one read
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
- The core has its own module and line budget enforced by `tests/test_core_boundaries.py`. It is
  in the frozen control spine because the Arena path reaches it through the benchmark
  compatibility adapters (`harness.benchmark`).

Status: implemented and tested; **wired into the Arena/CTF path** and delegated to by
`harness.solver_policy` for the stop law. `harness run` and `harness tsec` keep the v2 write path
until separate slices migrate them with their own fault-injection acceptance. See
[single-core architecture](single-core-architecture.md).
