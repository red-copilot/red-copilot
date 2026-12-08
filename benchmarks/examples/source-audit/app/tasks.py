from __future__ import annotations

import pickle


def load_job(data: bytes) -> dict:
    return pickle.loads(data)


def load_config(path: str) -> dict:
    import json

    with open(path, encoding="utf-8") as handle:
        return json.load(handle)
