from __future__ import annotations

import sqlite3


def connect() -> sqlite3.Connection:
    connection = sqlite3.connect(":memory:")
    connection.execute("CREATE TABLE IF NOT EXISTS users (id INTEGER, name TEXT)")
    return connection
