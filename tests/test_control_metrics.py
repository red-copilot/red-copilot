"""Size metrics for the pruned control spine.

The prune removed open-loop subsystems (control plane, queue, worker,
coordination, OTLP export, scoring, suite, evaluation, benchmark registry) and
later the modules no production path imported. These ceilings keep the package
from silently growing back.
"""
from __future__ import annotations

from pathlib import Path

PACKAGE_ROOT = Path(__file__).resolve().parents[1] / "src" / "harness"

# Baselines: 75 modules / 16,997 lines before the control-spine prune, 64 /
# 18,388 after the crew prototype was wired onto the spine, then 55 / 14,130
# after the v2 cut retired the cognition scaffolding (planner, cognition,
# skills, crew, runtime.solver_profile) in favour of the agent-native,
# file-system cognition layer. PLN-04 added `runtime.executors` (the competing
# session scheduler, shared findings channel and budget shares) on top of that
# cut, which is the deliberate +1 module; the line ceiling is re-measured from
# the tree rather than estimated.
#
# The ZCP improvement round added no module: repetition interruption, session
# restarts with a carry-forward brief, the ruled-out projection, executor
# attribution and the summary-section check all live in existing modules.
# Measured before 14,770 lines, after 15,508 (+738: the restart path and the
# brief renderer, the window-relative restart trigger in `progress.py`, and the
# whole-word summary-section marker check). Re-measured from the tree rather
# than estimated.
#
# Pi-RPC-only cut: removed host CLI/Docker/pi-host adapters, JSON mode,
# process_guard and the sidecar Gateway; added the container subagent module.
# Measured 57 modules / 16,391 source lines. RUN-09 removed heuristic steering,
# automatic hint thresholds, world-echo steers and dead repetition state;
# re-measured at 57 modules / 15,890 source lines.
#
# The M1 causal shadow ledger added `harness.ledger` to the control spine. The
# tree was re-measured rather than estimated: 58 modules / 16,685 source lines;
# the ledger completion path later measured 16,950. Stage 0-1 adds the explicit
# `harness.kernel` appender port and moves the trace-to-ledger edge behind it.
# Re-measured from the tree after final-review fixes: 60 modules / 16,983 source
# lines.
#
# The kernel action-authority foundation was extracted into a dedicated
# `harness.kernel.action` module after review: keeping the authority inside the
# 48-line ledger port mixed the adapter, public models and mutable state machine.
# Measured after the focused kernel tests: 61 modules / 18,065 source lines. The
# deliberate +1 module and line increase buy the first durable enforcement point
# for unknown side effects and budget reservation.
#
# QA gate hardening (2026-11-25). The B0 gate batch added no module. Source
# lines moved 18,065 -> 18,075: `secureio.open_regular_file` gained text/binary
# overloads (+20) so the newly gated mypy modules can be checked without
# ignores; the bootstrap workspace-sync lambda became a def (-1); the TSec
# operator messages moved from `print(file=sys.stderr, flush=True)` to
# `typer.echo` (-9). Re-measured from the tree rather than estimated.
#
# QA lifecycle coherence (2026-11-25). B3 added no module. Source lines moved
# 18,075 -> 18,187: `RunStatus` error/cancelled plus `settle_for_status` and
# `resolve_run_phase` (+33), the orchestrator phase trace and status-derived
# terminal settle (+25), and the runner's verifying-before-evaluation ordering,
# exception-path phase traces and status-derived settle (+54). Re-measured.
#
# QA terminal-result guarantee (2026-11-25). B4 added no module. Source lines
# moved 18,187 -> 18,390: the setup guards and shared `_base_result` helper,
# the cancellation/interrupt unwind path that persists before propagating, the
# finalization guard, and the truncated-tail trace parser in `orchestrator.py`
# (+203). Re-measured.
#
# QA recovery skew (2026-11-25). B5 added no module. Source lines moved
# 18,390 -> 18,443: `persist_control_state` (checkpoint then progress) and the
# one-event progress-ahead recovery contract in `runtime/checkpoint.py` (+53),
# plus the call-site swaps. Re-measured.
#
# QA World durability (2026-11-25). B7 added no module. Source lines moved
# 18,443 -> 18,475: the cache write lock (RLock), validated/idempotent legacy
# import, and the fsync'd paired export publish plus `synchronous=FULL` in
# `world/sqlite.py` (+32). Re-measured.
#
# QA observability (2026-11-25). B8 added no module. Source lines moved
# 18,475 -> 18,557: structured boundary loggers plus the ACI, recovery and
# gateway warnings in the run, session, gateway and checkpoint modules (+82).
# Re-measured.
#
# QA deduplication (2026-11-25). B9 added no module and removed duplication:
# `transition_with_trace` / `settle_with_trace` in `runtime/lifecycle.py`
# (+29) replace the hand-written phase blocks in the runner (-42) and the
# orchestrator (-25). Source lines moved 18,557 -> 18,519, so the ceiling is
# ratcheted down with the tree.
#
# First-principles hardening round 1 (2026-11-26). No module added. Source
# lines moved 18,519 -> 18,613 (+94): the shared bounded, truncate-safe cursor
# read `poll_regular_chunk` in `secureio.py` (+45, consumed by the world inbox,
# submission inbox and hint cursor), hardened no-follow/bounded reads of the
# Agent-authored summary in `solver_loop.py` and `runtime/projections.py`
# (+20, including `read_regular_text_prefix`), and the gained-flag continuation
# bookkeeping comment in the TSec sweep (+29 across the test-facing surface).
# Re-measured.
#
# Norma-comparison round 1 (2026-11-28). No module added. Source lines moved
# 18,613 -> 18,699 (+86): the shared `head_tail_clip` helper in `trace.py`
# (+27, adopted from Norma's head+tail tool-output capture; failure summaries
# live at the end of output), its use in the Pi adapter excerpt, head+tail
# previews in the harness Pi extension asset, cheap `world.revision` reads on
# the per-event checkpoint paths, the measured context-pressure restart
# trigger in `progress.py` (+39: provider-reported prompt size tracked on the
# ledger and counted as growth since the previous restart), the
# `context.compacted` trace mirror in `solver_loop.py` and the
# `termination_reason` field on local results in `orchestrator.py`.
#
# Norma-comparison round 1b (2026-11-28): the model proxy retries
# connect-phase upstream failures once in `gateway.py` (+35) - no bytes
# exchanged means no double-billed request; everything after the request
# was sent stays non-retryable. Re-measured.
#
# Cyber Arena benchmark adapter (2026-11-30): +3 modules, +1,609 source lines
# - `benchmark/arena_client.py` (product API + attempt-scoped solver API,
# typed error classification, no token in errors), `benchmark/arena_adapter.py`
# (BenchmarkAdapter: one shared attempt across per-challenge cases, start
# before submit, statement/handout retrieval, environment-only teardown) and
# `benchmark/arena_runner.py` (model-provider guard, flag extractor, sweep).
# This is a new external benchmark contract, not cognition in the Harness:
# the adapter owns provisioning and verdict translation only.
#
# Context-load telemetry (RUN-10, 2026-11-30): +95 source lines
# Refusal accounting + hypothesis reactivation (RUN-11/WLD-06): +318 source lines - the window
# fraction, compaction advisory and failure-streak facts on `progress.py`, the
# telemetry block on `world/context.py`, and the per-session window plumbing.
# Defensive-branch prune (QA-04, 2026-12-01): -30 source lines - the dead
# `getattr`/duck-typed fallbacks and three private directory-fsync copies
# collapsed into `secureio.fsync_directory`. Re-measured.
#
# First-principles core spine (2026-12-02): +8 modules, +1,927 source lines -
# `harness.core` implements the minimal spine (one append-only log, effect
# admission, typed evidence/verdict, a pure stop law, one loop and its read
# model). This is a deliberate growth of the package and a *decrease* of the
# control spine: the core is opt-in and imports no Harness module, so it cannot
# become a second hidden write path. The next slice wires it to one run path
# and deletes the v2 write path it replaces; the package ceilings must be
# ratcheted back down then. `tests/test_core_boundaries.py` holds the core
# itself to a separate 2,000-line / 8-module budget so it cannot grow while the
# old path is still being removed.
# Single core spine (2026-12-01, ADR 0003): -2 modules and -1,548 source lines
# net. Deleted `harness/ledger.py` (791), the `harness/kernel/` package (1,133)
# and the shadow ledger plumbing in `trace.py`; added
# `benchmark/core_session.py` and `benchmark/core_arena.py` to drive the Arena
# path on the core. `harness.core` is now the only core. Re-measured from the
# tree rather than estimated.
# Per-event cost of the SolverLoop (QA-03, 2026-12-05): +138 source lines, no
# module. The read-only `readonly_snapshot` accessor beside the isolating
# `snapshot` (+19 over `world/sqlite.py` and the Protocol), per-record
# identity memos for the context projection's tokens and labels with the
# deferred `FocusItem` and the class-keyed `optional_field` (+95 over
# `world/focus.py`, `world/retrieval.py`, `world/models.py`), one validity
# moment per projection pass (+3 in `world/context.py`) and the call-site
# swaps (+21). In exchange each Agent event costs one context write, one
# progress write, one Agent-view sync and one checkpoint instead of two or
# three of each. Measured on the offline synthetic stream: at 1,200 events
# the whole run went 94.8s -> 20.9s, the per-event cost at the end of the
# stream 127.6ms -> 20.8ms and its growth with history 0.080 -> 0.0065ms per
# history event; on a 3,000-event stream the tree before this change ran out
# of its 180s wall budget at event 1,739 (174.8ms per event) where this tree
# finishes all 3,000 in 73.3s. Re-measured from the tree rather than estimated.
# Resume replay fix (RUN-02, 2026-12-05): +14 source lines, no module -
# `SolverLoop.restore_processed_event_ids` (+12), which puts the dedupe
# identities a checkpoint saved back into the loop's own map under its cap
# where the old restore updated a copy, and the comment at its one caller (+2).
# Re-measured from the tree rather than estimated.
# Arena core audit (VER-03): bounded SQLite snapshot and replay in the
# existing audit path. Re-measured at 21,336 source lines, with no new module.
# Core TypeScript migration (QA-04, 2026-12-15): the eight Python core modules
# (1,995 lines) were replaced by the thin `harness/core.py` compatibility
# adapter over the TypeScript engine. Re-measured at 62 modules / 20,567 lines
# rather than estimated; the ceiling is ratcheted down with the tree.
# Offline contract and streaming replay follow-up: +41 lines in audit.py and
# world/sqlite.py+reducer.py; re-measured from the tree at 20,608 lines.
# Thinking/context follow-up: +6 lines in pi_adapter.py; re-measured at
# 20,614 lines.
# World TypeScript migration: Python context/focus/retrieval/reducer files
# (1,390 lines) replaced by the `world_engine.py` adapter and thinner SQLite
# wrapper; re-measured at 59 modules / 19,540 lines.
# TypeScript migration completion (2026-12-16): after the benchmark, core/
# runtime/world, orchestration-shell and adapter waves, the Python package
# measured 43 modules / 3,076 lines. A quality follow-up restored readable
# Python formatting (`ruff format`), expanding the compatibility adapters to
# 43 modules; dead compatibility helpers and stale mirrors were removed in the
# subsequent cleanup, leaving 12,539 physical lines. src/harness is 179
# TypeScript files / 35,117 lines (178 `.mts` engine sources plus the 195-line
# Pi `.ts` extension) vs 43 Python files / 12,539 lines — 73.69% physical
# lines, with the control and domain logic already TypeScript-led. Stop
# chasing physical-line ratios; keep the ceiling at the measured tree.
#
# Phase 1 I/O adapter migration (2026-12-17): audit orchestration/file-read RPC
# and workspace filesystem/seeding/task-view/sync operations moved into
# `audit/rpc.mts` and `agent_workspace/fsops.mts`. Python drops from 12,539 to
# 12,315 physical lines (43 modules); `audit.py` and `agent_workspace.py` are
# thin RPC adapters. Re-measured from the tree rather than estimated.
#
# World store I/O migration (2026-12-17): world export/fsync, SQLite backup and
# legacy JSONL import moved into `world/store.mts`; `world/sqlite.py` is a thin
# adapter around store/import/backup ops. Python drops from 12,315 to 12,286
# physical lines (43 modules). Re-measured from the tree.
# Bug audit hardening round (2026-12-18): benchmark run-directory sanitization,
# provision/submission cleanup, TSec submission retry state, Docker verifier
# timeout container cleanup, gateway trusted call seeding/stream cleanup,
# orchestrator signal deferral, Pi container failure cleanup and secure I/O
# cursor hardening add 211 lines (43 modules). Re-measured from the tree.
MAX_MODULES = 43
MAX_SRC_LINES = 12_497


def _module_names() -> set[str]:
    names: set[str] = set()
    for path in PACKAGE_ROOT.rglob("*.py"):
        parts = list(path.relative_to(PACKAGE_ROOT).with_suffix("").parts)
        if parts and parts[-1] == "__init__":
            parts = parts[:-1]
        names.add(".".join(parts))
    return names


def _total_lines() -> int:
    return sum(
        len(path.read_text(encoding="utf-8").splitlines())
        for path in PACKAGE_ROOT.rglob("*.py")
    )


def test_package_module_count_is_lean() -> None:
    assert len(_module_names()) <= MAX_MODULES


def test_package_source_lines_are_lean() -> None:
    assert _total_lines() <= MAX_SRC_LINES
