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
- **hosted_agent** (not implemented): the platform starts the harness inside
  its own runtime. The official Real World CTF competition admits only this
  mode, so a local harness cannot score there; use the practice competition
  to validate the link instead.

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

`HARNESS_FLAG=<flag>` remains a compatibility fallback; the adapter binds it to
the current challenge.

## Trust and credentials

- The PAT stays in the Harness process and is never written to run artifacts
  or the Agent container.
- The attempt token is attempt-scoped and is delivered to the Agent inside the
  objective, matching the hosted runtime's `ARENA_SOLVER_TOKEN`; the objective
  instructs the Agent never to print or log it.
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
