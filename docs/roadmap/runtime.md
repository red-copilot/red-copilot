# RUN — Runtime, solver and recovery

**Scope:** `solver_loop.py`, `solver_policy.py`, `runtime/`, `progress.py`, `session.py`, `orchestrator.py`, `benchmark/runner.py`.

### RUN-01 [x] P0 — Explicit run state machine
Deliver: allowed transitions among created/running/paused/recovering/verifying/succeeded/failed/exhausted/cancelled, with pure decision separated from event normalization and disk side effects, and one lifecycle policy for local and benchmark paths.
Accept: table-driven transition tests, illegal-transition rejection, exactly one terminal decision, cancellation-vs-success races, no benchmark import in runtime.
State: `runtime.lifecycle.RunLifecycle` is wired into both run paths and rejects illegal or second terminal transitions. `settle_for_status` maps the public status (including `error` and `cancelled`) to one terminal phase, so a harness error cannot be reported as exhaustion or success; both paths emit additive `run.phase` trace events and the benchmark path evaluates under `verifying`. Evidence: `tests/test_lifecycle.py`, `tests/test_smoke.py`.

### RUN-02 [~] P0 — Crash-safe checkpoints and action reconciliation

2026-12-13 offline follow-up. Identified model usage commits with its debit
in one transaction. Replaying a ten-token measurement twenty times across
two opens of the same log still charges ten tokens. Concurrent handles
cannot append under different run IDs. World writes enforce Agent ownership
and return detached data. JSONL readers clear stale fragments on replacement
and bound partial lines. Core Arena closes acquired resources on setup or
projection failure and uses the shared atomic terminal result publisher.
The stop check uses the indexed latest verdict and current budget totals.
Regression evidence is in `tests/test_harness_integrity.py` and
`tests/test_core_arena.py`. Existing databases are not rewritten.
Deliver: durable agent cursor, World revision, budget, feedback cursor and in-flight action IDs plus a recovery protocol for the dispatch/effect/feedback/checkpoint crash windows. This is not an exactly-once resume guarantee.
Accept: fault-injection tests at every boundary; unknown effects never auto-retried; mismatched or corrupt checkpoints detected; no double billing or duplicate events.
State: per-event checkpoints (`harness/checkpoint/v2` with atomic fsync of file and directory), `--resume-run` for Pi RPC, durable progress ledger, optimistic revision checks and operator reconciliation under a per-run cross-process lock are implemented. `persist_control_state` commits the checkpoint before the progress projection, and recovery accepts exactly one event of progress-ahead skew (traced as `run.recovery.skew`) while any wider or reverse mismatch fails closed; evidence is in `tests/test_checkpoint.py`. Action admission, budget reservation, dispatch, settlement, unknown severity and reconciliation now live once, in the TypeScript core (`harness.core`, `src/harness/core/effect.mts`; `tests/test_core_effect.py`); the Arena path consumes them through `harness.benchmark.core_session`. `harness run` and `harness tsec` still use the v2 checkpoint and progress projections, so their migration is the outstanding work.

Resume replay fix (2026-12-05). A resumed Pi session is read from the start of the Agent's event file (`pi_container.py` opens every new session at offset 0), so every event consumed before the interruption is delivered again; the dedupe identities a checkpoint saves are what make the loop skip them. That restore updated the copy returned by the read-only `processed_event_ids` property, so nothing reached the loop and each replayed event was consumed again as new work: counted a second time against the event and tool-call budgets and written into the World a second time, against this item's "no duplicate events" acceptance. `SolverLoop.restore_processed_event_ids` takes them back under the same 50,000-entry cap. Evidence: `test_resume_does_not_reprocess_events_the_checkpoint_already_holds` (confirmed failing before the fix, an event count of 5 for two replayed and one new event) and `test_solver_loop_restores_processed_event_ids_within_the_cap`. The checkpoint format and the accepted one-event progress-ahead skew are unchanged.

