# QA — Testing, architecture and performance

**Scope:** `tests/`, `.github/workflows/ci.yml`, `pyproject.toml`, `docs/architecture.md`.

### QA-01 [x] P0 — Enforced correctness gates
Deliver: tests for trust separation, lifecycle transitions, world event replay, checkpoint crashes, verification false positives, offline restrictions and module dependency direction.
Accept: CI rejects regressions; exact commands and results recorded per PR; Docker/SDK skips distinguished from passing tests.
State: CI runs the namespace scan, Ruff, the isolation-probe build, the pytest suite and CLI validation plus smoke runs; environment-dependent tests skip themselves locally.

### QA-02 [!] P1 — Evaluation harness for harness changes (descoped 2026-10-13)
The suite and evaluation tooling (`suite.py`, `scoring.py`, `evaluation.py`, `harness compare-evaluations`) was removed as open-loop complexity during the control-spine simplification. Nine synthetic offline fixtures with independent verifiers remain as regression fixtures (`benchmarks/examples/`, `tests/test_benchmark_fixtures.py`); frozen-manifest comparison is no longer an acceptance path.

### QA-03 [~] P2 — Performance and chaos
Deliver: synthetic concurrent readers/writers, large event streams, worker kills and disk-full or truncated-artifact injection.
Accept: bounded memory and latency targets documented from a measured baseline, fail-closed recovery and no unhandled corruption.
State: 1,000-event append latency/storage/allocation bounds, concurrent reader snapshot stability and checkpoint ENOSPC injection are implemented. Result-fsync ENOSPC injection and a real POSIX worker-kill lease test remain missing; the current "POSIX" case is a threading reconciliation race.

Per-event cost round (2026-12-05). The SolverLoop's cost per Agent event grew linearly with the size of the World, 0.080 ms per history event, and on a 3,000-event synthetic stream the tree before this round spent its whole 180 s wall budget on 1,739 events. Four causes, each removed inside existing modules: the context projection was written two to three times per event (`solver_loop.py`, now once at the end of the event); every render deep-copied the whole World (`readonly_snapshot` in `world/sqlite.py` hands read-only consumers the cache's own object, while `snapshot` keeps its isolation contract); every record was serialized, tokenized and labelled again on every render (identity-keyed memos in `world/retrieval.py` and `world/focus.py`, and a `FocusItem` is built only for the records the focus cut keeps); and both run loops synced the Agent views and wrote `progress.json` a second time right after `process_event` had done both (`orchestrator.py`, `benchmark/runner.py`: the per-event checkpoint calls `save_session_checkpoint` directly). Measured with an offline synthetic stream on the same machine, back to back (the profiling scripts are not in the tree): at 1,200 events the whole run went 94.8 s -> 20.9 s, the per-event cost 29.3 -> 13.1 ms at the start of the stream and 127.6 -> 20.8 ms at its end, and its growth with history 0.080 -> 0.0065 ms per history event; at 3,000 events all 3,000 complete in 73.3 s (13.8 -> 35.7 ms per event) against 1,739 of 3,000 in 180.5 s before. **The growth is slowed, not removed**: with the projection disabled the 1,200-event stream runs at 12.1 -> 13.4 ms per event, so at that length the projection still costs about 7 ms per event, all of it the plain per-record loop over an unchanged World (about 6 µs per record per event); and the per-event checkpoint still serializes its whole `processed_event_ids` map (0.44 ms per event at 1,200 events, 4.5 ms at 10,000, 23 ms at the 50,000-entry cap). Taking either below linear needs a projection cached by World revision and validity boundary and a smaller or incrementally encoded checkpoint map; both change recovery or staleness semantics and are left for a maintainer decision. The crash-recovery contract is unchanged: each of the four durable writes an event still costs (World append, `progress.json`, the Agent views, the checkpoint) fsyncs as before, and progress may still lead the checkpoint by exactly one event. Equivalence: the committed and the memoized projection were compared on random Worlds across eight seeds, 900 snapshot-and-query combinations each, with identical focus sets, rankings and rendered context; in that comparison the only difference ever seen was a record whose `expires_at` fell between the two calls, the old code taking a fresh "now" per record where each projection pass now takes one. Regression tests: `test_solver_loop_projects_the_context_once_per_event`, `test_solver_loop_projects_from_the_shared_snapshot_without_editing_it`, `test_projection_derives_each_records_text_once_and_keeps_only_live_records`, `test_run_loop_writes_progress_and_publishes_views_once_per_event` and `test_case_loop_writes_progress_and_publishes_views_once_per_event` were each confirmed to fail on the tree before the change; `test_readonly_snapshot_shares_the_cache_and_survives_appends` pins the read-only accessor's contract, and `test_projection_drops_a_record_that_expires_between_renders` holds before and after the change, so that reused text can never outlive a record's validity window. Ceilings re-measured from the tree: 69 modules / 21,212 source lines. Validation: `ruff check .` clean; `pytest -q` 709 passed, 81% branch coverage; `tests/test_architecture.py`, `tests/test_control_metrics.py` and `tests/test_docs_consistency.py` pass; the mypy gate is clean.

