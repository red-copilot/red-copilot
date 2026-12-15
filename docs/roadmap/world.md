# WLD — World state and retrieval

**Scope:** `world/`, `aci.py`. The SQLite event repository, reducers, inbox ingestion, provenance labels, snapshots and deterministic retriever exist; World is not assumed to be a DAG.

### WLD-01 [x] P1 — State integrity and semantics
Deliver: event authority, revision CAS and idempotence plus provenance tiers for claim/evidence/verified, validity windows, supersession and contradiction, with migration tests.
Accept: deterministic replay, append/inbox duplication, concurrent-writer conflict, stale evidence and malicious trust-escalation tests.
State: implemented; actor-derived tiers, timezone-aware validity windows, revision CAS, idempotent append, conflict detection and deterministic replay are covered by `tests/test_sqlite_world.py`.

### WLD-02 [x] P1 — Decision-useful context
Deliver: query current goals, valid capabilities, blockers, contradictions, evidence references and relevant failures within a bounded prompt budget, with deterministic output and disclosure of missing knowledge.
Accept: golden retrieval fixtures, no stale capability promoted, context staying within budget and changing when evidence status changes.
State: implemented via `WorldRetriever` and `WorldContextBuilder` with validity filtering, contradiction links and empty-section disclosure.

### WLD-03 [x] P2 — Compact storage, query and snapshots
Deliver: retention and compaction without losing provenance, indexed SQLite queries and periodic snapshot/restore.
Accept: replay parity after compaction, large synthetic runs within the stated latency and storage budgets, corruption detection.
State: implemented; the 1,000-event fixture stays under 10s plain and 30s under branch coverage, 32 MiB traced allocation and 20 MiB stored bytes with replay/export/snapshot parity checks, backup/restore and corrupt-snapshot detection. SQLite is the only live store; a validated, idempotent legacy JSONL import remains as a one-time migration path. The authoritative DB uses `synchronous=FULL`, export files are fsynced and published as a pair with a directory fsync, and the informational snapshot cache is serialized with writers. Evidence: `tests/test_sqlite_world.py`.

2026-12-15. Repository connections close when the transaction scope ends, including
exception paths and backup destinations. Holding strong references during initialization
plus 100 revision reads left 103 of 103 connections open before the fix and zero after
it. Integrity checks now replay and count events in a single scan of the same SQLite
snapshot as the materialized state. The duplicate-event path reads before commit and
preserves the original exception. See `tests/test_sqlite_world.py`.

### WLD-04 [ ] experimental — Learning-based retrieval
Deliver: only propose after WLD-02 ablations establish retrieval bottlenecks, comparing against the deterministic baseline on held-out domains.
Accept: measurable success gain relative to cost, reproducible offline model availability and a rollback path.

### WLD-05 [~] P2 — Token-budget-aware context assembly
Deliver: bound `world.context.txt` (focus plus state projection) by an offline token estimate instead of character counts alone.
Accept: rendered context stays within the configured token budget with the focus share preserved; `None` keeps the legacy character budgets byte-identical.
State: implemented (`WorldContextBuilder.token_budget`, `estimate_tokens`, `--context-token-budget`); a live-run ablation remains before acceptance.

### WLD-06 [x] P1 — Credential-triggered reactivation of ruled-out paths
Deliver: give the World a structured way to re-open a refuted hypothesis when a new credential,
session or privilege makes its blocking fact stale, and render the re-opened set at the top of
`world.context.txt`. Also label observation strength (`verified`, `confirmed-vuln`,
`version-match`, `credential`, `surface`) without turning the label into a score.
Accept: a new valid credential re-lists a hypothesis ruled out for missing that credential;
unrelated stale negatives stay under "Ruled out"; the output is deterministic and the context
budget is preserved. This is an observation, not a Harness-authored plan: the Agent decides
whether to re-test the path.
State: implemented. `Hypothesis.blocked_by` accepts `missing_credential`, `missing_session`,
`missing_privilege` and `target_scope`; `WorldContextBuilder._reactivation_signals` reads only
trusted (`evidence`/`verified`) observations and capabilities, and renders matching hypotheses
in `## Re-opened hypotheses` while removing them from `## Ruled out`. Agent-claimed capabilities
do not trigger it. Evidence: `tests/test_world_context.py` (re-open vs unrelated, claim ignored,
no declared blocker, labels), `tests/test_world_hypothesis.py` (schema + ACI write path).
Source: [the 2026-10 frontier audit](../frontier-audit-2026-10.md), defects D3/D5.

**Non-goals:** full causal simulator, mandatory graph planner, vector database without measured value.


### WLD-03 follow-up · 2026-12-15

`SQLiteWorldRepository.replay()` now streams events through `iter_events()` instead of
materializing the full event list. Legacy JSONL import (two validation/append passes), export
writing and `integrity_check()` event-export replay also stream line by line, and the reducer
accepts any `Iterable`. Measured with 10,000 events over 100 state objects in three paired
runs: old full-list replay peaked at 16.285 MiB traced allocation; streaming replay peaked at
0.170 MiB (98.96% lower), with identical final `WorldSnapshot`. Evidence:
`tests/test_sqlite_world.py::test_replay_streams_events_without_materializing_the_event_list`
plus the existing transaction/reopen/replay/integrity tests.

### WLD-03 follow-up · 2026-12-15 (TypeScript World core)

World reducer/retrieval/focus/context/SQLite store moved from Python modules
(`context.py`, `focus.py`, `retrieval.py`, `reducer.py`, and the core of
`sqlite.py`) to `src/harness/world/*.mts`, bundled to `world/engine.mjs`; the
old logic files were deleted. `world_engine.py` is the thin compatibility
adapter, `world/sqlite.py` keeps only export/fsync/backup plumbing and Pydantic
conversion, and `world/models.py` remains the schema. Evidence: 11 `node:test`
cases in `tests/world/engine.test.mts`, plus existing Python World, SQLite,
solver-loop and untrusted-inbox tests; full Python suite passed after the
migration. TypeScript coverage stays above the 95% gate (95.38%); Python
package size dropped to 59 modules / 19,540 lines.
