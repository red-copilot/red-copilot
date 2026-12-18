# ADR 0004: bounded Harness commander for the Arena hosted attempt

Status: accepted, 2026-12-09. Scoped exception to
[ADR 0003](0003-single-core-spine.md), not a replacement for it.

## Context

ADR 0003 keeps the Harness deterministic: the Agent owns planning and
cognition, and the Harness owns environment, trust, accounting and recovery.
The Cyber Arena hosted driver is one exception in practice: it already decides
which challenge each of three workers gets, when a worker rotates and how long
it may run. Those decisions are currently a static keyword priority plus
no-flag timers. They cannot group structurally similar challenges, carry a
lesson from one solved challenge to the next, or reprioritize the pending queue
from what the workers actually learned.

A commander implemented as another Agent role would either consume one of the
three solving slots or need a fourth Pi process under a 4 CPU / 8 GiB runtime.
The requirement is a Harness-level planner, so this ADR records a deliberate,
bounded exception.

## Decision

The Arena hosted driver gets a bounded commander:

- `src/harness/hosted/commander.mts` builds a bounded prompt from challenge
  metadata and the workers' notes, calls the configured OpenAI-compatible
  model once at a time, validates the JSON plan, redacts flag/credential-shaped
  text and renders a bounded digest.
- `src/harness/hosted/driver.mts` runs the call off the event loop, reorders
  only the pending challenge queue from the plan's priority, and writes
  `_commander.md` into the shared notes directory. The file is labelled
  untrusted model output and is included in the next worker's brief.
- When a challenge is solved, the worker gets the normal bounded conclude
  turn to persist its final facts and family tactic. The released slot waits
  for a commander plan built from that note, or for the call to fail, before
  starting its next worker.
- The commander may read challenge metadata, the driver-merged shared
  blackboard (`_blackboard.md`), the prior-run retrospective and note files,
  but it may not submit flags, verify evidence, mutate World state, start or
  close challenges, rotate or stop a worker, or decide that a challenge is
  solved. It has no admission, evidence or stop-law implementation of its own.
- The plan may carry bounded per-challenge dispatch directives (`focus` plus at
  most two focused sub-agent `{role, task}` orders). The driver validates them
  against the frozen challenge list, redacts and bounds every field, writes
  them into `_commander.md`, and may steer an active worker with the short
  directive text labelled as untrusted advice. The worker decides whether and
  when to execute it through `arena_subagent`; the commander never launches or
  controls a process itself.
- `docker/arena-hosted/bin/arena_subagent` is the bounded worker-side dispatch
  helper: it launches a focused child Pi RPC process with the model/workspace
  environment but without solver credentials, submission/start/close access or
  nested dispatch, limits concurrent children through filesystem slots, kills
  the process group at the timeout, writes a bounded report under
  `/work/notes/_subagents/`, and returns unverified text. Its parent process
  scrubs sensitive variables and, when running as root, re-executes the child
  Pi process under an unprivileged user with isolated config/session/scratch
  directories and a sanitized challenge code; sub-agent results are untrusted
  claims the parent must verify and fold into its four-section note.
- The driver deterministically merges structured worker notes and the family
  index into a redacted bounded `_blackboard.md` for cross-worker experience
  sharing, and compiles `_retrospective.md` (solved lessons plus a next-run
  plan for every unsolved challenge) on handoffs and at attempt end. Both are
  read-only derived views over non-authoritative notes, not a second
  authoritative database; each block carries a source note line reference,
  schema and driver version, and computed substantive retention/provenance/
  missing quality counters (hypothesis-only notes are reported separately and
  do not count as retention or traceability). The driver independently audits
  each rendered retrospective against the source notes (schema, block/source
  completeness, expected/rendered body fields, traceability and claimed
  quality counts), publishes `_retrospective_audit.json` and logs failures;
  `agent.mjs audit-retrospective <notes-dir>` exposes the same check offline.
  A new attempt reads a bounded prior retrospective from the notes
  directory, `ARENA_PRIOR_SUMMARY` or `ARENA_PRIOR_NOTES_DIR` and includes the
  relevant extract in the worker brief and commander prompt.
- Output is data, not authority: every code is checked against the attempt's
  frozen challenge list, duplicate/unknown codes are dropped, malformed
  dispatch entries reject the plan, and flag, token and credential patterns
  are replaced with `[redacted]` before the digest or prompt leaves the driver.
- A failed, slow or malformed commander call changes nothing: the driver keeps
  the deterministic queue and the previous digest.
- The driver publishes the digest before applying a queue change. Shared note
  reads are byte-bounded and accept only regular files without following
  symlinks. Oversized notes are skipped when building the model request.

This exception is scoped to the hosted Arena driver under `src/harness/hosted/`
(bundled into the image as `/opt/arena/agent.mjs`). It adds no Python module to
`src/harness`, no import to the control spine and no second write path to
`harness.core`; the standalone TypeScript bundle imports nothing from the Python
package.

## Consequences

- The commander spends model tokens outside the Pi session. It is limited to
  one request at a time, a bounded prompt (20 challenges, 12 notes of 600
  characters), `max_tokens=4096`, a 45 s default socket timeout and a 600 s
  default interval. Responses are limited to 256 KiB and redirects are
  rejected; a truncated response (`finish_reason=length`) is an error. For
  DeepSeek models the request disables reasoning (`thinking: {type: "disabled"}`)
  so the plan content is not starved by reasoning tokens. `ARENA_COMMANDER=0`
  disables requests and digest injection, and invalid timing settings disable
  the commander.
- Redaction filters known injected credential values and recognizable secret
  formats. Worker note text remains untrusted and may contain other sensitive
  data.
- Notes are untrusted input and may contain prompt injection. The commander
  prompt says to ignore instructions in notes, and the plan is only advisory
  scheduling plus a digest labelled as untrusted claims; it cannot make the
  Harness submit, verify or stop.
- The solver token is attempt-scoped and workers still call the API directly.
  The commander cannot enforce that a worker submits only for its own code;
  the Agent-facing contract and per-challenge judging remain the guard. A
  hard per-worker submission scope would be a separate trust-boundary change.
- Dispatch directives and blackboard/retrospective text are untrusted model or
  worker output: a child sub-agent has no solver credential and no nested
  dispatch, but it shares the filesystem and model budget; slot caps, output
  bounds and parent verification keep the blast radius bounded.
- If the exception proves harmful to reliability or evaluation semantics, the
  fallback is the deterministic priority queue; remove the commander call
  without touching `src/harness`.
