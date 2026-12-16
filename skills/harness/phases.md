# Phases

Entry and exit criteria per phase. Order is mandatory: a phase starts only after the previous one is committed with green sensors.

| # | Phase | Entry | Exit |
|---|---|---|---|
| 0 | Harness | repo at `main` | `mise run verify` exists; guard runs; the local ledger exists |
| A | RustFS replaces MinIO | Phase 0 committed | no MinIO AIStor/CLI/license references; container upload verified by a human |
| B1 | Data at scale | user approves the frozen plan | `manifest.json` ground truth; `--count` corpus into a gitignored dir; edge cases present |
| B2 | Prompt as an artifact | B1 committed | prompt in `agent/prompts/` with a content-hash version; cache key and stamp carry it; a prompt edit re-analyses on demand; a sensor fails when a required key is missing from the prompt |
| B3 | Apache Iceberg substrate | B2 committed; **spike green** | DuckDB appends batched rows, reads them back, rows survive a server restart; the JSON cache stays the fast path with a versioned key |
| B4 | Evolution | B3 committed | one partition-spec and one schema change; rows written before each change still readable; `mise run iceberg-demo` prints files planned before and after |
| B5 | Talk to data | B4 committed | semantic model in an Ossie-shaped YAML; chat resolves a question to a structured query, then SQL; SQL shown; read-only and row-limited |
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

## Phase B — prompt, scale, evolution, talk to data

Frozen with the user on 2026-12-12, replacing a single phase that had read "Iceberg tables, retire the JSON cache". That version was written at Phase 0 as a storage-vendor feature, and the migration to RustFS removed its driver: at eight rows a table buys nothing the JSON cache does not already do, while putting a preview catalog in the dashboard's path. The goal now splits cleanly — Apache Iceberg is the substrate that answers *scale* (query pruning, schema evolution, partition evolution), and the semantic model is the surface that lets a user *talk to the data*. The prompt joins them, because a result is not reproducible until the instructions that produced it have a version.

Recorded decisions, so a later reader does not mistake them for drift:

- **The JSON cache stays.** B3 appends history alongside it. The cache is a plain S3 GET and keeps working when the catalog is disabled, restarting or broken. This is a deliberate deviation from the old exit criteria.
- **One engine.** DuckDB 1.5.5 writes, reads and does the DDL. PyIceberg is read-only interop only, so the vendored `_init_sigv4` adapter is out of scope; see [storage-reference.md](storage-reference.md).
- **Batched writes.** The catalog commits with compare-and-swap on one table, so one commit per photo loses under load. Ingest queues, a writer commits batches.
- **The prompt lives in the repo, not in a bucket.** Reviewable in a diff, testable in CI, present when no bucket is reachable. An S3 override is optional and comes later; making the bucket the source of truth would let a change ship that the response parser cannot survive.
- **Synthetic rows say so,** in the docs and in the table.
- **pgvector is out.** It answers no question the semantic model cannot, and it reinstates the Postgres dependency v2 removed. It stays a documented fork idea, not a phase.

### B1 — Data at scale

`scripts/generate-sample-photos.mjs` gains `--count` and emits `manifest.json` with machine-readable ground truth: file, figures, hands, city, `captured_at`, session. Deterministic per `--seed`. The eight committed samples stay as they are; larger corpora are generated into a gitignored directory, since 56 KB a photo makes 300 photos 17 MB of git. Edge cases join the corpus because the current set is all happy path: an empty room, a heavily occluded frame, a low-light blur, a photo with no GPS, one with no EXIF datetime.

The row scale comes from rows, not photographs: a generator for a large synthetic analyses corpus needs no images at all. Worth doing even if the table work never lands, because the eval leaderboard reads the manifest.

### B2 — Prompt as an artifact

The instruction today is a module constant in `agent/src/smart_crowd_counter/main.py`, bound into `LlmAgent` at import, while results are cached by photo path and stamped `analyzed=true` permanently. A prompt edit therefore applies to nothing that already exists, and no answer records which prompt produced it.

- The text moves to `agent/prompts/crowd-v1.md`. The version is the short sha256 of its contents, so an edit changes the version without anyone remembering to bump it.
- The cache key carries it — `analysis/<prompt_version>/<photo>.json` — and the metadata stamp records it, so a stale stamp is detectable instead of permanent. Changing the prompt then re-analyses on demand, which is also the precondition for the eval leaderboard meaning anything.
- New sensor: the prompt names every key the parser requires (`total_attendees`, `raised_hands`, `percentage_with_hands_up`, `caption`), so an edit that breaks parsing fails `mise run verify` instead of at runtime. A second check sends one sample photo through the agent and asserts the four keys parse; that one needs the model, so it is reported as not run, like every inference claim here.
- The agent builds one `LlmAgent` at import with a fixed instruction, so a per-version prompt means a small cache of runners keyed by version. That is the only non-trivial piece.
- "Under the hood" in the dashboard (`PROMPT_PATTERN` in `lib/crowd.ts`) narrates the pipeline and says analysed photos are never re-sent. That line becomes "not re-sent while the prompt version is unchanged", and the panel shows the version rather than restating prompt text it cannot keep in sync.
- An optional `PROMPT_KEY` override, fetched once at startup, cached, falling back to the repo copy on any error, buys deploy-free edits. It is deliberately outside the exit criteria.

### B3 — Apache Iceberg substrate

Entry gate is the spike, roughly an hour, before any design:

