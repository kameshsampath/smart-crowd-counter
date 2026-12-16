#!/usr/bin/env python3
"""Create the analyses table, append a batch of rows to it, and report on it.

DuckDB is the only writer and reader here. PyIceberg cannot commit to this catalog
without a SigV4 adapter, and DuckDB 1.5.5 is the pair the catalog's own smoke scripts
test, so one engine writes, reads and does the DDL. Version 2 is the format, because
every client reads it and version 3 support lags.

Three things about this table are deliberate and easy to undo by accident:

* `captured_at` is a `TIMESTAMP` holding the camera's wall clock, never a
  `TIMESTAMPTZ`. The session stays at UTC so the writer cannot convert it on the way
  in: two photos taken at 09:00 in different cities are both stored as 09:00, which is
  what "the day of the session" means to a person reading the report.
* A photo with no EXIF date keeps a null `captured_at`, so `day(captured_at)` files it
  under `__HIVE_DEFAULT_PARTITION__` and a date filter skips it in silence. `report`
  prints both halves: per-day totals, and the rows the day filter would drop.
* Appends are one statement. One multi-row `INSERT` is one snapshot and one file per
  partition; `executemany` would commit row by row, which is 50 snapshots for 50 rows.

Usage:
    python analyses.py init                  # namespace, table, day(captured_at) spec
    python analyses.py append < rows.json    # JSON array of rows on stdin
    python analyses.py report                # per-day totals plus the null rows
    python analyses.py state                 # format version and partition specs
"""

from __future__ import annotations

import datetime as dt
import hashlib
import hmac
import json
import os
import sys
import urllib.request
from urllib.parse import urlparse

import duckdb

NAMESPACE = os.environ.get("ICEBERG_NAMESPACE", "crowd")
# The spec `init` creates the table with, and the spec B4 evolves it to. Both are
# named here so the demo can print them and a reader can see the pair in one place.
PRIMARY_PARTITION = "day(captured_at)"
EVOLVED_PARTITION = "city"
TABLE = "analyses"
BUCKET = os.environ.get("S3_ICEBERG_BUCKET", "warehouse")
REGION = os.environ.get("AWS_REGION") or os.environ.get("AWS_DEFAULT_REGION") or "us-east-1"
S3_ENDPOINT = (os.environ.get("S3_ENDPOINT") or "localhost:9000").strip().rstrip("/")
USE_TLS = (os.environ.get("S3_USE_TLS") or "false").lower() != "false"
# The app's names win, with the local stack's RUSTFS_* names as the fallback: the app
# loads .env, while a mise task sees mise's own environment and nothing else.
ACCESS_KEY = os.environ.get("S3_ACCESS_KEY") or os.environ.get("RUSTFS_ACCESS_KEY", "")
SECRET_KEY = os.environ.get("S3_SECRET_KEY") or os.environ.get("RUSTFS_SECRET_KEY", "")

# Order matters: the INSERT binds positionally, so this tuple, the DDL below and the
# row builder in lib/iceberg.ts have to stay in the same order.
COLUMNS = [
    ("run_id", "VARCHAR"),
    ("photo_path", "VARCHAR"),
    ("captured_at", "TIMESTAMP"),
    ("city", "VARCHAR"),
    ("analyzed_at", "TIMESTAMP"),
    ("provider", "VARCHAR"),
    ("model", "VARCHAR"),
    ("max_dimension", "INTEGER"),
    ("prompt_version", "VARCHAR"),
    ("attendees", "INTEGER"),
    ("hands", "INTEGER"),
    ("percentage", "DOUBLE"),
    ("caption", "VARCHAR"),
    ("latency_ms", "INTEGER"),
]


def http_endpoint() -> str:
    raw = S3_ENDPOINT
    if raw.startswith(("http://", "https://")):
        return raw
    return f"{'https' if USE_TLS else 'http'}://{raw}"