Single core spine (2026-12-01). Deleted the shadow ledger (`harness.ledger`, `harness.kernel.appender`) and the unwired `harness.kernel.action` authority: no read path consumed the shadow and no production path called the action authority, while both duplicated `harness.core`'s admission, reservation, unknown reconciliation and hash chaining. [ADR 0003](../adr/0003-single-core-spine.md) supersedes ADR 0001/0002. `TraceRecorder` now writes only `trace.jsonl`; the `ledger.db`, `ledger.error.json`, `ledger.comparison.json` artefacts and the shadow-ledger environment switch are gone. Evidence: `tests/test_core_*.py`, `tests/test_architecture.py`, `tests/test_control_metrics.py` (re-measured ceilings). Outstanding: migrating `harness run`/`harness tsec` and the Docker-backed five-window crash matrix.

M1 causal shadow ledger and the Stage 0-1 appender seam (2026-10-22, superseded 2026-12-01). They
added an append-only SQLite WAL store beside each Run with monotonic sequence numbers, a SHA-256 hash
chain, trust-tier provenance and a replay comparison, plus the trace-to-ledger appender port. v2
trace, World, Context, Result, Progress and Checkpoint reads stayed authoritative. The shadow never
had a read path, and the single-core slice deleted it together with the unwired action authority
([ADR 0003](../adr/0003-single-core-spine.md)); this entry is historical and its tests no longer
exist. The Docker-backed recovery fault matrix and a live TSec sweep remain unexecuted.

### RUN-03 [x] P1 — Event processing and bounded autonomy
Deliver: persisted event identity for dedupe, stable ordering and world-event revisions, plus a pure external stop decision that never infers replanning or exhaustion from Agent behavior.
Accept: duplicate/reordered event tests, goal verification dominates generic completion, deterministic counterexamples show diagnostic counters cannot stop the loop, reproducible trace transitions.
State: `solver_policy.decide_solver_action` is the pure decision point. It stops only when the remaining external budget reaches zero; the progress counters remain diagnostic evidence.

### RUN-04 [~] P2 — Resource ownership
Deliver: one owner for container, session, gateway and task teardown with consistent timeouts, cancellation and idempotent terminal persistence.
Accept: forced kill, signal interruption and external benchmark teardown tests; no leaked resources or overwritten terminal results.
State: atomic first-writer-wins `result.json`, SIGINT/SIGTERM cancellation, single idempotent benchmark teardown bounded to 30s and per-run action-owner locking are implemented. Local runs now persist a terminal result on setup failure, cancellation/interrupt and finalization failure, and resume tolerates one crash-truncated trace tail; evidence is in `tests/test_smoke.py`. Outstanding: Docker and live external benchmark teardown evidence.

### RUN-05 [~] P1 — Terminal closure for externally evaluated runs
Deliver: a scored, wall-clock-bounded run closes by handing in its best candidate and its report instead of only a report, and the loop stops spending turns on feedback it cannot act on.
Accept: the finalize steer asks for a candidate submission when the adapter is score-based; a run that reached half its wall clock with zero submissions is steered once; a run that already submitted is not; world revisions never become Agent steers; pending and unavailable verdicts are trace-only; run metrics distinguish "never tried" from "tried and rejected".
State: implemented. `SolverLoop` takes `finalize_requests_submission` and `submission_due_fraction`; `BenchmarkRunner` enables both for benchmark runs and records `submissions_attempted` / `first_submission_ms`; `ProgressLedger` counts `submissions_attempted`. Evidence: [2026-10-16 sweep review](../tsec-run-review-2026-10-16.md), coverage in `tests/test_solver_loop.py`, `tests/test_benchmark_streaming.py`. The 15 losing TSec runs on 2026-10-16 all ended with zero submissions, which is the failure shape this item targets. Outstanding: a live sweep to measure time-to-first-submission and the steer-count drop on a real run.

