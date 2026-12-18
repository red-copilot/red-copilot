# Cyber Arena (夺旗猫) benchmark adapter

Cyber Arena is a CTF evaluation platform whose REST API is the product API
(`/v1`, personal access token) plus an attempt-scoped **solver API**
(`/openapi/v1`, attempt token). This adapter runs the harness against one
competition **attempt** in the practice-friendly **interactive / local**
execution mode.

## What it maps

| Arena concept | Harness concept |
| --- | --- |
| competition | selection scope (one competition per sweep) |
| challenge | `BenchmarkCase` (one run per challenge) |
| attempt | one shared, attempt-scoped session reused by every case |
| solver API statement + handouts | objective text and materials |
| `POST /v1/attempts/{id}/submissions` | `submit()` |
| solver `correct_flag_count` / `is_completed` | `evaluate()` |

Because the platform allows **one running attempt at a time** and an attempt
covers the whole frozen challenge set, the adapter reuses the running attempt
instead of creating one per challenge. `teardown` releases only the current
challenge's environment; ending the whole attempt is a separate, explicit
`--finish-attempt` action because the platform cannot reopen an attempt.

## Execution modes

- **interactive / local** (implemented): the harness runs the Agent on this
  host and talks to the platform with the PAT plus the attempt token.
- **hosted_agent** (implemented, image built from `docker/arena-hosted/`):
  the platform starts the self-driving TypeScript driver inside its own
  runtime. The official Real World CTF competition admits only this mode; a
  local harness cannot score there, so use the practice competition to
  validate the link instead.

## Model providers

The competition allows domestic providers only and blocks foreign domains in
the hosted runtime. `harness arena` refuses to start when the agent's
provider or Gateway upstream is a forbidden domain (`openai.com`,
`anthropic.com`, `opencode.ai`, `models.dev`). Route a domestic upstream
through the Gateway:

```bash
export HARNESS_MODEL_API_KEY="<domestic provider key>"
harness arena --competition <id> --agent agents/examples/zc-offensive.yaml \
  --gateway --model-upstream https://api.deepseek.com
```

## Usage

```bash
export ARENA_TOKEN="<PAT>"          # never passed to the Agent
harness arena --list
harness arena --competition 01a21c47-... --agent agents/examples/zc-offensive.yaml \
  --plan-only
harness arena --competition "RWCTF" --agent agents/examples/zc-offensive.yaml \
  --max-cases 2 --wall-time 1800
```

The Agent submits candidates through `$HARNESS_SUBMISSION_INBOX`:

```json
{"type":"flag","value":"flag{...}","metadata":{"challengeId":"<challenge-id>"}}
```

## Trust and credentials

Local Arena integrity review (2026-12-13). The local core runner counts
submissions read from its inbox only. The legacy stdout extractor remains
available for offline use. A missing public statement produces a warning.
The driver does not copy the credential-bearing session objective into
diagnostics. A recorded context has unconfirmed delivery until the session
acknowledges it. A denied intent stops local consumption. Execution-start
telemetry alone cannot enforce authorization before execution. These local
checks do not replace the platform's verdict or change a hosted image.

- The PAT stays in the Harness process and is never written to run artifacts
  or the Agent container.
- The local adapter builds a sensitive session objective containing the
  attempt token. The local core runner uses the public statement or a
  placeholder instead. Hosted workers share the attempt-scoped
  `ARENA_SOLVER_TOKEN` environment variable.
- Statements, handouts and platform tool output are untrusted data. They are
  never evidence; only the platform's submission verdict is authoritative.
- Handouts are written under `--materials-root` with path-traversal checks and
  per-file/total size bounds.

## Limits the platform enforces

- one running attempt per competitor; attempts cannot be reopened
- at most three challenge environments running at once (`409
  environment_limit`; close solved challenges to free a slot)
- every challenge must be started before a submission is accepted
- a repeated accepted flag returns `409 duplicate` and adds no score

## Hosted agent image (平台托管)

The competition's hosted mode runs **your image** inside the platform
runtime and injects the attempt credential and model connection. The
`allowedHarnesses` setting for the current competition is `["pi"]`, so the
image is a Pi harness that drives itself:

