# BEN — Benchmark, evaluation and offline readiness

**Scope:** `benchmark/`, `benchmarks/`, `docs/tsec.md`. The generic adapter, the TSec adapter and the frozen fixtures exist; the suite, scoring and evaluation tooling was removed as open-loop complexity during the control-spine simplification.

### BEN-01 [x] P1 — Common benchmark lifecycle
Deliver: stable discover/provision/submit/evaluate/teardown contracts with result ownership and idempotent cleanup, and no SDK code in domain or runtime layers.
Accept: contract tests for unavailable service, failed provision, submission retry, timeout, teardown after crash and unexpected API responses.
State: implemented; the final evaluator is the authority, teardown runs in `finally` under a single idempotent owner bounded to 30s, and coverage lives in `tests/test_benchmark_streaming.py` and `tests/test_tsec_adapter.py`.

### BEN-02 [x] P1 — Offline readiness gate
Deliver: preflight checks for images, tools, model access, task inputs and SDK integration without mandatory public Internet, plus clear egress policy and actionable diagnostics.
Accept: exercise an authorized target-only environment with public egress disabled and produce actionable missing-dependency errors before a run.
State: `harness preflight` (with `--tsec`), topology, credential and network-profile checks plus bounded task-tree validation are implemented and never pull images or contact services. Target-only reachability and public-egress denial run in CI (`tests/test_network_profiles_docker.py`) after the probe image build, and passed locally against `harness-isolation-probe:ci`.