### RUN-06 [~] P0 — In-run pacing and a visible clock
Deliver: the Agent can see its remaining wall clock and budget without asking (rendered into the
Agent-facing context header and readable through the workspace projection), and the benchmark
path keeps RUN-05's four closure switches on by default while the local task path keeps them off.
Accept: offline tests cover the rendered budget block and the per-path defaults; replaying a
historical trace does not change the submission path of a run that already succeeded.
State: implemented. `ProgressLedger.agent_budget_lines` renders a deterministic remaining-window
line, `WorldContextBuilder.render` carries it inside the focus block (a run with no budget lines
renders byte-identically to before), and `SolverLoop` rewrites the projection on every event so
the clock actually ticks. A tool result over `SLOW_TOOL_CALL_MS` (180s) is recorded as `tool.slow`
telemetry without interrupting the Agent, and the opt-in Pi extension clamps the requested bash
timeout to 180s in its `tool_call` hook. The benchmark path enables submission closure; the local
task path leaves it off. Evidence:
`tests/test_solver_loop.py`, `tests/test_world_context.py`, `tests/test_benchmark_streaming.py`,
`tests/test_pi_adapter.py`. The competition configs (`agents/examples/pi-tsec.yaml`,
`agents/examples/pi-tsec-hackathon.yaml`, `agents/examples/pi-tsec-opencode.yaml`,
`agents/examples/zc-offensive.yaml`) now opt into `pi.harness_extension`, which clamps one bash
call to 180s and spills oversized tool output at 12k characters; every other config keeps the
default, pinned by `tests/test_models.py`. Outstanding: the live pacing effect needs the BEN-07
re-run.
Evidence: 19 tool calls over 180s (longest 927s, 51% of the window) and 39 budget steers that only
arrived after the budget was nearly gone; `world.context.txt` carried no budget section at all.

### RUN-07 [~] P1 — Remove the dead feedback edges
Deliver: the Agent-facing context is a bounded fact summary instead of a dump of raw
`tool.execution` and `action:*` records with full provenance; Agent-authored world changes are
not echoed back as steers in benchmark mode and `pending` verdicts only reach the trace.
Accept: replaying the historical traces drops per-run steers from the hundreds to single digits
(a-05 received 99 world updates plus 39 pending verdicts while failing to submit); the projection
stays inside the WLD-05 token budget.
State: code complete; the live A/B remains. World revisions and pending/unavailable verdicts are
now trace/audit facts only, never Agent observations. The projection is a fact summary:
`world/context.py` sources semantic observations
and the action tally from the snapshot, so Harness bookkeeping (`tool.execution`, one record per
command) can no longer fill the retrieval limit and hide the findings; bookkeeping is summarised
as a count with a failed tally, actions render as a tally plus a bounded eight-line tail, and the
Agent-facing lines carry the trust tier and timings instead of the full provenance blob
(actor/event ids). Measured on the 40 stored `world.db` snapshots from the sweep: the projection
drops from a median 17,922 characters (always hitting its budget) to 4,567, with every semantic
observation preserved. Evidence: `tests/test_world_context.py`, `tests/test_solver_loop.py`.
Outstanding: the steer-count effect needs the BEN-07 re-run. Evidence: 2,261 of 3,154 agent
feedback records were zero-information `world.state.updated`; 656 of 656 action verdicts were
`pending`.

### RUN-09 [x] P0 — Agent-native thin control law
Deliver: the Harness stop law consumes only external budget state; repeated commands, no-progress
counters, slow tools, budget thresholds and automatic platform hints cannot stop or steer the
Agent. Agent-facing steering is limited to operator hints, closure/submission instructions and
real verdicts.
Accept: property tests show diagnostic counters cannot change the stop decision; replay tests show
repetition, budget-threshold, slow-tool, world-revision and pending-verdict paths deliver no
observations; removed CLI flags are absent from docs; targeted and full suites pass.
State: implemented. `solver_policy.decide_solver_action` consumes external budget and, since
RUN-11, an opt-in provider-refusal ceiling that defaults to disabled; the automatic platform-hint
and `--max-unconfirmed-progress` surfaces are removed; steer metrics are limited to `hint`,
`finalize`, `submission` and `verification`. Evidence: `tests/test_control_law_properties.py`,
`tests/test_control_properties.py`, `tests/test_solver_loop.py`,
`tests/test_benchmark_streaming.py`, `tests/test_docs_consistency.py`.