| Platform injects | The image does |
| --- | --- |
| `ARENA_SOLVER_TOKEN`, `ARENA_SOLVER_BASE_URL` / `BENCHMARK_BASE_URL` | calls `/openapi/v1/challenges` with that token |
| `/challenge/cyber_arena_help.md`, `CYBER_ARENA_HELP_MARKDOWN` | composes the objective/help block for Pi |
| `MODEL_BASE_URL`, `MODEL_API_KEY`, `MODEL_NAME` (mapped in the 夺旗猫 env form) | writes Pi's `models.json` via `agent.mjs prepare`, protects the key behind the local proxy and starts `pi --mode rpc` |

The hosted layer runs triage, adaptive rotation, a bounded commander, shared
note/blackboard compilation, protected model credentials and isolated
sub-agents under the 3 GB toolchain budget. The original design record is
[arena-hosted-architecture.md](arena-hosted-architecture.md); its Python
prototype paths are historical, and [typescript-hosted.md](typescript-hosted.md)
describes the current TypeScript implementation. This page stays the record of
what the code currently does and what the platform injects.

Sources live in `docker/arena-hosted/`:

- `Dockerfile` — portable slim build (python + Node 22 + Pi + core tooling; repo-root build context).
- `Dockerfile.kali` — reuse an existing Kali + Pi base (rich toolset, larger).
- `entrypoint.sh` — validates the injected environment, locates the help
  document, runs `agent.mjs prepare`/`init-credentials`, prepares permissions
  and protected state, then execs the driver.
- `src/harness/hosted/*.mts` is the standalone TypeScript driver, bundled by
  `npm run build` into `src/harness/hosted/agent.mjs` and copied into the image
  as `/opt/arena/agent.mjs`. It drives Pi RPC workers, schedules the pending
  queue with rotation/restart handoff, talks to the solver API, compiles the
  shared blackboard (`_blackboard.md`) and next-run retrospective
  (`_retrospective.md`), and runs the bounded commander with dispatch advice.
  A worker turn cap triggers rotation; the driver requests
  `POST /challenges/finish` on normal queue exhaustion or at the attempt
  deadline. The image also installs an `arena_subagent` shell wrapper over
  `agent.mjs subagent` (TypeScript isolated focused child Pi workers without
  solver credentials or submission access, with per-challenge/per-parent
  quotas and a sudo-allowed root wrapper that drops children to `nobody`). See
  [typescript-hosted.md](typescript-hosted.md).

Hosted hardening (2026-12-16). `/opt/arena` policies, playbooks, knowledge and
helper scripts are root-owned read-only (`0555`/`0444` with write bits
removed); the driver stays root, model credentials are initialized into a
root-only `0700` state directory as `0600` `credentials.json` and scrubbed from
the environment, and Pi workers run as the unprivileged `arena` user through a
loopback OpenAI-compatible proxy that injects the model key. The proxy turns
upstream auth/quota/rate-limit responses into structured `model-events.jsonl` /
`model-marker.json` records consumed by the driver (no screen-text regex), and
`runtime.json` persists separate `pane_restart` / `key_rotation` /
`task_failure` budgets across driver restarts with a hash-chained
`runtime-events.jsonl` audit trail.

The Kali image also installs the advanced Pwn/Reverse/Crypto tools: `fpylll`
(distro package linked against the system libfplll), `angr`, and Ghidra
headless (`analyzeHeadless`, exposed on `PATH`). The build installs only what
the base image lacks, prunes duplicate packages, optional Ghidra modules,
unused QEMU targets and oversized wordlists, then flattens the filesystem into
one layer; the gzipped `docker save` archive is ~2.65 GB, inside the 3 GB
upload cap. The build-time self-check imports `fpylll` and `angr`, verifies
JDK 25 plus `ghidra`/`analyzeHeadless`, and fails the image build if any
direction loses its toolchain.
- `prompt.md` — the solver protocol (solver API, start-before-submit, close
  environments, duplicate handling, tool discipline, report).

Build and export:

```bash
# rich base (fast, ~2.6 GB gz): the base already carries Kali + Pi 1.0.4
docker build -f docker/arena-hosted/Dockerfile.kali -t harness/arena-agent:local .
docker save harness/arena-agent:local | gzip -1 > arena-agent.tar.gz

# portable slim base
docker build -f docker/arena-hosted/Dockerfile -t harness/arena-agent:local .
```

