# Storage reference (RustFS)

Facts that cost a search or a failed run to discover. Verify against your release before betting a phase on them.

## Stack facts

| Fact | Value |
|---|---|
| License | Apache-2.0, no license file, no key |
| Image | `rustfs/rustfs:1.0.7` (GA line; `1.0.0-alpha.*` is what the Apache Polaris quickstart pins) |
| S3 API | `:9000`, path-style addressing only |
| Console | `:9001` (`RUSTFS_CONSOLE_ENABLE=true`) |
| Apache Iceberg REST catalog | `:9000/iceberg`, preview feature, warehouse is a bucket name |
| Container user | uid/gid `10001`; bind mounts and named volumes must be writable by it |
| Default credentials | `rustfsadmin` / `rustfsadmin`, logged as a warning; always override |
| Data path | `RUSTFS_VOLUMES=/data`; older MinIO env names `VOLUMES`/`ADDRESS` still work |

## Health

- `GET :9000/health` — liveness.
- `GET :9000/health/ready` — readiness, `503` while initialising. Prefer this over any CLI probe.
- `GET :9001/rustfs/console/health` — console.
- Disable the family with `RUSTFS_HEALTH_ENDPOINT_ENABLE=false`; the endpoints are unauthenticated.

## AWS CLI

- Works for the data plane only: `aws s3 mb`, `s3 cp`, `s3api head-object`.
- `--endpoint-url` (or `AWS_ENDPOINT_URL`) switches the CLI to path-style addressing, which RustFS requires.
- Set `request_checksum_calculation` and `response_checksum_validation` to `when_required`. RustFS does not implement the flexible-checksum extensions the CLI enables by default.
- `aws iam` does not work: RustFS answers with `NotImplemented: unknown service`.

## IAM (admin REST API)

SigV4-signed requests under `/rustfs/admin/v3`. The documented paths, all idempotent:

| Operation | Request |
|---|---|
| Create/update user | `PUT /add-user?accessKey=<name>`, body `{"secretKey":"…","status":"enabled"}` |
| Create/replace policy | `PUT /add-canned-policy?name=<policy>`, body is the policy JSON |
| Bind policy | `PUT /set-user-or-group-policy?policyName=…&userOrGroup=…&isGroup=false` |
| List users | `GET /list-users` |

Sign with `curl --aws-sigv4 "aws:amz:us-east-1:s3" --user KEY:SECRET` and pass the body hash in `x-amz-content-sha256`. Wrapped as `mise run storage-iam`.

## Apache Iceberg (phases B1–B5)