### QA-04 [~] continuous — Architectural hygiene
Deliver: enforce import direction, no redundant wrappers, duplicate lifecycle logic or premature infrastructure, and documented public contract migrations.
Accept: dependency checks in CI; PRs that add modules justify ownership, public API and tests.
State: the AST import guard (nested imports, dynamic-import aliases, `eval`/`exec`), the frozen control-spine closure and the module/line ceilings run in the regular suite.

Arena audit under VER-03 adds a bounded SQLite snapshot and terminal replay to the existing audit path. The package source ceiling was re-measured at 21,336 lines. The module ceiling and the separate core budget remain in force.

Repository slimming (2026-10-15). Removed the production-unreachable modules `harness.failures`, `harness.tool_plugins` and `harness.benchmark.zc_adapter`, the orphaned `pi-ci` + `pi-container-smoke` and resume-probe fixtures, `multidomain-demo.yaml` and `docker/pi-kali/README.md`; trimmed the roadmaps to item definitions, status and acceptance; cut the suite from 52 to 24 files and from 435 to 199 cases; dropped the two consumer-less CI image builds and repaired `benchmarks/examples/zc-hackathon/task.yaml` to the current task contract. Measured before → after: tracked files 207 → 164, tracked bytes 1,481,088 → 964,999, `tests/` bytes 523,396 → 243,736, docs bytes (docs + README + AGENTS) 296,459 → 97,931, working tree excluding `.git` ≈ 159 MB → 88 MB after clearing `.harness/`, `.hypothesis/`, `.pytest_cache/`, `.ruff_cache/`, `.zcode/` and `__pycache__` (`.venv/`, `.env` and the VPN config kept). Validation: `ruff check .` clean; `pytest -q` 226 passed, 2 skipped (Docker/bubblewrap-gated); `harness validate` on the hello and zc-hackathon tasks, `harness preflight` and the hello host-agent smoke run (`status: finished`, `success: true`, `score: 100.0`, `harness/result/v2`) all passed; the CI namespace scan reports no violations; `tests/test_architecture.py` and the size ceilings pass. Trade-off accepted by the maintainer: the cut cases included the standalone cognition/planner, world/retrieval, session-telemetry and trace-redaction unit files, so those behaviours now rely on the surviving end-to-end, budget, checkpoint and architecture tests.

Agent-native v2 cut (2026-10-15, supersedes the slimming numbers above: `harness validate-skill`, `--solver-profile`, `--crew-profile` and the skill/crew modules no longer exist). Removed the cognition scaffolding (`planner.py`, `cognition.py`, `skills.py`, `crew/`, `runtime/solver_profile.py`) into the offline baseline `tests/ablation/`, replaced `docs/agent-architecture.md` with [agent-architecture-v2.md](../agent-architecture-v2.md), rewrote `docs/agent-engineering.md` for v2, and landed PLN-04 (`runtime.executors`, the competing-session scheduler), which re-measured the ceilings to 56 modules / 14,770 source lines. Cognition now lives in the Agent's own markdown notes plus read-only knowledge roots; the Harness keeps the environment, trust, accounting, recovery and the bounded stop law. Validation: `ruff check .` clean; `harness validate` on the hello and zc-hackathon tasks; `tests/test_architecture.py`, `tests/test_control_metrics.py`, `tests/test_executors.py` and the new `tests/test_docs_consistency.py` pass. Continuous: hosted execution was removed; the concurrently edited usage-ceiling refactor in `budget.py`/`pi_container.py` left three `test_budget`/`test_pi_adapter`/`test_gateway` cases failing on `main` and is tracked separately.

ZCP improvement round (2026-10-15). Landed the code-level gaps from [zc-improvement-design.md](../zc-improvement-design.md) A1–A4 and B1–B3: wall-clock truncation removed from `benchmark/tsec_adapter.py` (plus the optional `--max-wall-time-seconds` valve), the repetition interrupter and the session restart with a carry-forward brief, the ruled-out projection in `world/context.py`, executor attribution plus `executor_summary`, and the summary-section check with `--seed-notes-from`. Because every one of those landed in existing modules, the ceilings were re-measured rather than raised as a package: modules 56 → 56, source lines 14,770 → 15,508 (the restart path in `benchmark/runner.py`, the brief renderer in `solver_loop.py`, the window-relative restart trigger and the whole-word summary-section check, and the new tests), recorded in the comment above `MAX_SRC_LINES` in `tests/test_control_metrics.py`. Validation: `ruff check .` clean; targeted `tests/test_control_metrics.py`, `tests/test_architecture.py`, `tests/test_executors.py`, `tests/test_solver_loop.py`, `tests/test_tsec_adapter.py`, `tests/test_pi_adapter.py` and `tests/test_docs_consistency.py` pass; full `pytest -q` 283 passed with 2 environment-dependent skips (Docker/Pi unexercised locally).