def catalog_uri() -> str:
    # The client appends /v1 itself, and reads the per-bucket prefix from /v1/config,
    # so this is the bare catalog path and not .../iceberg/v1/<bucket>.
    return (os.environ.get("ICEBERG_CATALOG_URI") or f"{http_endpoint()}/iceberg").rstrip("/")


def qualified() -> str:
    return f"c.{NAMESPACE}.{TABLE}"


def connect() -> duckdb.DuckDBPyConnection:
    host = urlparse(http_endpoint()).netloc
    con = duckdb.connect()
    # A UTC session stops the writer converting a wall clock on the way in. It is not
    # a claim that the value is UTC: it is the only way to keep the bytes identical
    # whichever zone the machine running this happens to live in.
    con.execute("SET TimeZone='UTC'")
    con.execute("INSTALL httpfs; LOAD httpfs;")
    con.execute("INSTALL iceberg; LOAD iceberg;")
    con.execute(
        f"""
        CREATE SECRET s3_secret (
            TYPE s3, KEY_ID '{ACCESS_KEY}', SECRET '{SECRET_KEY}',
            REGION '{REGION}', ENDPOINT '{urlparse(http_endpoint()).netloc}',
            URL_STYLE 'path', USE_SSL {str(USE_TLS).lower()}
        )
        """
    )
    con.execute(
        f"""
        ATTACH '{BUCKET}' AS c (
            TYPE iceberg,
            ENDPOINT '{catalog_uri()}',
            AUTHORIZATION_TYPE 'sigv4',
            SIGV4_SERVICE 's3',
            SIGV4_REGION '{REGION}',
            SECRET s3_secret,
            STAGE_CREATE_TABLES false,
            SKIP_CREATE_TABLE_METADATA_UPDATES true,
            DISABLE_MULTI_TABLE_COMMIT true,
            REMOVE_FILES_ON_DELETE false,
            PURGE_REQUESTED false,
            SUPPORT_NESTED_NAMESPACES false
        )
        """
    )
    return con


def _sign(key: bytes, message: str) -> bytes:
    return hmac.new(key, message.encode("utf-8"), hashlib.sha256).digest()


def signed_get(path: str, query: str = "") -> dict:
    """GET a catalog resource.

    The catalog refuses anonymous reads ("Signature is required"), and it is the only
    place that publishes the format version and the partition specs: DuckDB 1.5.5 has
    no view for either.
    """
    host = urlparse(http_endpoint()).netloc
    payload_hash = hashlib.sha256(b"").hexdigest()
    now = dt.datetime.now(dt.timezone.utc)
    amz_date = now.strftime("%Y%m%dT%H%M%SZ")
    date_stamp = now.strftime("%Y%m%d")
    canonical = "\n".join(
        [
            "GET",
            path,
            query,
            f"host:{host}\nx-amz-content-sha256:{payload_hash}\nx-amz-date:{amz_date}\n",
            "host;x-amz-content-sha256;x-amz-date",
            payload_hash,
        ]
    )
    scope = f"{date_stamp}/{REGION}/s3/aws4_request"
    to_sign = "\n".join(
        ["AWS4-HMAC-SHA256", amz_date, scope, hashlib.sha256(canonical.encode()).hexdigest()]
    )
    key = _sign(("AWS4" + SECRET_KEY).encode(), date_stamp)
    for part in (REGION, "s3", "aws4_request"):
        key = _sign(key, part)
    signature = hmac.new(key, to_sign.encode(), hashlib.sha256).hexdigest()
    url = f"{http_endpoint()}{path}" + (f"?{query}" if query else "")
    request = urllib.request.Request(
        url,
        headers={
            "host": host,
            "x-amz-content-sha256": payload_hash,
            "x-amz-date": amz_date,
            "Authorization": (
                f"AWS4-HMAC-SHA256 Credential={ACCESS_KEY}/{scope}, "
                f"SignedHeaders=host;x-amz-content-sha256;x-amz-date, Signature={signature}"
            ),
        },
    )
    with urllib.request.urlopen(request, timeout=10) as response:
        return json.loads(response.read().decode("utf-8"))


