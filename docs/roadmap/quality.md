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

### QA-04 [~] continuous — Architectural hygiene
Deliver: enforce import direction, no redundant wrappers, duplicate lifecycle logic or premature infrastructure, and documented public contract migrations.
Accept: dependency checks in CI; PRs that add modules justify ownership, public API and tests.
State: the AST import guard (nested imports, dynamic-import aliases, `eval`/`exec`), the frozen control-spine closure and the module/line ceilings run in the regular suite.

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

M0/M1 causal ledger shadow (2026-10-22). Added the deliberate control-spine module
`harness.ledger`, an append-only SQLite WAL store with a SHA-256 hash chain, trace-to-record and
replay adapters, and a terminal `ledger.comparison.json` diagnostic. The package ceiling was
re-measured from the tree and set to 58 modules / 16,685 source lines. The public contract, trust
tiers, hash-chain limitation, failure isolation and `HARNESS_LEDGER_SHADOW=0` rollback are frozen in
[ADR 0001](../adr/0001-causal-ledger.md). Validation: `.venv/bin/python -m ruff check .` clean;
targeted architecture/docs/control/ledger/smoke suite 31 passed; full `.venv/bin/python -m pytest -q`
513 passed with one Starlette/httpx deprecation warning. v2 remains the production read path, M2 is
not started, and no live Docker recovery matrix or TSec sweep was run.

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
artifact, the ledger shadow must never fail a run, and the TSec/Arena/SDK handlers classify an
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