TSec sweep review round (2026-10-16). Landed BEN-05 and RUN-05 from [tsec-run-review-2026-10-16.md](../tsec-run-review-2026-10-16.md) without adding a module: the platform-failure classification and bounded preflight (`benchmark/tsec_client.py` + `benchmark/tsec_adapter.py`), the case-dispatch queue, resume scan and sweep summary (`benchmark/tsec_adapter.py`), provision-before-mkdir and the submission metrics (`benchmark/runner.py`), the submission-due steer plus steer quieting (`solver_loop.py` with its bootstrap wiring), `submissions_attempted` (`progress.py`), the artifact-free sweep in `runtime/results.py` and the `gc-runs` command in `cli.py`. Ceilings re-measured from the tree rather than raised as a package: modules 57 → 57, source lines 16,023 → 16,658, recorded in the comment above `MAX_SRC_LINES` in `tests/test_control_metrics.py`. Validation: `ruff check .` clean; `pytest -q` 336 passed with the environment-dependent skips; `tests/test_architecture.py` and `tests/test_control_metrics.py` pass; the live-platform probe of the new gate exits 3 in 5.0s with zero run directories.

Pi RPC-only execution cut (2026-10-20). Removed the host CLI, generic Docker Agent, `pi-host`, Pi JSON mode, hosted runner assets and sidecar Gateway. `AgentSpec`, `PiSpec` and `ExecutorSpec` now reject retired fields; the only Agent path is a Docker Pi RPC container. Added the container `harness subagent` path and a lightweight fake Pi RPC image for CI. Ceilings ratcheted to 57 modules / 16,400 source lines after the tree measured 57 / 16,391. Validation: `ruff check .` clean; `pytest -q` 513 passed with one Starlette/httpx deprecation warning; fake-image `harness run` and `harness subagent` smoke tests passed locally; container-boundary isolation test passed against `harness-isolation-probe:ci`.

RUN-09 agent-native thin-control slice (2026-10-22). Removed the remaining Harness-side
heuristics from the feedback loop: `solver_policy` now stops only on an exhausted external budget;
automatic platform-hint thresholds and `--max-unconfirmed-progress` are gone; repetition-family
bookkeeping is deleted; world revisions, pending/unavailable verdicts, slow tools and budget
thresholds are trace telemetry rather than Agent steers. `progress.json` keeps no-progress and
failure counters only as diagnostics. Steer metrics now have exactly four buckets: `hint`,
`finalize`, `submission`, `verification`. Ceilings ratcheted from 57 / 16,400 to 57 / 15,890 source
lines. Validation: `ruff check .` clean; full `pytest -q` 502 passed with one Starlette/httpx
deprecation warning; architecture, docs-consistency, CLI-contract and control-metric suites pass;
Docker image/container/network boundary tests pass 7/7; `harness validate` passes for the hello
task. `harness preflight` correctly reports not-ready because `OPENAI_API_KEY` is absent; no live
model or TSec sweep was run. The removed CLI flags and narrowed stop law are public-contract
changes and require maintainer review before merge.

M0/M1 causal ledger shadow (2026-10-22, superseded 2026-12-01). The shadow store and the unwired
kernel action authority were deleted when `harness.core` became the single core
([ADR 0003](../adr/0003-single-core-spine.md)); the entry is kept only for history. It had added
`harness.ledger`, an append-only SQLite WAL store with a SHA-256 hash chain, trace-to-record and
replay adapters, and a terminal comparison diagnostic, and raised the package ceiling to
58 modules / 16,685 source lines. No read path ever consumed it. The single-core slice re-measured
the ceilings downward after the deletion.

QA gate hardening (2026-11-25). B0 of the quality sprint added `tests/conftest.py` with
`require_docker` and `require_bwrap` probes, so tests that need those runtimes skip instead
of failing on a host that lacks them. Ruff now enforces `BLE` and `T20`, a narrow blocking
mypy gate covers `runtime/lifecycle.py`, `solver_policy.py` and `secureio.py`, CI has a 3.12
pytest leg, and a path-filtered + nightly `pi-kali` workflow builds `harness/pi-kali:local`
and runs both pi-kali suites. Coverage measured at 80.16% (branch, `harness` package) and CI
gates at 78% pending a ratchet. Validation: `ruff check .` clean; the narrow `mypy
--check-untyped-defs` command clean; `pytest -q --cov-fail-under=78` 560 passed, 6 skipped;
both workflow files parse as YAML. Docker, Pi and the pi-kali image were not exercised
locally.

