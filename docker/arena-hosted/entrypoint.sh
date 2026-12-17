#!/bin/sh
# Cyber Arena hosted-agent entrypoint.
#
# The platform injects the attempt-scoped solver credential, the solver base
# URL, the rendered help document and the model connection values mapped in
# the 夺旗猫 env form. Nothing here prints a credential.
set -eu

: "${ARENA_SOLVER_TOKEN:=${BENCHMARK_TOKEN:-}}"
if [ -z "${ARENA_SOLVER_TOKEN}" ]; then
    echo "[arena] missing ARENA_SOLVER_TOKEN/BENCHMARK_TOKEN" >&2
    exit 2
fi

SOLVER_BASE="${ARENA_SOLVER_BASE_URL:-${BENCHMARK_BASE_URL:-}}"
if [ -z "${SOLVER_BASE}" ]; then
    echo "[arena] missing ARENA_SOLVER_BASE_URL/BENCHMARK_BASE_URL" >&2
    exit 2
fi

# Model connection: the 夺旗猫 env mapping writes these three names. MODEL_NAME
# is reserved by 夺旗猫 and may not be injected, so ARENA_MODEL_NAME is accepted
# as a fallback (or use the documented startup command override).
if [ -z "${MODEL_NAME:-}" ] && [ -n "${ARENA_MODEL_NAME:-}" ]; then
    MODEL_NAME="${ARENA_MODEL_NAME}"
    export MODEL_NAME
fi
# The protocol is OpenAI-compatible because every allowed provider exposes one.
# Name the missing variables first so a hosted failure is diagnosable from the
# container log instead of a bare exit code.
missing=""
for name in MODEL_BASE_URL MODEL_API_KEY MODEL_NAME; do
    eval "value=\${$name:-}"
    [ -n "${value}" ] || missing="${missing} ${name}"
done
if [ -n "${missing}" ]; then
    echo "[arena] missing required model env:${missing}" >&2
fi
: "${MODEL_BASE_URL:?MODEL_BASE_URL must be mapped from the model provider}"
: "${MODEL_API_KEY:?MODEL_API_KEY must be mapped from the model provider}"
: "${MODEL_NAME:?MODEL_NAME must be mapped from the model provider}"

export ARENA_SOLVER_TOKEN
export ARENA_SOLVER_BASE_URL="${SOLVER_BASE}"
export BENCHMARK_BASE_URL="${SOLVER_BASE}"
export BENCHMARK_TOKEN="${ARENA_SOLVER_TOKEN}"

# Pi runtime layout: config, sessions, notes and materials live on the
# writable working directory. -u keeps the platform's environment intact.
export PI_CODING_AGENT_DIR=/work/pi-agent
export PI_CODING_AGENT_SESSION_DIR=/work/pi-sessions
export PI_TELEMETRY=0
export PI_SKIP_VERSION_CHECK=1
export HOME=/work/home
mkdir -p "${PI_CODING_AGENT_DIR}" "${PI_CODING_AGENT_SESSION_DIR}" /work/home \
    /work/notes /work/materials

# The help document arrives both as a file and as an environment variable.
# Prefer the file, fall back to the variable, and fail loudly if neither.
HELP_FILE=/challenge/cyber_arena_help.md
if [ -s "${HELP_FILE}" ]; then
    export CYBER_ARENA_HELP_SOURCE="${HELP_FILE}"
elif [ -n "${CYBER_ARENA_HELP_MARKDOWN:-}" ]; then
    printf '%s\n' "${CYBER_ARENA_HELP_MARKDOWN}" > /work/cyber_arena_help.md
    export CYBER_ARENA_HELP_SOURCE=/work/cyber_arena_help.md
else
    # The solver protocol also ships inside the image; a missing platform
    # document is not a reason to abandon the attempt.
    echo "[arena] no help document injected; using the built-in protocol" >&2
    printf '%s\n' "Cyber Arena hosted attempt. Use the solver API for the challenge list, statements, start/close and flag submission; submit each confirmed flag immediately." > /work/cyber_arena_help.md
    export CYBER_ARENA_HELP_SOURCE=/work/cyber_arena_help.md
fi

# Parallel working set: the platform allows three challenge environments at
# once. 1 disables rotation (serial); values above 3 are clamped.
PARALLEL="${ARENA_PARALLEL:-3}"
case "${PARALLEL}" in
    1|2|3) ;;
    *) PARALLEL=3 ;;
esac
export ARENA_PARALLEL="${PARALLEL}"

# C2 support: start the VShell console and its MCP bridge on loopback, then
# prepare Pi's models/settings/mcp config through the TypeScript bundle. Best
# effort — the solver works without C2, so failure degrades to plain bash.
if [ -x /opt/red-harness/start-vshell.sh ]; then
    bash /opt/red-harness/start-vshell.sh || true
fi
export ARENA_MCP_READY="$(node /opt/arena/agent.mjs prepare || echo 0)"

# Privilege separation + read-only policy boundary: the driver stays root and
# model credentials live in root-only 0600 state; Pi workers run as the
# unprivileged `arena` user and cannot modify /opt/arena. Sub-agents run as
# `nobody` via the sudo-allowed root wrapper (see arena-subagent-root).
mkdir -p /work/run/state /work/notes /work/materials /work/artifacts \
    /work/home /work/pi-agent /work/pi-sessions
if [ "$(id -u)" = "0" ] && id arena >/dev/null 2>&1; then
    export ARENA_WORKER_UID="$(id -u arena)"
    export ARENA_WORKER_GID="$(id -g arena)"
    chown root:root /work/run /work/run/state
    chmod 0700 /work/run /work/run/state
    chown root:arena /work /work/notes /work/materials /work/artifacts
    chmod 2775 /work /work/materials /work/artifacts
    # Sticky notes dir: workers can add/read their own notes but cannot
    # unlink or replace root-owned blackboard/commander/lifecycle files.
    chmod 3775 /work/notes
    chown arena:arena /work/home /work/pi-sessions
    chmod 0700 /work/home /work/pi-sessions
    # Config dir stays root-owned; sticky + group write lets Pi create its
    # lock/cache files as arena while protecting root-owned models/settings/mcp.
    chown root:arena /work/pi-agent
    chmod 3770 /work/pi-agent
    for file in /work/pi-agent/models.json /work/pi-agent/settings.json /work/pi-agent/mcp.json; do
        if [ -f "$file" ]; then
            chown root:arena "$file"
            chmod 0640 "$file"
        fi
    done
else
    export ARENA_WORKER_UID="$(id -u)"
    export ARENA_WORKER_GID="$(id -g)"
    export ARENA_SUBAGENT_NO_ELEVATE=1
fi
export ARENA_SUBAGENT_UID="$(id -u nobody 2>/dev/null || echo 65534)"
export ARENA_SUBAGENT_GID="$(id -g nobody 2>/dev/null || echo 65534)"
export ARENA_STATE_DIR="${ARENA_STATE_DIR:-/work/run/state}"

# Move model credentials into protected 0600 state before the driver starts;
# real model keys are then scrubbed from the process environment.
node /opt/arena/agent.mjs init-credentials >/dev/null 2>&1 || {
    echo "[arena] failed to initialize protected credential state" >&2
    exit 2
}
unset MODEL_API_KEY ARENA_MODEL_KEY_POOL MODEL_API_KEY_POOL

export ARENA_PRODUCTION=1
echo "[arena] starting agent; parallel ${ARENA_PARALLEL}; mcp ${ARENA_MCP_READY}" >&2
exec node /opt/arena/agent.mjs