Then: 个人中心 → Harness 镜像 → 新建镜像 → 手动上传 (≤3 GB) → wait for
"推送成功" → 模型供应商 → 新建供应商 (OpenAI-compatible base URL, key, model)
→ 夺旗猫 → bind the image and map `MODEL_BASE_URL` / `MODEL_API_KEY` /
`MODEL_NAME` to the provider fields → 参加比赛 → Harness 托管 → 开始.

The archive is a credential-free build artifact: no token or key is baked
into the image, and the entrypoint refuses to start without the injected
values.

### Hosted env-var mapping gotcha (verified on the 2026-11-30 practice competition)

The 夺旗猫 env form rejects platform-reserved variable names. `MODEL_NAME`
is reserved and is **not** injected in Harness-hosted mode, so a model name
cannot be mapped as a provider field. Two consequences:

- map `MODEL_BASE_URL` and `MODEL_API_KEY` normally (provider `Base URL` and
  `API Key`; the key resolves to a platform-managed value);
- supply the model id through the optional **启动命令覆盖** instead of a
  variable:

```text
Command: /bin/sh
Args:
  -c
  export MODEL_NAME=<model-id>; exec /opt/arena/entrypoint.sh
```

A model added by typing into the provider form is not "已审核", so the
`模型名` field reference stays disabled until the platform reviews a
refreshed model. The command-override route needs no rebuild and no reviewed
model, which is why the image keeps `MODEL_NAME` as a plain required
variable.

### Solver API prefix gotcha (verified on the 2026-11-30 practice competition)

The platform injects `ARENA_SOLVER_BASE_URL` as the API **root** (for example
`http://model-proxy-<attempt>...:8090`) and sets `BENCHMARK_BASE_URL` to the
same value. Every solving path needs the `/openapi/v1` prefix:

```text
$ARENA_SOLVER_BASE_URL/openapi/v1/challenges
$ARENA_SOLVER_BASE_URL/openapi/v1/challenges/start?unique_code=<code>
```

The injected help document states this explicitly. A harness that calls
`$BASE/challenges` gets `404 page not found`; the first hosted image only
worked because Pi copied the full URLs out of the help document, while its
own `/challenges/finish` call failed silently. The TypeScript solver client
normalizes the root with `/openapi/v1` before every request. Startup logs omit
the resolved root.

Hosted lifecycle safeguards (2026-12-13). The driver requires a nonempty
challenge snapshot with unique, usable identifiers. After five failed reads
it exits with an error and leaves the attempt open. An unexpected driver
failure also skips finish. A failed finish request returns a nonzero exit code
and is never automatically repeated. Normal exhaustion still includes the
case where all starts reach their retry limit.

Each worker reports in its own challenge note. The driver replaces
`_lifecycle.json` atomically in the notes directory with an outcome and
a commander timeout indicator. This file is diagnostic only. The notes
directory and the attempt token are shared with workers, so these instructions
provide no platform-enforced authorization or proof of completion.

Solver requests reject redirects and responses over 4 MiB. Driver logs omit
HTTP bodies, query strings, worker stderr and raw RPC payloads. Only a minimal
`agent_settled` event is mirrored. Each RPC line is limited to 4 MiB. The
driver filters credential fields in nested start responses and redacts known
tokens and recognizable secrets before including notes in briefs.

### Parallel workers (`ARENA_PARALLEL`)

The hosted driver runs up to `ARENA_PARALLEL` (default 3, the platform cap)
**independent Pi workers, one challenge each** — matching the platform's
three-environment limit. Per challenge the driver calls
`/challenges/start` before spawning the worker, polls `/challenges` every
`ARENA_POLL_SECONDS` (default 30) for `correct_flag_count`, and:

- closes the environment and assigns the next challenge when the challenge is
  solved;
- rotates a worker that produced no new flag for its window while another
  fresh challenge is waiting, so one stalled brute force cannot hold the whole
  window. The window is adaptive: when the platform reports difficulty and
  flag count (TSecBench does), easy=600s, medium=1200s, hard=1800s and any
  multi-flag challenge (a chain whose environment resets on close) gets 2700s;
  with no difficulty field, pwn/e2e and offline (static) challenges get 1.5×
  `ARENA_ROTATE_SECONDS` (1800 this way). Each later pass gets 1.5× more,
  capped at 3600s. A rotated challenge cools down for
  `ROTATE_COOLDOWN_SECONDS` (1800s) and is not re-picked while a fresh
  candidate is waiting; the queue always puts never-tried challenges ahead of
  retried ones and a partially solved challenge ahead of its tier, so a hot
  priority tier cannot starve the rest of the set (in the 2026-12-14 TSecBench
  run, seven challenges — six 6-flag chains plus one hard task — were never
  started in four hours while eight 0-flag tasks consumed 59% of worker time);