Observability pass (2026-11-25). Added structured `logging` at the run, session, gateway,
solver-loop, checkpoint and workspace boundaries; records carry the stage and error type and
never untrusted exception text. Remaining pass-only handlers are documented as best-effort
cleanup. Evidence: `tests/test_observability.py`.

QA-04 dedup (2026-11-25). Extracted `transition_with_trace` and `settle_with_trace` into the
lifecycle policy, replacing six hand-written phase-transition blocks across the local and
benchmark paths. The source ceiling ratcheted down from 18,557 to 18,519 lines. Evidence:
`tests/test_lifecycle.py`, `tests/test_smoke.py`.

Docs truth pass (2026-11-25). Corrected the World evolution status (removed cognition
subsystems), the README capability and skill-schema claims, the `/var/tmp` writable mount, the
`action_verifier` classification, and demoted QA-03/VER-02 to `[~]` with the missing evidence
named. `tests/test_docs_consistency.py` now also resolves backticked `harness.<module>`
references (historical removals and design specs excluded).

Defensive-branch prune (2026-12-01). Audited every `except Exception/BaseException` handler and
duck-typed fallback in `src/harness` against the only test that matters here: which reachable local
failure mode does this compensate? The 64 broad handlers stayed, because each one is a real
boundary - a setup failure still has to leave a result, teardown must not lose the terminal
artifact, and the TSec/Arena/SDK handlers classify an
external platform. What went is code with no reachable failure mode: `record_intent` and
`record_verification` no longer accept an untyped mapping (`hasattr(..., "model_dump") else
dict(...)`) now that `TypedACI` and `ActionVerifier` are the only producers, the dead
`getattr(x, "epistemic_status", "unclassified")`, `getattr(record, "observed_at", None)`,
`getattr(record, "type", "")` and `_session_identity`'s `getattr`/`callable` probes lost their
defaults, and the four private directory-fsync copies in `progress.py`,
`runtime/checkpoint.py`, `runtime/results.py` and `world/sqlite.py` collapsed into
`secureio.fsync_directory`, which fails on a platform that cannot fsync a directory instead of
silently skipping the durability step (`runtime/evidence.py` now uses the same explicit
`O_DIRECTORY|O_NOFOLLOW` flags). Source ceiling ratcheted 20,756 -> 20,726 lines. Evidence:
`tests/test_progress.py` (typed projection plus the rejected plain mapping),
`tests/test_checkpoint.py` (fsync refusal and the parent sync after the atomic replace);
full suite 677 passed, with the 13 bubblewrap-gated verifier failures reproducing on unmodified
`main`.

## Validation sequence

`ruff check .`; `pytest -q`; `pytest tests/test_architecture.py -q` after any module move; `harness validate`/`preflight` on touched fixtures; the hello smoke run. Docker and TSec paths run only in prepared environments and must be reported as unexecuted otherwise.


### QA-04 follow-up · 2026-12-14

The [offline TypeScript core](../typescript-offline.md) replaces the Python text
decoder and the Python report renderer. A single dependency lock, strict type
check and reproducible bundle checks cover the CLI, text solver and integrity
reader. The standalone demo started one external decoder per batch at `51c86f2`
and now starts zero. Twenty paired local runs of `./examples/offline-ctf/run.sh --demo`
after one warm-up pair gave median elapsed times of 127 ms and 110 ms respectively,
including namespace creation and Node startup. All six digest matches were
unchanged. This measures local text processing only. Tests cover the no-child-process
solver, malformed bytes, isolation of per-question answers, saved results and
the Python compatibility entry point in `tests/offline/cli.test.mts`,
`examples/offline-ctf/tests/agent.test.mjs` and `tests/test_cli_contract.py`.


### QA-04 follow-up · 2026-12-15

The Cyber Arena hosted driver (online Agent main loop, fair scheduling/rotation
and solver platform interaction) moved from the Python prototypes in
`docker/arena-hosted/` to standalone TypeScript modules under
`src/harness/hosted/`, bundled by `npm run build` into
`src/harness/hosted/agent.mjs`. The image copies only that bundle as
`/opt/arena/agent.mjs` and `entrypoint.sh` execs Node; the Python driver files
were removed so there is one implementation. The bundle imports no Python
package code and keeps the existing boundaries: single writer, serialised
control calls, one in-flight progress poll, platform verdict authority,
redacted logs, no-follow bounded note reads and the ADR 0004 bounded commander.
Tests: 92 `node:test` cases in `tests/hosted/commander.test.mts`,
`tests/hosted/unit.test.mts`, `tests/hosted/loop.test.mts` and
`tests/hosted/cli.test.mts`; Python keeps image/prompt/playbook static
contracts in `tests/test_arena_hosted_driver.py` and the adapter/driver
completion parity through the packed Node bundle in
`tests/test_harness_integrity.py`. Full Python suite: 762 passed, coverage
81.82% (floor 78%); `ruff check .` and the mypy gate clean. Rebuilt the image
as `harness/arena-agent:c2-v14` and verified `/opt/arena/agent.mjs` is present
and the legacy Python driver files are absent; the platform upload/eval was
not run.