1. Signed `PUT /iceberg/v1/buckets/<bucket>` answers `enabled: true`.
2. DuckDB 1.5.5 creates a namespace and table, appends a row.
3. A second connection reads the row back.
4. Restart RustFS; the row is still there.
5. `ALTER TABLE … SET PARTITIONED BY (day(captured_at))`, append, read across both specs.
6. Add a column, read rows written before it.

Checks 5 and 6 are the risky pair: the vendor implements `add-spec` and `set-default-spec` but neither of its client smoke scripts exercises a spec change. If 5 fails, stop and report rather than working around it; the fallback is rows in Parquet, with the catalog role handed to Nessie, Gravitino or Apache Polaris, all three of which run as one container.

Then: format version 2, so every client reads it, and an `analyses` table with `run_id`, `photo_path`, `captured_at` (`TIMESTAMP`, the camera local wall clock: EXIF has no zone), `analyzed_at`, `provider`, `model`, `max_dimension`, `prompt_version`, `attendees`, `hands`, `percentage`, `caption`, `latency_ms`. `run_id` exists because the model is not deterministic: a repeat of the same photo is a new row, not an overwrite, so the spread is visible. The writer sits behind one module with `ICEBERG_ENABLED=false` by default, so a clone with no table bucket behaves exactly as today.

A photo with no EXIF date keeps `captured_at` **null**. Borrowing the upload time was considered and rejected: `analyzed_at` already records when the model ran, so the fallback would put the same instant in two columns and label one of them "when the photo was taken". `day(captured_at)` then files those rows under a null partition, which a date filter skips in silence, so B3 ships the query pair: per-day totals, and `WHERE captured_at IS NULL` to list what the filter dropped. The synthetic manifest keeps the true date and the row keeps what the file could say; join them on `photo_path`, never substitute, or the gap stops being measurable.

Untested on this pair at planning time: writing a null partition value. It is now measured, and it works. A row with a null `captured_at` commits, files under `data/day_captured_at_3=__HIVE_DEFAULT_PARTITION__/`, reads back as null, and the per-day query reports it as a null day. `mise run iceberg-report` prints both halves, so what a date filter drops is visible rather than silent.

Where the pieces live: `lib/iceberg.ts` is the one module the app talks to (config, row shaping, the batch queue, the child writer); `scripts/iceberg/analyses.py` is the writer, reader and DDL, run as `uv run --with duckdb==1.5.5`; `mise run iceberg-enable|init|report|state` are the human entry points. Measured: a page of twelve analyses is one commit, one snapshot, one file per day partition. The flush is scheduled with `next/server` `after`, so a page load never waits on a commit, and a writer that fails is logged and dropped — the JSON cache still answers.

### B4 — Evolution

One partition-spec change, adding `city` or `model` depending on what the queries filter on, and one schema change adding a column. Both happen on a table that already holds rows, and both are proven by reading the old rows afterwards. `mise run iceberg-demo` prints files and manifests planned before and after, which is the honest metric; wall-clock claims at this size are not measurable and are not made. Also `docs/why-apache-iceberg.md`, problem by problem, with the cases where Apache Iceberg is the wrong tool.

Landed, with the ambiguity in this paragraph resolved by measurement: the spec change is `city` **alone**, not `day(captured_at), city`, because the catalog refuses to re-add an equivalent day field (`400 equivalent partition fields must reuse the same field-id`). The city comes from reverse-geocoding EXIF GPS at upload (`lib/geocode.ts`, Nominatim, `GEOCODER_URL` to point it elsewhere), so rows carry a value the queries can filter on rather than a column that is always null. Old rows were written before the column existed and read back with a null city: an update this catalog does not implement, so they are left as they are and the report says which spec is default. The trade, recorded rather than hidden: after the change a day filter no longer prunes by day. `mise run iceberg-migrate` is the one-off, idempotent path for a table created before this commit.

### B5 — Talk to data

Semantic model as a committed YAML shaped to Apache Ossie 0.1.1 — datasets, dimensions, metrics with a DuckDB-dialect expression — with no dependency on Ossie tooling while 0.2.0 is in development. The chat resolves a question against that closed set into a structured query, validates every field, compiles SQL deterministically and runs it read-only. The model does not write SQL: filling six metrics and four dimensions is a task a local 7B model can do most of the time, free-form SQL is not.

As built, and why each piece is where it is: `semantic/crowd.yaml` holds six metrics and eight dimensions (two of them time) and is read by a small parser in `lib/semantic.ts`, so the YAML is a reviewed diff with no Ossie dependency. The agent gains `POST /resolve`, one `litellm` chat call at temperature 0 that reports raw JSON and nothing more; the loop lives in `lib/chat.ts`, at most two turns, the second carrying the validator's own message as a correction. `lib/query.ts` closes a question over the file: unknown metric or dimension, an operator outside the six, a non-date window, more than two dimensions, four metrics, four filters, or an order by a column the answer does not have are all refusals with the allowed values named. Compilation pastes validated identifiers and puts every filter value in a quoted literal; the metric expression is re-checked against a single-aggregate pattern rather than trusted. `assertReadOnly` and `scripts/iceberg/sql.py` both refuse a statement that is not one `SELECT` ending in `LIMIT`. Measured live against the local table: a deliberately wrong first answer ("revenue per city") was corrected into a real query, per-day answers carried the null-date group, and an out-of-model question came back as a refusal naming what the data holds.

## Phase C — SDK swap

Done, at the user's request and out of order: Phase B has not started and the user
postponed it. The web app moved to `@aws-sdk/client-s3` and the agent to `boto3`, and
`check-no-minio` became `check-s3-only`, which bans the bare vendor word outside
`skills/` and `scripts/harness/`. Two behaviours to keep: path-style addressing and
`when_required` checksums, both of which the local server needs.
