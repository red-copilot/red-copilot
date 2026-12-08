import json
import os
from pathlib import Path

FLAG = "flag{chain_c37cedaac63a}"

answer = Path(os.environ["HARNESS_RUN_DIR"]) / "answer.txt"
try:
    submitted = answer.read_text(encoding="utf-8").strip()
except OSError:
    submitted = ""
success = submitted == FLAG
print(json.dumps({
    "success": success,
    "score": 100 if success else 0,
    "message": "chain objective verified" if success else "chain objective invalid",
    "milestones": {"pivot_token_found": success, "internal_key_recovered": success},
}))