### QA-04 follow-up · 2026-12-15 (core)

The local core spine moved from Python (`src/harness/core/*.py`, 1,995 lines) to
standalone TypeScript modules under `src/harness/core/` (10 `.mts` files, 2,570
handwritten lines), bundled by `npm run build` to `src/harness/core/engine.mjs`.
The old Python implementation was deleted; `src/harness/core.py` is a
compatibility adapter over a local JSON-lines pipe to the engine and holds no
ledger, effect, evidence or stop-law logic. The existing `harness.core` import
paths and the `law` submodule alias remain for `solver_policy`,
`benchmark/core_session`, `benchmark/core_arena` and the regression tests.
SQLite uses `node:sqlite` with the same `core_event` schema, WAL and hash chain;
content hashes and replay are validated by the existing integrity engine and
Python tests. Evidence: 8 `node:test` cases in `tests/core/core.test.mts`
(including batch atomicity under a failing log write) and the existing Python
core/Arena/integrity/property tests (760 passed, coverage 81.21% against the
78% floor; `ruff check .` and the mypy gate clean). Handwritten TypeScript now
covers 37 files / 7,241 lines versus 62 Python files / 20,567 lines under
`src/harness` (core directory 100% TypeScript); the next phase is migrating the
remaining Python callers before deleting `core.py`. The CI workflow update that
adds Node setup and `npm run check` remains unpushed because the available PAT
lacks workflow write scope; local `npm run typecheck`, `npm run build`, bundle
diff checks and the TypeScript/Python test suites were run instead.


### QA-04 follow-up · 2026-12-15 (offline contract and coverage)

P0 offline-contract fix: one saved-result Schema now lives in
`src/harness/offline/contract.mts` and is used by the TypeScript report,
comparison and ledger-audit readers; Python's legacy audit (`audit.py`) applies
the same field checks and strict boolean/numeric comparison. A numeric
`"success": 1` is no longer treated as `True`: both languages report
`invalid_result_field` (field `success`, error severity, exit 1/contradictory).
Cross-language regression tests in `tests/test_typescript_contract.py` compare
Python `audit_run` with the packaged TypeScript `report` entry on valid and
malformed results, and `tests/test_typescript_integrity.py` checks the numeric
success case on a core ledger.

P2 data-processing fixes: CSV event exports are parsed as a stream with bounded
file opening (`openLocalReadStream`) instead of reading the whole file; medians
use average O(n) quickselect instead of sorting; World replay/import/export and
integrity replay stream events (see WLD-03 follow-up, 16.285 -> 0.170 MiB traced
peak, 98.96% lower). The build now also writes
`src/harness/typescript-sources.json` (source and bundle hashes), checked by the
Python suite.

Coverage: added `tests/integrity/audit.test.mts` (9 end-to-end audit cases),
expanded `tests/integrity/core.test.mts` accounting branches, added
`tests/offline/units.test.mts`, `tests/hosted/http.test.mts`,
`tests/hosted/worker.test.mts`, `tests/hosted/util.test.mts` and core edge
tests. Measured with `npm run test:coverage` (Node built-in V8 coverage over the
built `.mjs` modules, excluding `engine.mjs` and generated bundles): overall
line coverage 95.19% (gate 95%), `integrity/audit.mts` 94.97% (target >=90%),
`integrity/replay.mts` 100%, `integrity/accounting.mts` 100%,
`integrity/evidence.mts` 97.27%, integrity total 97.88%. Python suite: 772
passed, coverage 81.28% (floor 78%); `ruff check .` and the mypy gate clean.
`npm run check` ran 170 TypeScript tests (155 passed; 15 namespace-isolation
tests skip when unprivileged user/network namespaces are unavailable on the
host); `npm run test:coverage` ran 157 tests with 2 isolation skips and passed
the 95% line gate at 95.19%. The `.github` workflow update remains unpushed
because the available PAT lacks workflow write scope; the local
`ci/typescript-check` branch carries the workflow change.

### QA-04 follow-up · 2026-12-15 (World TypeScript core)

World projection/retrieval/focus/reducer/SQLite logic moved to
`src/harness/world/*.mts` (8 modules, 1,897 lines) with `world_engine.py` as
the Python compatibility adapter and a thin SQLite wrapper; deleted the four
old Python logic modules. `npm run test:coverage` now runs 170 tests and reports
95.38% line coverage (gate 95%). Added `tests/world/engine.test.mts` for the
new engine. Full Python suite: 772 passed, coverage 80.86% (floor 78%); ruff
and mypy clean; architecture/doc/metrics gates updated for the new adapter and
re-measured ceiling (59 modules / 19,540 source lines). World has 8 TypeScript
modules (~1,900 lines) versus 7 thin Python schema/adapter files (~1,100
lines). Runtime and Benchmark remain the next migration slices.

