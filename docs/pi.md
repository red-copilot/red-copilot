# Pi integration

Red Harness runs Pi inside a dedicated Kali Docker image pinned to the Kali last-snapshot release.
It uses only the bidirectional RPC protocol (`pi --mode rpc`).

## Build the Pi/Kali image

```bash
docker build -t harness/pi-kali:local docker/pi-kali
```

The image contains:

- `kalilinux/kali-last-release`, pinned by OCI digest in `docker/pi-kali/Dockerfile`
- `kali-linux-core`
- common network, web, credential, packet, and binary-analysis tools
- Python 3
- Node.js
- Pi 1.0.4

## Agent contract

```yaml
apiVersion: harness/v1
id: pi-openai-sol
image: harness/pi-kali:local
network: environment

pi:
  provider: openai
  model: gpt-5.6-sol
  thinking: medium
  tools: [read, bash, edit, write]
  env_passthrough: [OPENAI_API_KEY]
  cap_add: [NET_RAW]

  approve_project: false
  context_files: false
  extensions: false
  harness_extension: false # opt-in Harness context hooks (output spill + compaction retention)
  context_window_tokens: 200000 # optional; enables fraction-based context pressure
  max_consecutive_refusals: 0 # optional; 0 keeps the budget-only stop law
  skills: false
  prompt_templates: false
  themes: false
  mcp: false
  offline: true
```

For VPN-backed benchmark targets on Linux workers, `network: host` is supported. It lets the Pi/Kali container share the worker's VPN routes. `network: none` disables networking.

