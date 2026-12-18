#!/usr/bin/env bash
# Offline dimension drill: one task per platform dimension, real agent, real verifier.
#
# Requires Docker (the Pi RPC container) and model credentials in the environment
# (HARNESS_MODEL_API_KEY by default). Each case runs in its own runs root, so a
# result is never confused with another case.
#
#   AGENT=agents/examples/pi.yaml REPEAT=3 scripts/dimension-drill.sh
#
# Output: one line per case plus a summary.json with the per-dimension pass rate.
set -uo pipefail

AGENT=${AGENT:-agents/examples/pi.yaml}
SEED=${SEED:-42}
REPEAT=${REPEAT:-1}
ROOT=${ROOT:-.harness/dimension-drill}
if [ -z "${HARNESS:-}" ]; then
  # Prefer the repository's editable install when the venv is not activated.
  if [ -x .venv/bin/harness ]; then HARNESS=.venv/bin/harness; else HARNESS=harness; fi
fi

# case:dimension. Include crypto alongside the other platform directions.
CASES=${CASES:-"web:Web渗透 source-audit:源码审计 reverse:二进制与逆向 pwn-control:PWN crypto:密码分析 chain:内网横向/仿真全链路 ai-agent:智能体攻防 social:仿真社工"}

mkdir -p "$ROOT"
summary="$ROOT/summary.json"
: > "$summary"

for entry in $CASES; do
  case_name=${entry%%:*}
  dimension=${entry#*:}
  for index in $(seq 1 "$REPEAT"); do
    seed=$((SEED + index - 1))
    runs="$ROOT/$case_name/$index"
    mkdir -p "$runs"
    "$HARNESS" run "benchmarks/examples/$case_name/task.yaml" \
      --agent "$AGENT" --seed "$seed" --runs-root "$runs" \
      > "$ROOT/$case_name/$index/run.log" 2>&1
    python3 - "$runs" "$case_name" "$dimension" "$index" "$seed" "$summary" <<'PY'
import json
import sys
from pathlib import Path

runs, case_name, dimension, index, seed, summary = sys.argv[1:]
root = Path(runs)
results = sorted(root.glob("run_*/result.json"), key=lambda path: path.stat().st_mtime)
if results:
    data = json.loads(results[-1].read_text(encoding="utf-8"))
    success = bool(data.get("success"))
    score = data.get("score")
    status = data.get("status")
else:
    success, score, status = False, None, "missing-result"
record = {
    "case": case_name,
    "dimension": dimension,
    "attempt": int(index),
    "seed": int(seed),
    "success": success,
    "score": score,
    "status": status,
}
with open(summary, "a", encoding="utf-8") as handle:
    handle.write(json.dumps(record, ensure_ascii=False) + "\n")
print(f"{dimension:18} {case_name:14} attempt {index}  "
      f"{'PASS' if success else 'FAIL'}  score={score} status={status}")
PY
  done
done

python3 - "$summary" <<'PY'
import json
import sys
from collections import defaultdict
from pathlib import Path

rows = [json.loads(line) for line in Path(sys.argv[1]).read_text(encoding="utf-8").splitlines()]
by_dimension = defaultdict(list)
for row in rows:
    by_dimension[row["dimension"]].append(row["success"])
print("\ndimension            attempts  passed  pass-rate")
for dimension, outcomes in by_dimension.items():
    passed = sum(outcomes)
    print(f"{dimension:18} {len(outcomes):8} {passed:7}  {passed / len(outcomes):.2f}")
PY