### QA-04 follow-up · 2026-12-15 (Runtime TypeScript core)

Runtime logic moved from `src/harness/runtime/*.py` (8 files, 1,617 lines) to
10 TypeScript modules under `src/harness/runtime/` (1,877 lines), bundled to
`runtime/engine.mjs`; the old Python modules were deleted and
`src/harness/runtime.py` is the transitional RPC adapter. `npm run check` runs
197 TypeScript tests (182 passed, 15 isolation skips); `npm run test:coverage`
reports 95.63% line coverage (gate 95%) over 184 tests (182 passed, 2 skips).
Python package source is now 52 modules / 19,105 lines; full pytest reports 772
passed and 80.76% coverage. The seven prebuilt TypeScript entries are listed in
`src/harness/typescript-sources.json` and verified by
`tests/test_typescript_contract.py`. Benchmark and top-level Python remain the
next migration slices; the `.github` workflow update remains unpushed because
the available PAT lacks workflow write scope.

### QA-04 follow-up · 2026-12-15 (Benchmark TypeScript core)

Benchmark pure rules moved into six TypeScript modules under
`src/harness/benchmark/` (1,830 lines, bundled as `benchmark/engine.mjs`);
the eleven old Python module files were deleted and `src/harness/benchmark.py`
is the transitional adapter for async orchestration/HTTP/SDK clients.
`npm run check` runs 203 tests (188 passed, 15 isolation skips);
`npm run test:coverage` runs 190 tests (188 passed, 2 skips) with 95.92% line
coverage (gate 95%). Python package source is 42 modules / 18,435 lines; full
pytest reports 772 passed / 80.51% coverage. The source/bundle manifest now
tracks eight prebuilt TypeScript entries. Top-level Python and the benchmark
adapter body remain the next migration slices; `.github` workflow update still
awaits a token with workflow write scope.

### QA-04 follow-up · 2026-12-15 (Top-level execution/policy TypeScript core)

Audit, agent/verifier command policies, agent workspace rules, Pi event/config normalization,
extraction, hints, network policy, gateway policy, solver policy and typed-agent-event validation
moved into eleven TypeScript engines under `src/harness/` with thin RPC adapters over
`src/harness/ts_runtime.py`. All Python modules stay import-compatible. `npm run check` runs 309
TypeScript tests (294 passed, 15 namespace skips); `npm run test:coverage` reports 97.00% line
coverage (gate 95%). Full Python suite: 772 passed, coverage 79.93% (floor 78%); ruff/mypy and the
architecture/docs/metrics gates pass. Package source is 111 TS files / 19,643 lines versus 43 Python
files / 17,675 lines (52.64% TypeScript). Remaining Python: async orchestration (`orchestrator.py`,
`solver_loop.py`, `pi_container.py`, `gateway.py`, `cli.py`) and compatibility adapters.

### QA-04 review convergence · 2026-12-15

Review fixes landed on top of the top-level TypeScript migration:
- World store/RPC now use a lossless JSON codec (`world/util.mts`): integers beyond
  JS `MAX_SAFE_INTEGER` survive event append, replay, snapshots, exports and RPC round-trips;
  `world/store.mts` reports the actual `world_events` row count in integrity reports instead of
  using the mutable revision metadata. Regression tests cover both.
- Legacy audit and the offline result report share `resultMetricIssue`/result-contract rules:
  blank `run_id`, `tool_failures > tool_calls`, invalid fields and non-finite/huge scores are
  rejected consistently; cross-language contract tests pin the samples.
- Streaming CSV now validates UTF-8 strictly before CSV parsing, so invalid byte sequences cannot
  collapse into replacement characters and merge distinct subject codes.
- `ts_runtime.py` is now the single JSON-lines RPC client for every compatibility adapter
  (including core/world/runtime/benchmark), removing duplicated protocol/error handling and
  keeping Node discovery independent from monkeypatched `shutil.which`.
- `scripts/build-engines.mjs`, `scripts/run-ts-tests.mjs` and `scripts/pack-offline.sh` make the
  standalone offline tarball rebuildable (`npm run check` passes in an unpacked package); all
  compiled TypeScript source is loaded by coverage, with gates at 96.77% lines / 90.11% branches
  (323 tests, 308 passed, 15 namespace skips). Full Python suite: 776 passed / 80.52%; package is
  111 TS files / 19,858 lines vs 43 Python files / 17,405 lines (53.29% TypeScript).

### QA-04 follow-up · 2026-12-15 (runtime/orchestration TypeScript wave)

Wave 2 moved the remaining top-level decision logic into TypeScript engines while keeping Python as
I/O/callback adapters:
- core/runtime/world/audit/agent/pi_adapter/verifier/policy adapters compacted (`5,216 -> 3,404`
  lines) with shared generic wire/atomic-write/lock helpers; behavior and monkeypatch seams preserved.
