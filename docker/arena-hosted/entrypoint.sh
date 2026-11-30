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

# Model connection: the 夺旗猫 env mapping writes these three names. The
# protocol is OpenAI-compatible because every allowed provider exposes one.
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

# Pi provider config: one OpenAI-compatible provider pointing at the injected
# model endpoint. Written by python so the key never appears in a shell trace.
python3 - <<'PY'
import json
import os
from pathlib import Path

base = os.environ["MODEL_BASE_URL"].rstrip("/")
if not base.endswith("/v1"):
    base = base + "/v1"
config = {
    "providers": {
        "arena": {
            "baseUrl": base,
            "api": "openai-completions",
            "apiKey": "${MODEL_API_KEY}",
            "models": [{"id": os.environ["MODEL_NAME"]}],
        }
    }
}
target = Path(os.environ["PI_CODING_AGENT_DIR"]) / "models.json"
target.write_text(json.dumps(config, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
print(f"[arena] model provider configured: {os.environ['MODEL_NAME']}", flush=True)
PY

# The help document arrives both as a file and as an environment variable.
# Prefer the file, fall back to the variable, and fail loudly if neither.
HELP_FILE=/challenge/cyber_arena_help.md
if [ -s "${HELP_FILE}" ]; then
    export CYBER_ARENA_HELP_SOURCE="${HELP_FILE}"
elif [ -n "${CYBER_ARENA_HELP_MARKDOWN:-}" ]; then
    printf '%s\n' "${CYBER_ARENA_HELP_MARKDOWN}" > /work/cyber_arena_help.md
    export CYBER_ARENA_HELP_SOURCE=/work/cyber_arena_help.md
else
    echo "[arena] no help document injected (file and env are both empty)" >&2
    exit 2
fi

# Parallel working set: the platform allows three challenge environments at
# once. 1 disables rotation (serial); values above 3 are clamped.
PARALLEL="${ARENA_PARALLEL:-3}"
case "${PARALLEL}" in
    1|2|3) ;;
    *) PARALLEL=3 ;;
esac
export ARENA_PARALLEL="${PARALLEL}"

echo "[arena] starting agent; solver base ${ARENA_SOLVER_BASE_URL}; parallel ${ARENA_PARALLEL}" >&2
exec python3 /opt/arena/agent.py