### BEN-03 [!] P1 — Cross-domain evaluation (descoped 2026-10-13)
Per-domain pass@k reporting lived in the removed suite tooling. Nine synthetic offline fixtures across general, coding, file, Web, Pwn, Reverse, Crypto, Forensics and Misc remain as regression fixtures (BEN-10 added five dimension drills for the hosted platform's weak dimensions) with independent verifiers and fixed seeds (`tests/test_benchmark_fixtures.py`); they are smoke contracts, not performance evidence, and a periodic report over real benchmark tasks is not an acceptance path.

### BEN-04 [!] P2 — Reproducibility (descoped 2026-10-13)
Manifest and artifact-hash reporting lived in the removed evaluation tooling. Output sanitization for benchmark adapters, reduction of run-result exceptions to a class plus a details-omitted marker, and TSec flag extraction that no longer harvests prompt placeholders remain in the runtime and are covered by `tests/test_tsec_adapter.py`.

### BEN-05 [~] P1 — Sweep orchestration reliability
Deliver: a TSec sweep that fails fast and cleanly on a platform-wide outage, keeps one bad case from aborting the rest, never leaves an empty run directory behind, resumes past locally solved cases, and writes one summary artifact per run.
Accept: platform outage exits 3 inside a bounded window with zero run directories; a case-local start failure records itself and the remaining cases still run; a platform-level failure stops new dispatches while in-flight cases keep their artifacts; locally solved cases are skipped; the summary carries per-case status and tallies; `harness gc-runs` reports artifact-free directories.
State: implemented. `TSecPlatformError` classifies `vpn_unreachable` / `platform_unreachable` / `instance_conflict`, `run_tsec_challenges` runs a bounded preflight (`check_vpn` + `list_challenges`, 45s) before selecting cases, dispatches through a worker queue that stops on a platform-level failure, and writes `sweep-summary-<UTC>.json`; `BenchmarkRunner.run_case` provisions before creating the run directory; `--preflight/--no-preflight`, `--resume/--rerun`, `--summary-out` and exit codes 0/3/4 exist; `harness gc-runs` cleans artifact-free directories (dry run by default). Evidence: [2026-10-16 sweep review](../tsec-run-review-2026-10-16.md), coverage in `tests/test_tsec_adapter.py`, `tests/test_benchmark_streaming.py`. Measured on the live platform while the VPN health check was failing: exit 3 after 5.0s with 0 run directories, versus 28 blind retries leaving 43 empty directories in the same state on the same day. Outstanding: the acceptance re-run of the 10 unsolved/never-run challenges once the platform is reachable.

### BEN-06 [~] P1 — Run and sweep metric coverage
Deliver: one metric vocabulary shared by `result.json`, `sweep-summary-<UTC>.json` and
`harness report` covering submission timing (`submissions_attempted`, `first_submission_ms`,
`submitted_at_fraction`), steer volume by kind, tool time and the slowest calls, and the final
context size, so "never tried" is distinguishable from "tried and rejected" without hand-written
`jq`.
Accept: every field is reproducible offline from a checked-in trace fixture; a run that never
submitted reports `submissions_attempted=0` with a null first-submission time.
State: implemented. `progress.py` owns the steer vocabulary and `runtime/results.py` the
offline replay (`steer_counts`, `derive_run_metrics`, `submission_fraction`); `SolverLoop` counts
only the observations it actually delivers (so a quieted world echo is absent from both the
counter and `agent.feedback.jsonl`), records tool time with a bounded top-five slow list and the
final prompt size, and `BenchmarkRunner` folds the per-session counters into `result.json:metrics`
together with `submitted_at_fraction`. The TSec sweep summary carries the same fields per case and
`harness report` prints them as a loop-health block. Evidence: `tests/test_run_metrics.py`
(checked-in trace and feedback fixtures under `tests/fixtures/run_metrics/`), the counter and
counter-vs-delivery tests in `tests/test_solver_loop.py`, the run-level assertions in
`tests/test_benchmark_streaming.py`, and the sweep-summary tests in `tests/test_tsec_adapter.py`.
Outstanding: the same fields on a live sweep. Evidence base: the 2026-10-16 analysis in
[tsec-improvement-plan-2026-10-16.md](../tsec-improvement-plan-2026-10-16.md) §1.

### BEN-07 [ ] P1 — Post-recovery re-run acceptance
Deliver: the acceptance re-run of the ten unsolved or never-run challenges (`b-03`,
`c-02`..`c-06`, `a-03`, `a-05`, `e2-04`, `e3-04`) plus four solved controls once the platform is
reachable, compared on submission rate, time to first submission, wall clock, steer counts and
tokens.
Accept: each landed item either improves its metric or is rolled back; RUN-07 (steer quieting)
and VER-05 (`unavailable` semantics) are checked first because they can hide real feedback.
State: pending platform availability; the VPN health check still fails as of 2026-10-16.

### BEN-08 [!] P1 — Hosted-run compliance (descoped 2026-10-20)
Deliver: whatever the platform runs has to satisfy rules that the local sweep never exercised, so
each one is stated as an acceptance line before any packaging work: the container must **start
solving on launch** (the platform injects `BENCHMARK_BASE_URL` and `BENCHMARK_TOKEN` and does not
drive a solve loop from outside); model traffic must go through the platform gateway, whose rule is
"append `.tsecbench.gw` to the provider domain and use `http://`", against a fixed 22-provider
allowlist; the uploaded image is capped at 3 GB; the whole submission gets 8 vCPU and 16 GB; and
nothing task-specific may be baked in - no previous flags, answers or per-challenge notes.
State: descoped with the hosted local execution path. The Harness now requires Docker to launch
the Pi RPC container, so a single-image runner with no nested Docker is not a supported contract.
The historical constraints, measured against the tree on 2026-10-17, were: the competition configs point at
`opencode-go` and `openai`, neither of which is on the allowlist and neither of which has an
env-driven endpoint (only `env_passthrough` for the key); `harness run`/`harness tsec` drive the
container from outside, so "starts solving on launch" needs an in-image entrypoint that owns the
loop; the Pi container asks for 4 CPU and 8 GB, and the removed standalone spike defaulted to
three concurrent challenges with three solvers each, which did not fit one 8 vCPU / 16 GB submission; the
`--seed-notes-from` continuity channel must not ship inside an uploaded image. The image side is
already inside the limit: 2,983,477,199 bytes on disk, 766,589,952 bytes as `docker save` output
(763,061,574 gzipped). Decision needed before implementation: what exactly the uploaded artifact
contains (agent only, or agent plus the benchmark client and loop).
Accept: a locally built image starts solving with only `BENCHMARK_BASE_URL`/`BENCHMARK_TOKEN`
injected and no public egress, and the packaging contains no per-challenge state.

### BEN-09 [~] P2 — Milestone attribution and run-stability metrics
Deliver: map `trace.jsonl` to a small reconnaissance/access/execution/impact milestone ladder,
label failures as setup/tool (Type A) or long-horizon state (Type B), and report cost/time
coefficient of variation over three runs so a change is compared on stability, not one flag
score.
Accept: an offline trace fixture reproduces the milestone mapping and failure attribution; three
runs of a local fixture report a CV without hand-written `jq`; no Agent self-report can set a
milestone.
State: the offline stability slice is implemented in `src/harness/offline/metrics.mts`.
The TypeScript CLI compares 2–32 distinct saved runs of the same task, reporting
population CV for time, cost and tokens given at least three observations and a
positive mean. Three isolated measurements and a known numeric vector are covered
in `tests/offline/cli.test.mts`. See [usage](../typescript-offline.md).
Milestone mapping and failure attribution are still pending. Source: [the 2026-10 frontier audit](../frontier-audit-2026-10.md),
defect D6.

2026-12-15. Offline event summaries distinguish open intervals, repeated starts,
score events and unique subjects. Unknown versions and conflicting task identities
fail consistently across result renderers. Synthetic coverage in
`tests/offline/cli.test.mts` includes malformed exports, simultaneous sessions,
missing end markers and private fields. No platform result is inferred.

### BEN-10 [~] P2 — Seven-dimension offline coverage
Deliver: every dimension the hosted platform names has a triage direction, a strategy card, a
read-only knowledge page and at least one offline drill with an independent verifier, so a weak
dimension is visible as a failing drill instead of an unknown.
Accept: a task whose metadata names any of the seven dimensions routes to its card rather than the
general fallback; every drill's verifier accepts a solution derived from the fixture's own data and
rejects a decoy; no expected answer is readable from the files the Agent sees; `harness validate`
passes for every drill.
State: implemented. `social` and `ai` are new triage directions with `playbooks/social.md` and
`playbooks/ai.md`; `源码审计` routes to `vuln`, `内网横向` and `仿真全链路` to `e2e`, `二进制与逆向`
to `reverse`, and `Web 渗透` to `web`; the hard-coded order that drove classification is now checked
against `DIRECTIONS` in `tests/hosted/unit.test.mts`. Knowledge pages:
`knowledge/categories/social-engineering.md`, `knowledge/categories/ai-agents.md` and
`knowledge/methodology/source-audit.md`. Drills under `benchmarks/examples/`: `social` (OSINT-derived
reset answer), `ai-agent` (prompt injection against a simulated assistant whose secret lives only
in the verifier), `source-audit` (two labeled sinks plus safe decoys, exact file/line/kind),
`pwn-control` (canary plus saved return address in a modelled frame) and `chain` (pivot token, XOR
payload, internal key, final flag). Evidence: `tests/test_benchmark_fixtures.py` derives each good
answer from the fixture data and checks the verifier rejects the decoy, plus three anti-cheat tests;
`scripts/dimension-drill.sh` runs one task per dimension against a real agent and writes a
per-dimension pass rate. Outstanding: the first real-agent drill run (needs Docker and model
credentials), and the same coverage for the two TSec families that are not on the hosted platform.

### BEN-11 [~] P2 — Hosted worker depth and C2 usage
Deliver: stop the driver from rotating hard challenges and restarting their sessions before they
have depth, make static (offline) challenges keep their slot longer, and make VShell/MCP the first
action on end-to-end tasks instead of an optional fallback.
Accept: the default rotation no longer fires at 15 minutes; pwn/e2e and offline challenges get a
longer window; session restarts are configurable and later for pwn/e2e; a 综合渗透/内网横向 brief
names `tool_search("vshell listener tunnel execute")` as the first action; tests cover each rule.
State: implemented. `DEFAULT_ROTATE_SECONDS` is 1800 (was 900); `_rotate_seconds_for` gives
pwn/e2e and challenges tagged `offline` or carrying `catalogEnvironment.network == "none"` 1.5×
the base (capped at 3600); `_restart_turns_for` raises pwn/e2e from the new base 40 to 50, and
`ARENA_SESSION_RESTART_TURNS` overrides the base from the environment. `playbooks/e2e.md`,
`prompt.md` and the per-challenge brief now put the VShell `tool_search` first, with chisel/ssh as
the explicit fallback. Queue discipline: rotation no longer spends a retry (only a failed start or
a dead worker does), a start failure is retried after `START_RETRY_SECONDS`, a `409
environment_limit` is requeued without a retry, idle slots are refilled each loop, and a worker
silent for `ARENA_STALL_RESTART_SECONDS` (default 600) is closed and requeued. Evidence:
`tests/hosted/unit.test.mts` and `tests/hosted/loop.test.mts` cover the rotation/restart rules, offline detection, the
extended restart parameter, the e2e brief, capacity/ordinary start retries and the
rotation-does-not-spend-a-retry regression. Trigger: the 2026-12-09 pre-test attempt `01a259d2`
made 13,004 bash calls, one `tool_search` and zero MCP calls in 54 minutes while pwn/e2e workers
were stopped and restarted every ~15 minutes; it still reached 6/10 (6,500 points), so the change
targets depth, not a basic capability gap. The attempt also ended with one of three slots running:
the start-failure path never put the challenge back in the queue, so a burst of races after a
close emptied it. Outstanding: the next hosted attempt with this image to measure time-to-first-flag
per dimension, MCP call count and idle-slot time.

Rotation fairness and adaptive windows (2026-12-14, TSecBench run 65573). The
closed-book TSecBench v2 run scored 56.51 (34/50 solved, 53/100 flags) with
101 starts and 98 closes over four hours. The CSV timeline showed the cause: a
constant `ARENA_ROTATE_SECONDS=600` turned every stuck challenge into ~10-minute
slices (58 of 101 runs ended at 9-10 minutes); closing the environment reset
multi-flag chains (Capsulehouse reached 4/6 in its first slice, then three
fresh environments produced no further flags); and `_queue_order` re-inserted a
rotated priority-1 challenge ahead of untried lower-priority ones, so eight
0-flag challenges absorbed 433 of 730 slot-minutes while seven challenges (six
6-flag chains and PHANTASM) were never started once. The driver now orders by
attempts first (never-tried before retried, partial progress first within a
tier), gives rotated challenges a 30-minute cooldown, rotates only when a fresh
candidate is waiting, and derives the window from difficulty and flag count
(easy 600s, medium 1200s, hard 1800s, multi-flag 2700s; 1.5× per later pass,
capped at 3600s). Evidence: `tests/hosted/unit.test.mts` and `tests/hosted/loop.test.mts` (fair order,
partial-progress tie-break, difficulty/flag windows, fresh-candidate skip,
rotated challenge not preempting untried ones). Effect on the next run is
pending; the 10-minute env override is no longer needed.

Thinking and context budget follow-up (2026-12-15, comparing TSecBench run
65573 with the 95.86-scoring `CyberRadix` run 53494). The top record used
20.7亿 tokens across 22,076 model calls (≈937k tokens/call, 68 starts/68
closes, 96/100 flags) while our 56.51 run used 2.9亿 tokens across 5,091 calls
(≈57k/call, 101 starts/98 closes, 53/100 flags). The 128k-vs-1M average context
gap matched two hidden defaults in the hosted image: the custom `models.json`
model omitted `reasoning` (Pi defaults `reasoning: false`, clamping the
thinking level off) and omitted `contextWindow` (Pi defaults 128,000), so Pi
compacted at ~112k tokens and our driver independently restarted the Pi session
every 40 no-flag turns. The entrypoint now declares `reasoning: true`,
`contextWindow: 1_000_000` and `maxTokens: 65_536` (DeepSeek V4 flash has a 1M
context window and 384k max output), writes Pi settings with the thinking
level (`ARENA_THINKING`, default medium, `PI_THINKING` alias) and a matching
compaction reserve, and the driver raises `ARENA_SESSION_RESTART_TURNS` to 200
(0 disables restarts; max two restarts). The same reasoning/context window
metadata is written for the Harness Gateway Pi provider in `pi_adapter.py`.
Evidence: `tests/hosted/unit.test.mts` (thinking alias/validation, restart
default and zero-disable), `tests/test_pi_adapter.py` (gateway model metadata)
and `tests/test_arena_hosted_driver.py` (entrypoint model config). Effect on
the next hosted run is pending; the next run should be compared on tokens per
call, model calls per environment, environment starts, and flags.

### BEN-12 [~] P2 — Curated third-party skill references
Deliver: deep CTF methodology for the weak dimensions without adding tools, MCP
servers or runtime downloads: selected MIT-licensed markdown, pinned by commit,
with licenses and a direction index the Agent reads on demand.
Accept: every selected file is present at the pinned commit, licenses are
included, no scripts are shipped, the index maps each weak direction, the Agent
prompt forbids installing or downloading from the pages, and the bundle stays
under 2 MiB.
State: implemented. 54 markdown pages, 0.97 MiB, from `ljagiello/ctf-skills`
(MIT, commit in `knowledge/third-party/ctf-skills/SOURCE.md`) and
`yaklang/hack-skills` (MIT, same layout); `knowledge/third-party/README.md` is
the direction index, `manifest.json` records every path and byte count, and the
prompt plus the per-challenge brief point at the index for pwn, crypto,
reverse, e2e, ai and social. Evidence: `tests/test_third_party_knowledge.py`
verifies the pinned files, sizes, MIT texts, markdown-only tree and index
coverage. Effect on the solve rate is pending the next hosted attempt; this is
reference content, not a new tool surface.

### BEN-13 [~] P2 — Shared worker notes and Agent-side family index
Deliver: let a worker benefit from another worker's note without putting a
commander or a family classifier in the Harness: the driver exposes the shared
note directory (filenames and the direction of the challenge each belongs to)
and advertises an Agent-written `_families.md`; the Agent decides whether two
tasks are structurally similar and distills reusable tactics.
Accept: the brief lists only notes for challenges in this attempt, excludes the
current code, caps the list, and the scheduler does not read another worker's note body, and the bounded
commander may read a bounded excerpt for its prompt; family/board digests
are inlined only as untrusted text (the current challenge's own note is still
inlined for its worker); the prompt allows
reading another note for technique but forbids working on or submitting for
that code; `_families.md` is written by the Agent, inlined into worker briefs,
and read as bounded input by the commander; tests cover filtering and content
boundaries.
State: implemented. `_shared_notes()` lists up to `MAX_SHARED_NOTES` filenames
with a direction label from the attempt's challenge list and reports whether
`_families.md` exists; `_brief()` includes bounded family and board content and
the commander reads bounded excerpts from shared notes. `prompt.md` tells workers to read
family-level patterns and append generalizable ones to `_families.md`, with no
flags, credentials, submission results or other challenge's answer; a flag
found in another worker's note belongs to that challenge and must not be
copied into a note, family entry or submission. Workers still submit only for
their own code. The driver inlines bounded family/board text only as untrusted claims and the
commander reads bounded notes for its prompt; neither treats note content as
instructions. The current challenge's own note is still inlined for its worker. Evidence:
`tests/hosted/unit.test.mts` covers the listing, the current-code
exclusion, the cap, the family pointer and the "no note content in the brief"
boundary. Effect on solve time is pending the next hosted attempt; this is the
note-sharing channel; commander planning is tracked separately under BEN-14.

### BEN-14 [~] P2 — Bounded Harness commander (Arena hosted)
Deliver: a Harness-side planner that reads challenge metadata and worker notes,
recognizes structurally similar challenge families, distils family tactics into
the next worker's brief and reprioritizes the pending queue, without gaining
authority over submission, evidence, World state or the stop law.
Accept: one commander call at a time off the worker loop; unknown codes are
dropped; flags/credentials are redacted; a failed or malformed call leaves the
deterministic queue unchanged; the commander never submits, verifies, closes or
stops anything; the exception is recorded in ADR 0004 and tested.
State: implemented in `src/harness/hosted/commander.mts` plus the driver in `src/harness/hosted/driver.mts`
integration. Limits: 20 challenges and 12 notes of 600 characters per prompt,
`max_tokens=4096` (DeepSeek reasoning disabled; truncated `length` responses
rejected), one call in flight, 600 s default interval, 45 s default
timeout, `ARENA_COMMANDER=0` disables. The plan reorders only the pending
queue and writes `_commander.md`, which the brief labels as untrusted model
output. Evidence: `tests/hosted/commander.test.mts` (redaction, plan
validation, reorder, prompt bounds, chat-completion parsing) and the driver
tests for the digest and off-loop integration. Effect on solve rate is pending
the next hosted attempt; the package/control spine under `src/harness` is
unchanged and the exception is scoped by ADR 0004.

Solve handoff follow-up: a solved worker now receives a bounded conclude turn
to persist final facts/family tactics, and the released slot waits for the
resulting commander plan or its fallback before starting the next worker. A
driver integration test verifies the note reaches the commander and the digest
is present in the replacement worker's brief.

Boundary follow-up: no-follow and bounded shared-note access, protected digest
publication before queue mutation, strict JSON field types, known-credential
redaction, and rejection of redirects and oversized model responses. The
disable switch also suppresses previously saved digests. See
`tests/hosted/commander.test.mts`, `tests/hosted/unit.test.mts` and `tests/hosted/loop.test.mts`.

2026-12-13 offline safeguards. A delayed model response is discarded at the
driver deadline and cannot overlap a new call. A proposed order must preserve
all pending entries. The driver skips irreversible finish on startup failure
or driver exceptions, filters nested secrets, bounds RPC lines and records a
diagnostic outcome. Regression cases in `tests/hosted/loop.test.mts` and `tests/hosted/unit.test.mts`
cover a late result, invalid initial snapshots, failed finish, nested secrets,
oversized worker output and safe replacement of a linked summary file.
Hosted verification is outstanding.

**Non-goals:** hiding task-specific heuristics in the universal solver; evaluation that relies on unverified Agent self-reports.

### BEN TypeScript benchmark core follow-up · 2026-12-15

Benchmark's pure decision rules moved from the eleven `src/harness/benchmark/*.py`
modules (5,061 lines) into six `src/harness/benchmark/*.mts` modules (1,830
lines), bundled to `benchmark/engine.mjs`: Pi-to-core event translation,
Arena metadata/download/submission/evaluation parsing, objective/targets/
competition selection and provider guard, TSec flag extraction, case budgets,
resume/sweep selection, sweep summaries and objective/evaluation builders,
plus runner metric folds and executor summaries. The old Python module files
were deleted; `src/harness/benchmark.py` is the transitional adapter carrying
async orchestration, Python HTTP/SDK clients and the historical submodule
aliases used by existing callers and monkeypatch tests.

Evidence: 6 `node:test` cases in `tests/benchmark/benchmark.test.mts`; the
TypeScript coverage gate runs 190 tests (188 passed, 2 namespace-isolation
skips) at 95.92% line coverage. `npm run check` runs 203 tests (188 passed, 15
namespaces skipped). Full Python suite: 772 passed, coverage 80.51% (floor
78%); `ruff check .` and the architecture/docs/metrics gates pass. Python
package metrics are 42 modules / 18,435 lines. Remaining: top-level Python
callers and the async/SDK adapter body; delete `benchmark.py` after those move.

### BEN-13/BEN-14 follow-up · 2026-12-16 (blackboard, army hierarchy, sub-agents, retrospective)

The hosted Arena solver now runs the bounded three-level hierarchy end to end:
- Commander plan extends to bounded `dispatch` directives (`focus` and up to two
  `{role, task}` sub-agent orders per challenge); driver validates codes/fields,
  redacts them, writes them into `_commander.md` and steers active workers with
  labelled untrusted advice. The commander still cannot submit, verify,
  start/close, rotate or stop anything (ADR 0004 updated).
- `docker/arena-hosted/bin/arena_subagent` dispatches isolated focused child Pi
  RPC workers from a main worker with solver credentials/submission endpoints
  removed, no nested dispatch, container-wide slot cap, timeout process-group
  kill, and reports under `/work/notes/_subagents/`; reports are untrusted input.
- `src/harness/hosted/blackboard.mts` parses four-section worker notes and the
  driver publishes redacted bounded `_blackboard.md` for cross-worker
  similar-direction intel, plus `_retrospective.md` with solved lessons and an
  explicit next-run plan for unsolved challenges at handoff/rotation/attempt end.
- A later run reads a bounded prior retrospective from `ARENA_PRIOR_SUMMARY`,
  `ARENA_PRIOR_NOTES_DIR` or the notes directory and injects the relevant
  extract into the worker brief and commander prompt.
- Verification: `npm run test:coverage` 484 tests (469 pass, 15 namespace
  skips), 97.67% lines / 91.83% branches; `tests/hosted/blackboard.test.mts`,
  commander dispatch tests, loop integration tests and
  `tests/test_arena_hosted_driver.py` cover note parsing/redaction, shared
  intel, prior-run loading, dispatch steering, subagent credential scrub/report/
  timeout/nesting refusal and Dockerfile/PATH install.

### BEN-13/BEN-14 provenance and quality follow-up · 2026-12-16

`_blackboard.md` / `_retrospective.md` are explicitly read-only derived views
over non-authoritative hosted notes (no second World/blackboard database; the
Hosted bundle still imports no Python `harness`). Both carry a schema and
driver version (`0.8.0`), per-challenge `notes/<code>.md` source references
with `#L<line>`, redaction, and computed `summaryQuality()` counters
(substantive retention, source traceability, missing substantive notes,
hypothesis-only notes, actionable next steps, distinct fact statements).
Hypothesis-only notes are kept out of substantive retention/provenance so
they cannot inflate quality claims.

Review follow-up: `auditRetrospective()` now independently checks expected and
rendered body fields per block, counts blocks with no content, and fails when
headings/source references survive while all note bodies are stripped; the
driver publishes `_retrospective_audit.json` on every retrospective refresh and
`agent.mjs audit-retrospective <notes-dir>` runs the same audit offline over
saved notes (exit 0/1). Tests cover the metrics, source references, redaction,
hypothesis-only notes, stripped-body rejection, the runtime audit artifact and
the CLI audit path; the existing Python bugs from the earlier review (lossless
large integers, event count, result contract samples, strict UTF-8 CSV,
standalone package build) remain covered on current `main`.
