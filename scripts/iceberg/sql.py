#!/usr/bin/env python3
"""Run one read-only statement against the analyses table and print its rows as JSON.

The app compiles the statement from the semantic model; a model never writes one. This
script is the second line of defence anyway, because it is the piece that touches the
catalog: it accepts a single `SELECT`, and it attaches the catalog read-only around it.

Stdin:  {"sql": "SELECT ...", "limit": 200}
Stdout: {"columns": [...], "rows": [[...]], "truncated": false}
"""

from __future__ import annotations

import json
import re
import sys

from analyses import NAMESPACE, connect

BANNED = (
    "insert", "update", "delete", "merge", "drop", "create", "alter", "attach",
    "detach", "copy", "install", "load", "export", "import", "pragma", "call",
    "set ", "vacuum", "checkpoint", "truncate",
)


def refuse(message: str) -> None:
    print(message, file=sys.stderr)
    raise SystemExit(2)


def check(sql: str) -> str:
    lowered = sql.strip().lower()
    if ";" in lowered:
        refuse("refused: one statement at a time")
    if not lowered.startswith("select "):
        refuse("refused: only SELECT statements are allowed")
    # A regex, not a search for " limit ": a trailing newline is normal, and the statement
    # is compiled with its LIMIT last, so the end is the shape worth checking.
    if not re.search(r"limit \d+\s*$", lowered):
        refuse("refused: the statement must end with a LIMIT")
    for word in BANNED:
        padded = f" {lowered} "
        if f" {word} " in padded or f" {word}(" in padded:
            refuse(f"refused: {word.strip()} is not a read")
    return sql.strip()


def cell(value):
    """Dates and times go out as ISO text: the browser has no type for either."""
    if value is None:
        return None
    if hasattr(value, "isoformat"):
        return value.isoformat(sep=" ") if hasattr(value, "hour") else value.isoformat()
    if isinstance(value, (bytes, bytearray)):
        return value.decode("utf-8", "replace")
    if isinstance(value, (str, int, float, bool)):
        return value
    return str(value)


def main() -> int:
    payload = json.load(sys.stdin)
    sql = check(str(payload.get("sql") or ""))
    limit = int(payload.get("limit") or 200)
    con = connect()
    # The statement names `namespace.table`; `USE` puts the attached catalog in front of
    # it, because DuckDB resolves `crowd.analyses` against `memory` otherwise and fails
    # with a binder error that looks like a missing table.
    con.execute(f"USE c.{NAMESPACE}")
    cursor = con.execute(sql)
    columns = [description[0] for description in cursor.description or []]
    fetched = cursor.fetchmany(limit + 1)
    truncated = len(fetched) > limit
    rows = [[cell(value) for value in row] for row in fetched[:limit]]
    print(json.dumps({"columns": columns, "rows": rows, "truncated": truncated}))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