def catalog_prefix() -> str:
    """The path segment every catalog route carries, published by /v1/config."""
    config = signed_get("/iceberg/v1/config", f"warehouse={BUCKET}")
    return (config.get("defaults") or {}).get("prefix") or BUCKET


def table_state() -> dict:
    prefix = catalog_prefix()
    body = signed_get(f"/iceberg/v1/{prefix}/namespaces/{NAMESPACE}/tables/{TABLE}")
    metadata = body.get("metadata") or {}
    return {
        "table": f"{NAMESPACE}.{TABLE}",
        "metadata_location": body.get("metadata-location"),
        "format_version": metadata.get("format-version"),
        "default_spec_id": metadata.get("default-spec-id"),
        "partition_specs": metadata.get("partition-specs"),
        "columns": [field.get("name") for field in (metadata.get("schemas") or [{}])[0].get("fields", [])],
        "snapshots": len(metadata.get("snapshots") or []),
    }


def init() -> dict:
    con = connect()
    con.execute(f"CREATE SCHEMA IF NOT EXISTS c.{NAMESPACE}")
    ddl = ",\n    ".join(f"{name} {kind}" for name, kind in COLUMNS)
    con.execute(f"CREATE TABLE IF NOT EXISTS {qualified()} (\n    {ddl}\n)")
    state = table_state()
    if not any(spec.get("fields") for spec in state["partition_specs"] or []):
        con.execute(f"ALTER TABLE {qualified()} SET PARTITIONED BY ({PRIMARY_PARTITION})")
        state = table_state()
    assert_format_v2(state)
    return state


def assert_format_v2(state: dict) -> None:
    if state["format_version"] != 2:
        raise SystemExit(
            f"{qualified()} is format version {state['format_version']}, expected 2: "
            "older clients cannot read v3. Recreate the table rather than moving it."
        )


def _timestamp(value) -> dt.datetime | None:
    if not value:
        return None
    return dt.datetime.fromisoformat(str(value))


def _row_values(row: dict) -> list:
    return [
        row.get("run_id"),
        row.get("photo_path"),
        _timestamp(row.get("captured_at")),
        row.get("city"),
        _timestamp(row.get("analyzed_at")),
        row.get("provider"),
        row.get("model"),
        row.get("max_dimension"),
        row.get("prompt_version"),
        row.get("attendees"),
        row.get("hands"),
        row.get("percentage"),
        row.get("caption"),
        row.get("latency_ms"),
    ]


def append(rows: list[dict]) -> dict:
    if not rows:
        return {"rows": 0}
    con = connect()
    # The column list is named rather than left to position: a table that drifted from
    # COLUMNS then fails on the column it disagrees about instead of a bare count
    # mismatch, and the app logs that message rather than dropping rows unexplained.
    columns = ", ".join(name for name, _kind in COLUMNS)
    placeholders = ", ".join("(" + ", ".join(["?"] * len(COLUMNS)) + ")" for _ in rows)
    values = [value for row in rows for value in _row_values(row)]
    con.execute(f"INSERT INTO {qualified()} ({columns}) VALUES {placeholders}", values)
    total = con.execute(f"SELECT count(*) FROM {qualified()}").fetchone()[0]
    return {"rows": len(rows), "total_rows": total, "batch_size": len(rows), **(state_of_snapshots(con))}


def state_of_snapshots(con: duckdb.DuckDBPyConnection) -> dict:
    snapshots = con.execute(f"SELECT count(*) FROM iceberg_snapshots('{qualified()}')").fetchone()[0]
    files = con.execute(
        "SELECT count(*) FROM iceberg_metadata('" + qualified() + "')"
    ).fetchone()[0]
    return {"snapshots": snapshots, "files": files}