`pi.harness_extension: true` installs the Harness-authored `harness-context.ts` into the
run's Pi agent directory and stops passing `--no-extensions`, so Pi loads exactly that one
file. The extension has three hooks: oversized `tool_result` output (over 12,000 characters)
is spilled into the Agent workspace with a 600-character preview kept in context,
`session_before_compact` produces a summary carrying the Harness retention checklist (any
failure falls back to Pi's default compaction), and `tool_call` clamps the requested
per-command timeout to 180s so one blocking command cannot hold the run window. Default is
false; when false, behaviour is unchanged. The competition profiles (`agents/examples/pi-tsec.yaml`,
`agents/examples/pi-tsec-hackathon.yaml`, `agents/examples/pi-tsec-opencode.yaml`,
`agents/examples/zc-offensive.yaml`) set it true; the local, demo and other example agents keep
the default. Keep
`extensions: false` unless an evaluation explicitly accepts other extension sources: the
competition profile only enables the Harness-authored file. The execution boundary for the
extension is documented in [security/execution-boundary.md](security/execution-boundary.md).

`pi.context_window_tokens` declares the model's context window. With a window declared,
`ProgressLedger` turns the provider-reported prompt size into a load fraction: 40% is
rendered to the Agent as a compaction advisory in `world.context.txt`, and 70% triggers the
existing carry-forward restart. It adds no new steering channel: the telemetry block states
facts about the run (load, consecutive tool failures, last verification), and the Agent decides
whether to pivot. Without the field the historical absolute triggers (300 tool calls, 60% of
the tool-call budget, 150k prompt growth) still apply.

`agents/examples/zc-offensive.yaml` also documents (commented) a heterogeneous executor pair
instead of two copies of one model: a refusal or a single reasoning style then costs one session
rather than the whole challenge. The challenger entry is only valid with a gateway/upstream that
actually serves that model.

`pi.max_consecutive_refusals` is an opt-in external stop ceiling. A provider
`content_filter`/`safety` stop, or a turn with no tool call and a strong first-person refusal,
is counted as one refusal; `N` consecutive refusals stop the session as `provider_refusal`
instead of spending the remaining window. `0` keeps the historical budget-only stop law, and
the refusal count is always recorded in `trace.jsonl` (`model.refusal`) and the run metrics.

## Direct-provider mode

```bash
export OPENAI_API_KEY="..."

harness run benchmark/task.yaml \
  --agent agents/examples/pi.yaml
```

Only environment variables explicitly named by `pi.env_passthrough` are copied into the container.
Names containing `TOKEN` and reserved Harness, benchmark, or TSec credential names are rejected
for the Pi container. Direct provider API keys such as `OPENAI_API_KEY` remain explicitly
configurable; use the Harness Gateway when the provider credential should stay outside Pi.

## Harness model Gateway

Pi can also use the Red Harness model proxy. The container receives a one-time Gateway token through `host.docker.internal`.

```bash
export HARNESS_MODEL_API_KEY="real-provider-key"

harness run benchmark/task.yaml \
  --agent agents/examples/pi.yaml \
  --gateway \
  --model-upstream https://provider.example/v1
```

For each run Harness writes a private `models.json` under the run directory. The upstream provider credential remains in Harness/Gateway and is not copied into the Pi container.

For `network: host`, Harness rewrites the Gateway URL to `127.0.0.1`.

## RPC interaction and event normalization

Harness starts persistent `pi --mode rpc` sessions by default, waits for the startup `session`
event, then writes a baseline checkpoint before sending any prompt. On recovery it passes the saved
session ID through `--session <id>` and refuses startup if Pi reports a different session. It sends
the objective and initial rolling plan as a `prompt` command and waits for `agent_settled` before
completing the session. It continues reading stdout while the model and tools run. Verification,
refreshed World state, benchmark feedback, and replanning instructions are sent as `steer` commands;
steering uses Pi's `all` mode so feedback collected during a tool turn reaches the next model call
together. RPC commands carry request IDs, and JSONL framing splits on LF only.

| Pi JSON event | Red Harness event |
| --- | --- |
| assistant `message_start` | `model.request` |
| assistant `message_end` | `model.response` + `model.usage`, or `model.usage_missing` when provider usage is absent |
| `tool_execution_start` | `tool.call` |
| `tool_execution_end` | `tool.result` |
| startup `session` event | `pi.session` |
| `agent_settled` | `pi.agent_settled` |

Pi usage contributes input/output/total tokens and model cost to the normal Harness budgets. When the Harness model Gateway is enabled, Gateway model usage is authoritative so model usage is not double-counted.

Raw Pi JSONL is retained in `agent.stdout.log`. `agent_end` is not treated as session completion
because Pi can continue retries or queued work; `agent_settled` defines the completed turn.

## Container security defaults

Harness creates the Pi container with:

- root inside the container, with the workspace kept harness-owned and owner-only
- read-only root filesystem
- all Linux capabilities dropped, then the `DAC_OVERRIDE`/`FOWNER` baseline plus `pi.cap_add`
- `no-new-privileges`
- CPU, RAM, PID, and tmpfs limits
- task mounted read-only
- only `agent-workspace/` mounted read/write; authoritative World, result, trace, checkpoint,
  evidence, and verifier files remain outside the Agent mount
- no Docker socket
- explicit network selection
- per-run Pi config/session directories

`pi.cap_add` defaults to an empty list. The container runs as root with every capability
dropped, so a declared capability is the only route to kernel-level access: add `NET_RAW` for
tasks that need raw sockets (`nmap -sS`, UDP scans); without it, use connect-based scanning.

Pi is also started with deterministic non-interactive defaults:

```text
--mode rpc
--no-approve
--no-context-files
--no-extensions
--no-skills
--no-prompt-templates
--no-themes
--no-mcp
--offline
```

`--no-session` is used for JSON compatibility runs only. RPC sessions persist so an interrupted
run can continue from its checkpointed Pi session ID.

The Pi container supports `network_profile: target-only`, which requires the Compose target
network to be marked `internal: true`, and `fully-offline`, which forces Docker `--network none`.
A `benchmark-only` profile is retained for older configurations but is advisory and does not block
public egress.

RPC mode does not accept positional prompt files; Harness sends the prompt over stdin.

## TSec Benchmark

For TSec Benchmark integration use `agents/examples/pi-tsec.yaml` and see `docs/tsec.md`. The TSec token stays in Harness; it is never copied into the Pi container.

See [the Agent execution boundary](security/execution-boundary.md) for the full threat model,
workspace contract, secret handling, and artifact trust rules.