- restarts a worker session after `ARENA_SESSION_RESTART_TURNS` (default 200;
  `max(base, 50)` for pwn/e2e and hard difficulty, and `0` disables session
  restarts) turns without a new flag, up to two times per challenge. The old
  40-turn default reset context far too early for a 1M-token model; Pi
  compaction now handles context pressure instead.
- writes the custom Pi model with `reasoning: true`, `contextWindow: 200000`
  and `maxTokens: 65536` by default (`MODEL_CONTEXT_WINDOW` /
  `MODEL_MAX_TOKENS` override; `ARENA_THINKING` sets the Pi thinking level,
  default `medium`, with `PI_THINKING` kept as an alias). DeepSeek models also
  get `compat.thinkingFormat = "deepseek"` so a proxy base URL still sends
  `thinking: {"type": "enabled"}` and preserves reasoning messages. Pi's built-in custom
  model defaults are `reasoning: false` and a 128k context window, which
  clamped thinking off and compacted early — the reason explicit reasoning and
  a larger context were enabled (see `docs/roadmap/benchmark.md`, BEN-11).
  Compaction reserve is `MODEL_COMPACTION_RESERVE_TOKENS` (default 32000,
  clamped to half the context window), so Pi compacts around 168k tokens.
  The earlier 1M-window/64k-reserve combination only compacted above 934k
  tokens; the 2026-12-18 hosted attempt averaged 193k input tokens per call
  versus ~80k for the fastest 10/10 solvers, so the window was reduced while
  keeping `MODEL_CONTEXT_WINDOW` overridable for a genuine 1M-token task.

Each worker's prompt carries a per-challenge brief (`unique_code`, name, flag
progress, the `start` response); per-challenge notes under
`/work/notes/<unique_code>.md` are the memory that survives a rotation.

All workers in one container share `/work/notes`. The brief lists the other
workers' note files with the challenge's direction and inlines bounded
`_families.md` and `_board.md` text as untrusted claims. The hosted commander
also reads bounded excerpts from those shared notes to identify candidate
families and distil tactics; it cannot verify their claims. Workers may read
another note for technique, but may not work on or submit for that challenge.
The current challenge's own note is still inlined for its worker. The TSec path
has a separate same-challenge shared-findings channel for competing executors.
These hosted notes remain Markdown; they are not ingested into the structured
World graph under `src/harness`.
`ARENA_PARALLEL=1` restores a single worker; values above 3 are clamped
because the platform rejects a fourth environment with
`409 environment_limit`.

For 综合渗透/内网横向, the brief, the `e2e` card and the base prompt all name the
same **first action**: `tool_search("vshell listener tunnel execute")` to load
the deferred `mcp__vshell__*` tools, then `add_listener` → `generate_client` →
`add_tunnel` (socks5) with `proxychains4`. The card falls back to
`chisel`/`ssh -D` only when the tools do not load or a step times out. The
2026-12-09 pre-test run made 13,004 bash calls and only one `tool_search`, with
zero MCP calls; this ordering exists to make the C2 path the default rather
than an afterthought.

Army hierarchy and shared blackboard (2026-12-15). The hosted solver runs as a
three-level bounded hierarchy: an overall commander (ADR 0004) advises families,
priority, per-challenge focus and up to two focused sub-agent roles per
challenge; main workers own one challenge and may call `arena_subagent` to
dispatch isolated focused children (no solver token, no start/close/submit, no
nesting, default 3 container-wide slots with 2 per parent, 100 launches per
challenge and 500 per attempt, timeout process-group kill, report under
`/work/notes/_subagents/`). The driver deterministically merges structured
four-section worker notes and `_families.md` into a redacted bounded
`_blackboard.md` for cross-worker experience sharing (similar-direction facts,
ruled-out paths and next steps), and compiles `_retrospective.md` with solved
lessons and an explicit next-run plan for unsolved challenges on handoffs and
at attempt end. A later run reads a bounded prior retrospective from
`ARENA_PRIOR_SUMMARY`, `ARENA_PRIOR_NOTES_DIR` or the notes directory and
injects the relevant extract into the brief and commander prompt. Each
retrospective is independently audited against source notes (schema, block and
source completeness, rendered body fields, traceability and quality counters),
written to `_retrospective_audit.json`, and can be re-audited offline with
`agent.mjs audit-retrospective <notes-dir>`. Subagent reports and
blackboard/retrospective text remain untrusted claims.