### RUN-10 [~] P0 — Context-load aware restart and pressure telemetry
Deliver: measure prompt pressure as a fraction of the declared model context window
(`pi.context_window_tokens`), render the 40% compaction advisory and the latest consecutive tool
failure streak as facts in the Agent-facing context, and restart the session at 70% through the
existing carry-forward path; keep the historical call-count and absolute-token triggers as
backstops and add no new steer channel.
Accept: a declared 100k window fires the restart at `context_load` and not before; a restart
that does not shrink the prompt cannot re-fire on the same value; no window keeps the legacy
triggers; the telemetry block contains load and failure-streak facts but no instruction and
produces zero Agent observations; the Pi spill threshold is 12k characters.
State: implemented. `ProgressLedger.context_load_fraction` / `context_compaction_due` derive the
fraction from provider-reported input plus cache-read tokens, `context_restart_due` returns
`context_load` at 70% only when the prompt grew since the last restart, and
`agent_telemetry_lines` feeds a `## Run telemetry` block through `WorldContextBuilder.render`.
The orchestrator and benchmark runner pass the declared window per session, and the competition
configs opt into the context extension with a 200k window. Evidence:
`tests/test_solver_loop.py` (load trigger, completion/cap guard, telemetry facts, rendered
context), `tests/test_models.py`, `tests/test_pi_adapter.py`. Outstanding: the BEN-07 re-run and
a measured before/after of the 71% failed-run token share.

### RUN-11 [x] P0 — Refusal accounting and an opt-in refusal ceiling
Deliver: classify provider safety stops and strong text-only refusals from the assistant turn,
record them as `model.refusal` plus per-run metrics, and stop a session after
`pi.max_consecutive_refusals` consecutive refusals. The ceiling is disabled by default so the
accepted RUN-09 budget-only law is unchanged unless a competition profile opts in.
Accept: content-filter and text refusals are counted; a tool-calling turn is not a refusal; a
non-refusal turn resets the streak; two refusals stop only when the ceiling is configured; the
replayed run metrics and `trace.jsonl` carry the count; no raw model text enters artifacts.
State: implemented. `pi_adapter._refusal_signal` emits `refusal`/`refusal_reason` on
`model.response`; `ProgressLedger` tracks `refusal_count`, `consecutive_refusals` and
`last_refusal_reason`; `SolverLoop` emits `model.response` and `model.refusal` trace events and
passes the configured ceiling to the pure `solver_policy.decide_solver_action`; the local
orchestrator and benchmark runner both aggregate the counts, and `derive_run_metrics` replays
them from `trace.jsonl`. Evidence: `tests/test_pi_adapter.py`, `tests/test_solver_loop.py`,
`tests/test_run_metrics.py`, `tests/test_models.py`. The four competition profiles set the
ceiling to 2; every other profile keeps 0. Outstanding: a live refusal-heavy run to measure the
wall-clock saved.

**Non-goals:** distributed workflow orchestrator, required DAG, reimplementation of Pi's internal reasoning loop.

### RUN-01 / RUN-02 / RUN-04 follow-up · 2026-12-15 (TypeScript Runtime core)

Runtime lifecycle, result finalization/metrics, executor planning, checkpoint
recovery/reconciliation, objective evidence and summary projections moved from
the eight `src/harness/runtime/*.py` files (1,617 lines) to
`src/harness/runtime/*.mts` (10 modules, 1,877 lines), bundled to
`runtime/engine.mjs`. The old Python files were deleted; `src/harness/runtime.py`
is the transitional JSON-lines RPC adapter that retains the historical Python
API, Pydantic checkpoint contract, POSIX locks and fsync plumbing.

Evidence: 14 `node:test` cases in `tests/runtime/runtime.test.mts` cover the
phase machine, result scanning/metrics/atomic publish, budget splitting,
findings archive, checkpoint encode/migrate/trim/recovery/reconcile, evidence
collision/validation, projections/summary bounds, seeding and RPC dispatch.
`npm run check` ran 197 tests (182 passed, 15 namespace-isolation skips);
`npm run test:coverage` ran 184 tests (182 passed, 2 skips) and reported 95.63%
line coverage (gate 95%). Full Python suite: 772 passed, coverage 80.76%
(floor 78%); `ruff check .`, the mypy gate on `runtime.py`, and the
architecture/docs/metrics gates passed. Python source shrank to 52 modules /
19,105 lines. Remaining: Benchmark and top-level Python callers, then delete
the compatibility adapters and Python toolchain.