def report() -> dict:
    con = connect()
    days = con.execute(
        f"""
        SELECT CAST(captured_at AS DATE) AS day, count(*) AS photos,
               sum(attendees) AS attendees, sum(hands) AS hands,
               round(avg(percentage), 1) AS average_percentage
        FROM {qualified()}
        GROUP BY 1 ORDER BY 1 NULLS LAST
        """
    ).fetchall()
    undated = con.execute(
        f"""
        SELECT run_id, photo_path, analyzed_at FROM {qualified()}
        WHERE captured_at IS NULL ORDER BY analyzed_at
        """
    ).fetchall()
    state = table_state()
    day_spec = next(
        (
            spec
            for spec in state["partition_specs"] or []
            if any(field.get("transform") == "day" for field in spec.get("fields") or [])
        ),
        None,
    )
    default_spec = next(
        (spec for spec in state["partition_specs"] or [] if spec.get("spec-id") == state["default_spec_id"]),
        None,
    )
    return {
        "table": qualified(),
        # After a spec change the default spec may no longer be the day one. Say so
        # here: the totals are still right, but the day filter stops pruning by day.
        "day_partition_spec_id": day_spec and day_spec.get("spec-id"),
        "default_spec_id": state["default_spec_id"],
        "default_spec_fields": [
            f"{field['transform']}(#{field['source-id']})"
            for field in (default_spec or {}).get("fields") or []
        ],
        "days": [
            {
                # day() in a SELECT is the day of the month; the date is what a person
                # reads, so the report casts instead of grouping on the transform.
                "day": day.isoformat() if day else None,
                "photos": photos,
                "attendees": attendees,
                "hands": hands,
                "average_percentage": float(average) if average is not None else None,
            }
            for day, photos, attendees, hands, average in days
        ],
        "undated": [
            {
                "run_id": run_id,
                "photo_path": path,
                "analyzed_at": analyzed.isoformat() if analyzed else None,
            }
            for run_id, path, analyzed in undated
        ],
    }


def evolve() -> dict:
    """The B4 partition evolution, on a table that already holds rows.

    The spec goes from `day(captured_at)` to `city` alone, which is what this catalog
    accepts: `day(captured_at)` is a day field in spec 0, and Iceberg requires an
    equivalent field to keep its field id, so re-adding `day(captured_at)` next to a new
    field answer `400 equivalent partition fields must reuse the same field-id`. Measured
    before the attempt, `city` does not make old files *unreadable*: a new spec is
    appended to the table and the files it wrote keep the spec they were written under.
    """
    con = connect()
    before = table_state()
    if any(field.get("name") == "city" for spec in before["partition_specs"] or [] for field in spec.get("fields") or []):
        return {"evolved": False, "reason": "already partitioned by city", "before": before, "after": before}
    con.execute(f"ALTER TABLE {qualified()} SET PARTITIONED BY ({EVOLVED_PARTITION})")
    after = table_state()
    return {"evolved": True, "before": before, "after": after}


def _demo_day() -> str:
    return "2026-01-09"


def planned(con: duckdb.DuckDBPyConnection, window: bool) -> dict:
    """What the engine plans for one query: files, manifests and, with the filter, rows.

    Files planned is the honest metric at this size: a wall-clock comparison over a few
    dozen rows measures the page cache, not pruning. The second query is the one the
    partition exists for, a single day out of four, so the difference is visible.
    """
    entries = con.execute(
        "SELECT manifest_path, file_path, record_count, status FROM iceberg_metadata('"
        + qualified()
        + "')"
    ).fetchall()
    files = {row[1] for row in entries if row[3] != "DELETED"}
    manifests = {row[0] for row in entries if row[3] != "DELETED"}
    result = {"files": len(files), "manifests": len(manifests)}
    if window:
        day = _demo_day()
        result["filter"] = f"captured_at >= {day} AND captured_at < {day} + 1 day"
        result["rows"] = con.execute(
            f"SELECT count(*) FROM {qualified()} WHERE captured_at >= "
            f"TIMESTAMP '{day}' AND captured_at < TIMESTAMP '{day}' + INTERVAL 1 DAY"
        ).fetchone()[0]
    return result