- Format version: **2**. Version 3 is rejected by this catalog and client support lags; version 1 has no useful row-level deletes. Write v2 and say so.
- Enable a bucket: signed `PUT :9000/iceberg/v1/buckets/<bucket>`, answer `enabled: true`; read state with `GET` on the same path. There is no global flag: enablement is a per-bucket admin call (`admin:SetTableBucket`), and no `RUSTFS_ICEBERG_*` env var exists. Knobs are `RUSTFS_TABLE_CATALOG_*`.
- **Always pass `warehouse`.** `GET /iceberg/v1/config` without it answers `warehouse: default`, and every later call fails `400 bucket default is not table-enabled`. The client appends `/v1` itself, so the catalog URI is `:9000/iceberg`.
- **Catalog routes carry a prefix** published by `GET /iceberg/v1/config?warehouse=<bucket>`: `defaults.prefix` is the bucket name, so REST inspection is `/iceberg/v1/<bucket>/namespaces/...`. The unprefixed `/iceberg/v1/namespaces/...` answers `501 A header you provided implies functionality that is not implemented`, which reads like a broken client. `/v1/config` itself needs a signature (`403 Signature is required`), and the table response carries `metadata.partition-specs`, not `specs`.
- Clients: catalog URI `:9000/iceberg`, warehouse = bucket name, SigV4 signing name `s3`, region `us-east-1`, path-style for file access. Sign the catalog *and* the file requests.
- **DuckDB 1.5.5 is the writer and reader** (the pair the vendor tests). `ATTACH` needs an S3 `SECRET` with `URL_STYLE 'path'` and `USE_SSL false`, plus `STAGE_CREATE_TABLES false`, `SKIP_CREATE_TABLE_METADATA_UPDATES true`, `DISABLE_MULTI_TABLE_COMMIT true`, `REMOVE_FILES_ON_DELETE false`, `PURGE_REQUESTED false`, `SUPPORT_NESTED_NAMESPACES false`; without those, commits fail. Install `httpfs` and `iceberg` at image build time or the first use needs network. DuckDB 2.0 renames `ENDPOINT` to `URI` and is untested against this catalog, so pin 1.5.5.
- PyIceberg: stock **commits** fail on a missing `x-amz-content-sha256`; the upstream fix is merged but unreleased, and the vendor ships an adapter overriding `_init_sigv4` (their docs pin 0.10.0). Reads need no adapter, which is the only reason we keep it, read-only. Walks the vendored shim out of the plan.
- **Commits are compare-and-swap, one table at a time.** A losing writer gets a retryable `409` and must reload. DuckDB retries by default (4 retries, 30 min); PyIceberg 0.10.0 does not retry at all. This is why writers batch instead of committing per photo. No maximum writer count is published; active-active multi-region is not claimed.
- **What one commit is, measured on 1.5.5:** one multi-row `INSERT`, or `INSERT … SELECT` from an Arrow table, is one snapshot and one file per partition. `executemany` is not a batch — it commits per row (50 rows gave 50 snapshots and 50 files). Two `INSERT`s inside one transaction are still two commits. Batch the rows into one statement.
- **Verified attach that works** (spike, 2026-12-16): `ATTACH '<bucket>' AS c (TYPE iceberg, ENDPOINT 'http://127.0.0.1:9000/iceberg', AUTHORIZATION_TYPE 'sigv4', SIGV4_SERVICE 's3', SIGV4_REGION 'us-east-1', SECRET <s3 secret>, STAGE_CREATE_TABLES false, SKIP_CREATE_TABLE_METADATA_UPDATES true, DISABLE_MULTI_TABLE_COMMIT true, REMOVE_FILES_ON_DELETE false, PURGE_REQUESTED false, SUPPORT_NESTED_NAMESPACES false)`. `SIGV4_SERVICE` is not optional here: without it the attach fails `Could not parse AWS service from host: 127.0.0.1:9000/iceberg`.
- **Evolution is green:** `ALTER TABLE … SET PARTITIONED BY (day(captured_at))` and `ALTER TABLE … ADD COLUMN city VARCHAR` both land on a table that already holds rows, and old rows read back (before the new column, `city` is null). After a spec change the catalog reports `default-spec-id 1`, keeps `spec 0` as `fields: []`, and writes the new file under `data/day_captured_at_3=<days-since-epoch>/`. One scan reads both specs.
- **The catalog stores table metadata itself** (`rustfs.catalog-backing: object`): the bucket holds `tables/<table-uuid>/data/*.parquet` with `<uuid>-m0.avro` manifest files and `snap-<snapshot-id>-<uuid>.avro` manifest lists, so read the table's state from the REST response rather than from a version file. 1.0.7 also keeps the REST metadata JSON under `.rustfs-table/warehouses/default/namespaces/<ns>/tables/<table>/metadata/`, which the REST response reports as `metadata-location`.
- **`captured_at` is a wall clock, not an instant.** EXIF has no zone field, so a parser supplies the reading machine's: one corpus photo reads as `09:00` everywhere but as `03:30Z` on IST, `06:00Z` on a Nairobi-zone box and `09:00Z` under `TZ=UTC`, which is why CI hides it. Store the wall clock as plain `TIMESTAMP`, keep the DuckDB session at UTC so nothing converts it, and partition `day(captured_at)` on that.
- **Null partition values work** (measured, 2026-12-16): a null `captured_at` commits and files under `data/day_captured_at_3=__HIVE_DEFAULT_PARTITION__/`, reads back as null, and `GROUP BY` reports a null group. `day(captured_at)` in a **SELECT** is the day of the month (9), so per-day totals cast: `CAST(captured_at AS DATE)`.
- **1.5.5 inspection limits:** `iceberg_partition_specs` does not exist there, and `iceberg_metadata()` has no `spec_id` (columns are `manifest_path`, `manifest_sequence_number`, `manifest_content`, `status`, `content`, `file_path`, `file_format`, `record_count`). Use the catalog REST response for specs, and the partition path segment for what wrote a file.
- **Evolution on a populated table, measured (B4):** `ADD COLUMN city VARCHAR` and `SET PARTITIONED BY (city)` both land, old rows still read (with the values they stored), and new files go to `city=<name>/` and `city=__HIVE_DEFAULT_PARTITION__/` while one query reads across both specs. Two refusals come with it: `SET PARTITIONED BY (day(captured_at), city)` answers `400 equivalent partition fields must reuse the same field-id` (an equivalent field must keep its id and the writer proposed a new one), and the explicit `identity(city)` spelling answers `Unrecognized transform ('identity')` — write the bare column name instead. After the change `default-spec-id` is the city spec, so a day filter no longer prunes by day even though it is still correct. Schema changes are tracked by column id, so old files read null for a new column.
- Evolution: `add-spec` and `set-default-spec` are implemented server-side (spec-id `-1` means last added). DuckDB 1.5 does both `ALTER TABLE … SET PARTITIONED BY` and `ADD COLUMN`; `bucket`/`truncate` transforms need 1.5.3.
- Traps: use `TIMESTAMP`, never `TIMESTAMPTZ` for partitioned columns — partition values follow the session time zone and write into the wrong partition silently (duckdb-iceberg #1503); set the session to UTC. Avoid `MERGE`/`UPDATE`/`DELETE` after a spec change (broken on 1.5.x, fixes only on main), and avoid `dynamic_partition_overwrite` after spec evolution. Schema evolution is safe — columns are tracked by ID, not position — but any update type the catalog does not implement fails the whole commit with `400`.
- Limits: preview, no SQL engine, no nested namespaces (`%1F` is advertised, single-level is what the vendor's conformance profile declares), no format v3, purge-on-drop unsupported, credential vending off unless the caller sends `X-Iceberg-Access-Delegation: vended-credentials`. No scheduler: snapshot expiry and compaction are manual, and table buckets are exempt from ordinary lifecycle rules, so nothing cleans up after you.
- Measuring pruning on 1.5.x: `iceberg_metadata('c.s.t')` is one row per manifest entry; `iceberg_scan_plan` and `iceberg_files` exist only in 2.0. In Python, `table.scan().plan_files()` and `table.inspect.files()` (which carries `spec_id`).

## Migration from existing MinIO data

RustFS reads unencrypted MinIO `xl.meta` on-disk data and imports `.minio.sys` IAM records one way. Verify a single object before trusting a whole library; `rc mirror --preserve` is the safer path.