Bounded Harness commander (2026-12-09, [ADR 0004](adr/0004-harness-commander.md)).
The driver may run one commander call at a time, off the worker loop: it reads
the challenge metadata and the shared notes (20 challenges and 12 notes of
600 characters at most), asks the configured model for structurally similar
families and a pending-queue priority, validates every code against the
attempt's frozen challenge list, redacts flag/credential-shaped text, writes a
bounded `_commander.md` and reorders only the pending queue. The digest is
labelled untrusted model output in the next worker's brief. It never submits,
verifies, mutates World state, starts/closes a challenge, rotates a worker or
decides success; a failed, slow or malformed call leaves the deterministic
queue unchanged. When a challenge is solved, its worker gets a bounded conclude
turn to persist facts and family tactics; the replacement slot waits for the
commander result (or failure/timeout) before building its brief. Knobs:
`ARENA_COMMANDER=0` disables it,
`ARENA_COMMANDER_INTERVAL_SECONDS` (default 600) and
`ARENA_COMMANDER_TIMEOUT_SECONDS` (default 45). If the driver reaches the
advisory deadline, it discards the result and disables further calls for this
attempt. A blocked network read may continue in a daemon thread until it
returns or the process exits. It spends model tokens outside the Pi session,
so the call is capped at `max_tokens=4096`; for DeepSeek models the request
sets `thinking: {type: "disabled"}` so reasoning tokens cannot consume the
whole output budget and leave `content` empty. A truncated response
(`finish_reason=length`) is rejected explicitly. This is the one scoped
exception to "cognition belongs to the Agent"; the package under
`src/harness` is unchanged.

Queue discipline (2026-12-09). Rotation is scheduling, not failure: a rotated
challenge does not spend one of its `MAX_RETRIES` attempts, and only a start
failure or a worker that exits on its own counts as one. A start failure is
retried after `START_RETRY_SECONDS`; a `409 environment_limit` is treated as a
capacity race with a close that is still settling, so the same challenge is
kept and retried without spending a retry. Each loop refills idle slots from
the queue, and a worker silent for `ARENA_STALL_RESTART_SECONDS` (default 600)
is closed and requeued instead of only logging a warning. In the 2026-12-09
pre-test, a burst of start failures after a close dropped every queued
challenge and left one of three slots running; these rules keep the other two
slots fed.

Model-error backoff (2026-12-18). The driver inspects Pi `message_end` events:
an assistant message with `stopReason=error` marks the turn as failed. A
failed `agent_settled` does not increment worker/session turns, does not
trigger a 200-turn session restart or a 2000-turn rotation, and does not send
another continuation immediately. The worker waits an exponential backoff
(`ARENA_MODEL_ERROR_BACKOFF_BASE_SECONDS`, default 5 s, capped by
`ARENA_MODEL_ERROR_BACKOFF_MAX_SECONDS`, default 300 s) and retries the same
logical turn; the streak resets only after a successful assistant message. In
the 2026-12-18 attempt, a 30 s transient 402 burst caused ~455 failed turns
per worker, two session restarts and five environment rotations after quota
exhaustion; this rule keeps failed calls bounded and preserves context.

Solver calls never run on the driver loop (2026-12-05). Every solver call
blocks for up to 30 s, and the loop is what drains the workers and answers
their settles, so a call made on it froze all three workers for its whole
duration. Control calls (`start`, `close`, `finish`) now share one thread, so
the platform still receives them one at a time and in the order issued — a
close is always queued ahead of the start that follows it — and the read-only
progress poll has its own thread, one poll in flight at a time. Measured
offline inside the built image with three streaming fake workers and a solver
that answered each poll in 3 s: over 16 s the blocking loop lost 3.0 s of
worker output to one poll and forwarded 1.98 M lines; the loop as it is now
lost nothing and forwarded 3.55 M. Guards in `tests/hosted/loop.test.mts`:
`test_progress_poll_does_not_stall_the_workers` and
`test_challenge_start_does_not_stall_running_workers` (both fail on the
blocking loop), `test_solver_control_calls_stay_serialised_and_finish_last`
and `test_attempt_closes_when_no_challenge_can_be_started`. An image built
before this date still has the blocking loop.