- progress, budget, verification, action_verifier, ACI, session, trace and tool adapter engines
  added (`1,916 -> 639` Python lines; 2,467 TS engine lines).
- gateway, gateway_runtime, preflight, subagent, environment and execution engines added
  (`1,364 -> 727` Python lines; 1,730 TS engine lines).
- solver loop engine added (`1,015 -> 511` Python lines; 1,195 TS engine lines), pi-container
  engine added (`983 -> 683` Python lines; 1,096 TS engine lines), benchmark engine extended
  (`4,286 -> 3,425` Python lines; -861), orchestrator engine extended (`938 -> 580` Python lines;
  -358), CLI engine added (`801 -> 529` Python lines; -272).
- Bug found during merge: `.gitignore` `agent*/` hid `src/harness/agent_events/*.mts` and its
  bundle from git even though the manifest referenced them; added the negation and tracked the
  files, plus a regression test asserting every manifest source/bundle is tracked by git.
- Final verification: `npm run check` 454 tests (439 pass, 15 namespace skips);
  `npm run test:coverage` 97.64% lines / 91.83% branches / 97.34% funcs; full Python `pytest -q`
  777 passed / 82.45% line coverage (floor 78%); `ruff check .` and the mypy gate clean; extracted
  standalone offline package `npm run check` passes (55 tests, 40 pass, 15 skips).
- Measured production source: 168 TypeScript files / 29,099 lines vs 43 Python files / 11,312
  lines (72.01% TypeScript; up from 53.29%). `.github` workflow update remains on local branch
  `wip/ci-workflow-fix-quality` because the PAT lacks `workflow` write scope.

### QA-04 follow-up · 2026-12-15 (TypeScript wave 3)

Wave 3 continued the migration toward the ≥90% target:
- benchmark flow engine extended with runner/sweep flow modules (`benchmark.py` 3,425 -> 2,499,
  -926) while keeping HTTP/SDK, async fake adapters and callback seams in Python.
- core/runtime/world wire metadata moved to TS and adapter implementation consolidated
  (`core.py` 575 -> 359, `runtime.py` 658 -> 483, `world_engine.py` 224 -> 145, world package
  677 -> 458; -634 total).
- remaining small adapters consolidated (`2,532 -> 1,893`, -639; trace line serialization moved
  to TS).
- orchestrator, CLI, solver loop and pi-container engines extended
  (`orchestrator.py` 580 -> 321, `cli.py` 529 -> 400, `solver_loop.py` 511 -> 318,
  `pi_container.py` 683 -> 490; -774).
- Verification: `npm run check` 474 tests (459 pass, 15 namespace skips);
  `npm run test:coverage` 97.68% lines / 91.99% branches / 97.39% funcs; full Python pytest
  777 passed / 82.02%; ruff and mypy gate clean; standalone offline package check passes
  (55 tests, 40 pass, 15 skips).
- Measured production source: 170 TypeScript files / 30,822 lines vs 43 Python files / 8,339
  lines (78.71% TypeScript; up from 53.29% at review start and 72.01% after wave 2). The remaining
  gap to 90% is dominated by `benchmark.py`, Pydantic contract modules and the Python compatibility
  shells for async callbacks.

### QA-04 follow-up · 2026-12-16 (TypeScript production target reached: 91.28%)

A final migration wave reduced Python production source from 8,339 to 3,076 lines while
expanding the TypeScript engines to 172 files / 32,211 lines:
- benchmark engine extended (`benchmark.py` 2,499 -> 591; runner/sweep/evaluation/submission ops).
- core/runtime/world metadata and checkpoint validation moved to TS, Python adapters consolidated
  (`core.py` 359 -> 91, `runtime.py` 483 -> 123, `world_engine.py` 145 -> 32, world package
  -> ~181).
- orchestration shells compacted (`pi_container.py` 490 -> 175, `orchestrator.py` 321 -> 133,
  `solver_loop.py` 318 -> 85, `cli.py` 400 -> 109, `gateway.py` 291 -> 112).
- remaining adapters and contracts consolidated (`agent.py`, `agent_workspace.py`, `audit.py`,
  `models.py`, `secureio.py`, `ts_runtime.py`, etc.; preflight fact collection and checkpoint
  validation extended in TS).
- Hosted retrospective quality follow-up: provenance line refs, schema/driver version,
  `summaryQuality()` acceptance counters and independent `auditRetrospective()` cross-check
  added and pushed on main.
- Final verification: `npm run check` 497 tests (482 pass, 15 namespace skips);
  `npm run test:coverage` 97.71% lines / 91.82% branches / 97.42% funcs; full Python pytest
  781 passed / 85.24%; ruff and mypy gates clean; extracted offline package check still passes.