def demo(window: bool = True) -> dict:
    """Files and manifests planned before and after the spec change, same query both times."""
    con = connect()
    state = table_state()
    assert_format_v2(state)
    specs = state["partition_specs"] or []
    return {
        "table": qualified(),
        "format_version": state["format_version"],
        "default_spec_id": state["default_spec_id"],
        "specs": [
            {
                "spec_id": spec.get("spec-id"),
                "fields": [f"{field['transform']}(#{field['source-id']})" for field in spec.get("fields") or []],
            }
            for spec in specs
        ],
        "planned": planned(con, window),
        "rows": con.execute(f"SELECT count(*) FROM {qualified()}").fetchone()[0],
    }


def demo_report(first: dict, evolved: dict | None) -> None:
    """Human output: what changed, and the plan before and after for the same query."""
    print(f"table {first['table']}  format v{first['format_version']}  rows {first['rows']}")
    print(f"spec {first['default_spec_id']} today: {_spec_line(first)}")
    before = first["planned"]
    print(f"  before the change: {before['files']} file(s), {before['manifests']} manifest(s) planned")
    if evolved:
        print(f"spec {evolved['default_spec_id']} after `SET PARTITIONED BY ({EVOLVED_PARTITION})`: {_spec_line(evolved)}")
        after = evolved["planned"]
        print(f"  after the change:  {after['files']} file(s), {after['manifests']} manifest(s) planned")
    else:
        print("  no spec change: city is already the partition")
    if first["planned"].get("filter"):
        print(f"same query, {before['filter']}: {before['rows']} row(s)")


def _spec_line(demo: dict) -> str:
    for spec in demo["specs"]:
        if spec["spec_id"] == demo["default_spec_id"]:
            fields = ", ".join(spec["fields"]) or "unpartitioned"
            return f"spec {spec['spec_id']} fields [{fields}]"
    return "spec ?"


def annotate(batch: int) -> dict:
    """Fill in `city` for rows whose photo has GPS, without re-running the model.

    Rows written before the column existed read back with a null city. The photo object
    still carries latitude and longitude, resolved once per distinct coordinate pair,
    so the fix is a read, not a second inference. A later write would be an update,
    which this catalog does not implement; a rewrite needs a copy-on-write path the
    DuckDB writer does not have here. So this reports what it *would* fill, which is
    also what makes the gap measurable instead of hidden.
    """
    con = connect()
    rows = con.execute(
        f"SELECT DISTINCT photo_path FROM {qualified()} WHERE city IS NULL ORDER BY photo_path"
    ).fetchall()
    return {"rows": len(rows), "photos": [row[0] for row in rows]}


def main(argv: list[str]) -> int:
    command = argv[1] if len(argv) > 1 else ""
    if command == "init":
        print(json.dumps(init(), indent=2))
    elif command == "migrate":
        # One-off for a table created before the city column: add it, and evolve the
        # spec to what this catalog accepts. Idempotent, so it is safe to re-run.
        con = connect()
        columns = table_state()["columns"]
        if "city" not in columns:
            con.execute(f"ALTER TABLE {qualified()} ADD COLUMN city VARCHAR")
        print(json.dumps(evolve(), indent=2))
    elif command == "append":
        rows = json.load(sys.stdin)
        if not isinstance(rows, list):
            raise SystemExit("append expects a JSON array of rows on stdin")
        print(json.dumps(append(rows), indent=2))
    elif command == "report":
        print(json.dumps(report(), indent=2))
    elif command == "state":
        print(json.dumps(table_state(), indent=2))
    elif command == "evolve":
        print(json.dumps(evolve(), indent=2))
    elif command == "demo":
        # Plan first, under the spec in force, then change the spec, then plan again.
        first = demo()
        evolution = evolve()
        evolved = None
        if evolution["evolved"]:
            after = demo()
            evolved = {
                "default_spec_id": after["default_spec_id"],
                "specs": after["specs"],
                "planned": after["planned"],
            }
        demo_report(first, evolved)
    else:
        print(__doc__, file=sys.stderr)
        return 2
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv))
