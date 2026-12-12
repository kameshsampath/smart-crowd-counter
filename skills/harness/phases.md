# Phases

Entry and exit criteria per phase. Order is mandatory: a phase starts only after the previous one is committed with green sensors.

| # | Phase | Entry | Exit |
|---|---|---|---|
| 0 | Harness | repo at `main` | `mise run verify` exists; guard runs; the local ledger exists |
| A | RustFS replaces MinIO | Phase 0 committed | no MinIO AIStor/CLI/license references; container upload verified by a human |
| B1 | Data at scale | user approves the frozen plan | `manifest.json` ground truth; `--count` corpus into a gitignored dir; edge cases present |
| B2 | Iceberg substrate | B1 committed; **spike green** | DuckDB appends batched rows, reads them back, rows survive a server restart; JSON cache untouched |
| B3 | Evolution | B2 committed | one partition-spec and one schema change; rows written before each change still readable; `mise run iceberg-demo` prints files planned before and after |
| B4 | Talk to data | B3 committed | semantic model in an Ossie-shaped YAML; chat resolves a question to a structured query, then SQL; SQL shown; read-only and row-limited |
| C | SDK swap to the AWS SDKs | user decides (done before B) | `minio` SDK packages gone from npm, PyPI and both lockfiles; guard renamed `check-s3-only` and extended to the bare word |

## Phase 0 — Harness

Adds `mise.toml`, the sensors, this skill and the local ledger (`.harness/`, gitignored). No behaviour change to the running stack. the S3-only guard is red by design; it turns green in Phase A.

## Phase A — RustFS replaces MinIO

Five commits, in this order:

1. `build(storage)` — compose: `rustfs` service (image pinned, persistent volume, `/health` and `/health/ready` probes), delete `docker/` and `mc.Dockerfile`.
2. `build(dev)` — launcher scripts: no license gate, RustFS binary download, readiness polling, awscli bucket creation.
3. `chore(config)` — `.env.example`, `.gitignore`, `.dockerignore`. The guard goes green here.
4. `refactor(app)` — UI copy, agent docstring and credential fallback, test fixtures.
5. `docs` — README sections, `AGENTS.md` storage conventions, and one paragraph on why the SDK keeps the vendor name.

Human-only verification for Phase A: `docker compose up`, an upload whose GPS metadata survives the round trip, and the scoped user authenticating.

## Phase B — Iceberg as the scaling substrate

Frozen with the user on 2026-12-12, replacing a single phase that had read "Iceberg tables, retire the JSON cache". That version was written at Phase 0 as a storage-vendor feature, and the migration to RustFS removed its driver: at eight rows a table buys nothing the JSON cache does not already do, while putting a preview catalog in the dashboard's path. The goal now splits cleanly — Iceberg is the substrate that answers *scale* (query pruning, schema evolution, partition evolution), and the semantic model is the surface that lets a user *talk to the data*.

Recorded decisions, so a later reader does not mistake them for drift:

- **The JSON cache stays.** B2 appends history alongside it. The cache is a plain S3 GET and keeps working when the catalog is disabled, restarting or broken. This is a deliberate deviation from the old exit criteria.
- **One engine.** DuckDB 1.5.5 writes, reads and does the DDL. PyIceberg is read-only interop only, so the vendored `_init_sigv4` adapter is out of scope; see [storage-reference.md](storage-reference.md).
- **Batched writes.** The catalog commits with compare-and-swap on one table, so one commit per photo loses under load. Ingest queues, a writer commits batches.
- **Synthetic rows say so,** in the docs and in the table.
- **pgvector is out.** It answers no question the semantic model cannot, and it reinstates the Postgres dependency v2 removed. It stays a documented fork idea, not a phase.

### B1 — Data at scale

`scripts/generate-sample-photos.mjs` gains `--count` and emits `manifest.json` with machine-readable ground truth: file, figures, hands, city, `captured_at`, session. Deterministic per `--seed`. The eight committed samples stay as they are; larger corpora are generated into a gitignored directory, since 56 KB a photo makes 300 photos 17 MB of git. Edge cases join the corpus because the current set is all happy path: an empty room, a heavily occluded frame, a low-light blur, a photo with no GPS, one with no EXIF datetime.

The row scale comes from rows, not photographs: a generator for a large synthetic analyses corpus needs no images at all. Worth doing even if B2 never lands, because the eval leaderboard reads the manifest.

### B2 — Iceberg substrate

Entry gate is the spike, roughly an hour, before any design:

1. Signed `PUT /iceberg/v1/buckets/<bucket>` answers `enabled: true`.
2. DuckDB 1.5.5 creates a namespace and table, appends a row.
3. A second connection reads the row back.
4. Restart RustFS; the row is still there.
5. `ALTER TABLE … SET PARTITIONED BY (day(captured_at))`, append, read across both specs.
6. Add a column, read rows written before it.

Checks 5 and 6 are the risky pair: the vendor implements `add-spec` and `set-default-spec` but neither of its client smoke scripts exercises a spec change. If 5 fails, stop and report rather than working around it; the fallback is rows in Parquet, with the catalog role handed to Nessie, Gravitino or Polaris, all three of which run as one container.

Then: `analyses` table with `photo_path`, `captured_at` (`TIMESTAMP`, UTC), `analyzed_at`, `provider`, `model`, `max_dimension`, `prompt_version`, `attendees`, `hands`, `percentage`, `caption`, `latency_ms`. The writer sits behind one module with `ICEBERG_ENABLED=false` by default, so a clone with no table bucket behaves exactly as today.

### B3 — Evolution

One partition-spec change and one schema change, both on a table that already holds rows, both proven by reading the old rows afterwards. `mise run iceberg-demo` prints files and manifests planned before and after, which is the honest metric; wall-clock claims at this size are not measurable and are not made. Also `docs/why-iceberg.md`, problem by problem, with the cases where Iceberg is the wrong tool.

### B4 — Talk to data

Semantic model as a committed YAML shaped to Apache Ossie 0.1.1 — datasets, dimensions, metrics with a DuckDB-dialect expression — with no dependency on Ossie tooling while 0.2.0 is in development. The chat resolves a question against that closed set into a structured query, validates every field, compiles SQL deterministically and runs it read-only. The model does not write SQL: filling six metrics and four dimensions is a task a local 7B model can do most of the time, free-form SQL is not.

## Phase C — SDK swap

Done, at the user's request and out of order: Phase B has not started and the user
postponed it. The web app moved to `@aws-sdk/client-s3` and the agent to `boto3`, and
`check-no-minio` became `check-s3-only`, which bans the bare vendor word outside
`skills/` and `scripts/harness/`. Two behaviours to keep: path-style addressing and
`when_required` checksums, both of which the local server needs.