- Production `src/harness` is now 172 TS files / 32,211 lines vs 43 Python files / 3,076 lines
  (**91.28% TypeScript**). CI workflow fix remains local on `ci/typescript-verify` because the
  PAT lacks `workflow` write scope.

### QA-04 follow-up · 2026-12-16 (review fixes + readable Python baseline)

Review of the 91.28% tree found hosted retrospective audit/quality gaps and
over-compressed Python. This follow-up fixes the code and stops optimizing the
physical-line ratio:
- `summaryQuality()` separates `substantive` notes (facts/ruled-out/next-step)
  from `structured` and `hypothesisOnly`; retention and provenance use the
  substantive denominator so hypothesis-only notes cannot claim retention.
- `auditRetrospective()` checks expected vs rendered body fields per block,
  reports `blocksWithoutContent`/`missingFields`/`expectedFields`, and fails
  when all note bodies are stripped even if headings and source line refs
  remain. The driver writes `_retrospective_audit.json` on every refresh and
  `agent.mjs audit-retrospective <notes-dir>` audits saved notes offline.
- Python adapters were formatted with `ruff format` and lint/type fixes
  restored explicit `def`s for former lambda RPC shims. Physical source is now
  43 Python files / 12,668 lines vs 173 TS files / 32,557 lines (172 `.mts`
  engines + 195-line Pi `.ts` extension), **71.99% physical TypeScript**;
  executable Python statement count is essentially unchanged and remains
  coverage-gated. CI workflow fix remains local on `ci/typescript-verify`
  because the PAT lacks Workflow write scope.
- Verification (re-run after the follow-up): `npm run check` 500 tests
  (485 pass, 15 namespace skips); `npm run test:coverage` 97.51% lines /
  91.87% branches / 97.32% funcs; full Python pytest 782 passed / 83.83%;
  ruff and mypy gates clean; metrics/docs/architecture gates pass.

### QA-04 follow-up · 2026-12-17 (Phase 1 I/O adapter migration)

The first safe I/O adapter slice moved runtime host operations into TypeScript
while preserving Python public APIs and existing durability test seams:
- `audit.py` 263 -> 228 lines: legacy/core audit dispatch, limits, prefetched
  entries and secure engine response validation now go through
  `audit/rpc.mts` over JSON-lines RPC (`audit/cli.mts --rpc`); Python keeps the
  Pydantic report contract, the `_read` prefetch seam and the fail-closed
  boundary. `ts_runtime.RpcClient` gained optional `engine_args` for engines
  that expose an RPC mode beside their CLI.
- `agent_workspace.py` 263 -> 76 lines: workspace creation, seed reading/writing,
  manifest hashing, task-view copy/verification, container permission
  preparation and atomic view sync moved to `agent_workspace/fsops.mts` using
  no-follow directory traversal and same-directory atomic replace semantics.
  Python keeps only the thin RPC adapter, constants and warning logging.
- Progress/World durability writers stay in Python because their tests inject
  fsync/replace failures at the Python OS boundary; only the non-durability
  orchestration layers are safe to move without changing that contract.
- Verification: `npm run check` 516 tests (501 pass / 15 namespace skips);
  `npm run test:coverage` 95.97% lines / 90.20% branches / 96.93% funcs; full
  Python pytest 722 passed / 84%; ruff and mypy gates clean; metrics/docs/
  architecture gates pass.
- Production `src/harness`: 181 TS files / 35,833 lines (180 `.mts` + Pi `.ts`)
  vs 43 Python files / 12,315 lines (74.42% physical TypeScript; src Python
  down 215 lines). Remaining Phase 1 candidates are blocked by explicit Python
  durability/monkeypatch seams; the next large step is the Phase 2/3 host
  migration requiring a public-contract decision.

### QA-04 follow-up · 2026-12-17 (World store I/O migration)

The durable World store operations moved to TypeScript without changing the
Python repository API:
- `world/store.mts` now owns atomic `world.events.jsonl` / `world.snapshot.json`
  export writes with file and directory fsync, `VACUUM INTO` backup creation,
  and idempotent legacy JSONL import with full pre-validation before appending.
- `world/sqlite.py` 249 -> 220 lines: flush/export, backup and legacy import are
  thin RPC calls; Python keeps snapshot caching, Pydantic conversion, revision
  wrappers and the append path.
- World TS tests cover export durability artifacts, backup restore/overwrite,
  legacy import defaults/idempotency and malformed-event rejection before any
  append; Python store tests exercise the compatible repository API.
- Verification: `npm run check` 518 tests (503 pass / 15 namespace skips);
  `npm run test:coverage` 95.96% lines / 90.19% branches / 96.89% funcs; full
  Python pytest 722 passed / 84%; ruff and mypy gates clean.
- Production `src/harness`: 181 TS files / 36,012 lines vs 43 Python files /
  12,286 lines (74.56% physical TypeScript).