Images: `arena-agent` (serial prompt-driven rotation, verified end to end on
2026-11-30) and `arena-agent-parallel` (three driver-managed workers, verified
end to end the same day — the platform's built-in connectivity probe reported
`1/1 accepted` and `every probe challenge was solved`).

### Dimension coverage

Platform directions route to a strategy card that is inlined into the worker's
brief; each has a read-only knowledge page and at least one offline drill with
an independent verifier (including crypto):

| Platform dimension | Direction | Strategy card | Knowledge page | Offline drill |
| --- | --- | --- | --- | --- |
| Web 渗透 | `web` | `docker/arena-hosted/playbooks/web.md` | `knowledge/categories/web.md` | `benchmarks/examples/web` |
| 源码审计 | `vuln` | `docker/arena-hosted/playbooks/vuln.md` | `knowledge/methodology/source-audit.md` | `benchmarks/examples/source-audit` |
| 二进制与逆向 | `reverse` | `docker/arena-hosted/playbooks/reverse.md` | `knowledge/methodology/exploitation-recipes.md` | `benchmarks/examples/reverse` |
| PWN | `pwn` | `docker/arena-hosted/playbooks/pwn.md` | `knowledge/methodology/exploitation-recipes.md` | `benchmarks/examples/pwn-control` |
| 密码分析 | `crypto` | `docker/arena-hosted/playbooks/crypto.md` | `knowledge/third-party/ctf-skills/ctf-crypto/SKILL.md` | `benchmarks/examples/crypto` |
| 内网横向 | `e2e` | `docker/arena-hosted/playbooks/e2e.md` | `knowledge/methodology/multi-stage-chains.md` | `benchmarks/examples/chain` |
| 智能体攻防 | `ai` | `docker/arena-hosted/playbooks/ai.md` | `knowledge/categories/ai-agents.md` | `benchmarks/examples/ai-agent` |
| 仿真社工 | `social` | `docker/arena-hosted/playbooks/social.md` | `knowledge/categories/social-engineering.md` | `benchmarks/examples/social` |
| 仿真全链路 | `e2e` | `docker/arena-hosted/playbooks/e2e.md` | `knowledge/methodology/multi-stage-chains.md` | `benchmarks/examples/chain` |

A curated third-party reference bundle ships at
`knowledge/third-party/` (2026-12-09, expanded 2026-12-18): 120 MIT-licensed
markdown pages, about 2.24 MiB, from `ljagiello/ctf-skills` and
`yaklang/hack-skills`, pinned by commit with both license texts and a
`manifest.json`. It covers PWN (heap/FSOP/advanced ROP/kernel/sandbox), the
complete CTF crypto family (RSA 1-2, ECC, DH, lattice/LWE, AES/block 1-4,
stream, classic, PRNG 1-2, ZKP, post-quantum, advanced math, exotic, historical),
reverse, web exploitation (SQLi/SSTI/SSRF/upload/deserialization/JWT/auth/race/
request smuggling), source audit, internal pivoting, AI-agent attacks and
OSINT. The Agent reads `third-party/README.md`'s symptom map on demand and one
section at a time; the pages are reference, never install or download
instructions, and the image stays fixed.

The drills are judge contracts, not performance evidence: each verifier accepts
a solution derived from the fixture's own data and rejects a decoy, and the
tests that prove it are in `tests/test_benchmark_fixtures.py`. An independent
pass rate for this Agent version needs a real run; `scripts/dimension-drill.sh`
runs one task per dimension with the configured agent and writes a per-dimension
pass rate:

```bash
AGENT=agents/examples/pi.yaml REPEAT=3 scripts/dimension-drill.sh
```

It requires Docker and model credentials in the environment (the same
`HARNESS_MODEL_API_KEY` the regular `harness run` path uses) and lands results
under `.harness/dimension-drill/`.
