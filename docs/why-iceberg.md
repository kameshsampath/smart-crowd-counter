# Why Iceberg for model output

A vision model runs over a photo and returns a count, a caption, a timestamp. Write that into a table and you have a dataset. Write it into one JSON object per photo and you have a pile of files that looks like a dataset right up until you ask it a question.

This page is for the moment a folder of results stops being enough: what a table format gives you that per-object JSON and plain Parquet files do not, what it costs, and when it is not worth the trouble. The examples come from an app that estimates crowd size from conference photos, but the shape is the same for any pipeline that turns model output into rows — OCR, transcription, defect detection, shelf counting.

## The problem, in one paragraph

Every question about model output is a query, but the storage a pipeline reaches for first is not queryable. A cache of `results/<id>.json` objects answers exactly one question well: "what did the model say about this item". Everything else — how many items were processed, which model was more accurate, how many runs per city, what changed after the prompt edit — becomes a script that walks every object, parses every blob and hopes they share a schema. The script is fine at a hundred objects. At a hundred thousand it is the whole job, and it is a different script for every person who asks.

That is the gap a table format fills. Not "storage", and not speed: the ability to ask a new question without rewriting the pipeline, and to answer it the same way twice.

## What a table format gives you

### 1. Change the schema without breaking the past

**The problem.** Model output changes shape constantly. A new field appears (`latency_ms`), a field gets renamed, a prompt change drops one. With one JSON object per item, old objects keep the old shape and every reader has to detect which variant it received and fill in the gaps. There is no way to ask which objects predate the change.

**What Iceberg does.** Schema evolution by column ID. Adding, renaming, reordering or dropping a column leaves existing data files readable, because values are matched by identifier rather than by position. Old rows carry null in a column added later, and no rewrite is needed.

**In practice.** `model`, `prompt_version` and `latency_ms` are added to a table that already holds a month of results. Rows written before the change stay readable, and a query can filter on `prompt_version IS NULL` to find them. The same operation against a directory of JSON is a migration script and a backup.

**The limit.** Every format has a supported set of changes. Type promotion is usually fine; deeply incompatible changes are not. A catalog that does not implement an operation fails the commit rather than silently doing something else — which is the right failure, but it is a failure.

### 2. Question the data without reading all of it

**The problem.** A dashboard load that lists objects, reads metadata for each, then fetches one cached result per item is invisible at eight items and ruinous at ten thousand. Filters do not help, because there is nothing to filter against: the engine only knows what is inside a file after opening it.

**What Iceberg does.** Partitioning plus per-file statistics. Files are grouped by a partition value — a day, a city, a model — and each file records the minimum and maximum of every column. A filtered query plans only the files that could contain a match and never opens the rest.

**In practice.** Partition by `day(captured_at)` and `city`, and a question about one city in one week touches a handful of files instead of the whole history. The gain is in work skipped, which is measurable at any size, and it grows with the dataset.

**The limit.** Partitioning is a layout decision, and a bad one hurts: too many small partitions cost more in planning than they save in scanning. That is what partition evolution exists for — see below — but choosing deliberately matters more than choosing now.

### 3. Change the layout later, without rewriting

**The problem.** The first partition is a guess. Traffic arrives by day, but the questions turn out to be per site, or the other way round. With plain files, correcting the guess means rewriting the dataset — which is also why teams stop correcting it.

**What Iceberg does.** Partition specs are versioned. You can add or replace partitioning on a table that already holds data; existing files keep the layout they were written with, new files use the new one, and queries plan each set correctly because every file records which spec produced it.

**In practice.** Start with `day(captured_at)`, add `city` when the questions change, and compare the files planned before and after for the same query. No rewrite, no downtime, no migration window.

**The limit.** It rewrites nothing, which means a table can carry several layouts indefinitely. That is the feature and the cost: old layouts keep their old file sizes and their old skew.

### 4. Let other tools read the data where it sits

**The problem.** The first analyst who wants "average hands-up rate per city" either gets a new endpoint, writes an export job, or scrapes the bucket. Each consumer builds its own copy and its own parse, and the copies drift.

**What Iceberg does.** It is an open table specification, not a product. DuckDB, Spark, Trino, Flink, Snowflake and BigQuery read the same files in place, with no copy step and no involvement from whatever wrote them.

**In practice.** The app queries through DuckDB; a notebook, a Trino cluster or a warehouse reads the same bucket with a catalog entry and nothing else. One copy of the data, many readers, no export to keep in sync.

**The limit.** Interoperability is real but not free: engines differ in which format versions and operations they support, and a table written with the newest features may not read everywhere. Writing conservatively is what keeps the promise.

### 5. Accept writes from many producers without corrupting the dataset

**The problem.** Sites upload concurrently. One object per item means last-write-wins with no record of what was overwritten, and no way to distinguish a half-finished batch from a complete one. A reader can see half a batch and believe it is all of it.

**What Iceberg does.** Commits are atomic and use compare-and-swap on the table metadata: a commit succeeds only if the table has not changed since it was read, so a reader always sees a consistent snapshot and a failed batch leaves nothing behind.

**In practice.** Ingest into a queue and let one writer commit batches. When two writers collide, the loser gets a retryable conflict, reloads and retries — no lock, no lost rows.

**The limit.** Compare-and-swap is optimistic, so contention shows up as retries rather than blocking. The practical ceiling is commit frequency, not writer count: forty writers committing every minute is fine, forty writers committing per row is not. Batch, then retry.

### 6. Keep what the model said before

**The problem.** Overwriting a cache destroys the previous answer. When a model upgrade moves counts by twenty percent, there is nothing left to compare against, and last week's dashboard cannot be reconstructed.

**What Iceberg does.** Every commit creates a snapshot. You can query a table as of an earlier snapshot or timestamp, so an audit is a query and a bad batch is a rollback rather than a repair.

**In practice.** "Show the dashboard as it was last Tuesday" and "which rows came from the batch we regret" become ordinary queries. It also makes a reprocessing run safe: write the new results alongside the old, compare, then decide.

**The limit.** Time travel is only as long as the snapshots you keep, and keeping every snapshot keeps every file. Expiry is a maintenance task, not a default — see the last section.

### 7. Make comparison the point

**The problem.** "Is the seven-billion-parameter model worth five gigabytes over the three-billion one" needs the same corpus scored by both. One JSON per item can hold only the latest answer, so comparison means re-running and overwriting.

**What Iceberg does.** Nothing special — this is the payoff of 1, 2 and 6 together. If the run is the row, and rows coexist, then comparison is a `GROUP BY` instead of a campaign.

**In practice.** Rows keyed by `(item, model, provider, quantization, prompt_version, latency_ms)` turn a model comparison into one query, and it stays reproducible because the inputs are recorded in the table rather than in someone's notes.

**The limit.** Rows cost storage, and every experiment adds rows. That is a much better problem than losing the experiment.

## A table to start from

The shape that suits this kind of pipeline — one row per inference run, not one row per item:

| Column | Type | Why |
|---|---|---|
| `photo_path` | string | The input. Keep it as a path, not a blob; the bytes stay in object storage |
| `captured_at` | timestamp | When the photo was taken, from EXIF. Partition key |
| `analyzed_at` | timestamp | When the model ran. Separates input time from processing time |
| `provider`, `model` | string | Which runtime and which weights produced this row |
| `prompt_version` | string | Which instructions. The column that makes prompt changes testable |
| `attendees`, `hands` | int | The estimates. Nullable, because the model sometimes cannot answer |
| `percentage` | double | Derived. Stored anyway, or computed at query time — pick one |
| `caption` | string | Free text. Worth keeping even unused; it is the only human-readable field |
| `latency_ms` | int | Cost of the run. Also the first thing anyone asks about |

Partition by `day(captured_at)` first. Add `city` or `model` when the questions ask for it, not before.

Use `TIMESTAMP`, not `TIMESTAMPTZ`, for partition columns unless you are certain every writer shares a time zone: partition values are computed from the session's zone, so a writer in a different zone writes into the wrong partition without any error.

## Compared with the alternatives

| | Ask a new question | Schema change | Other tools | Concurrent writers | Ops burden |
|---|---|---|---|---|---|
| JSON per item | Rewrite a script per question | Readers guess the variant | Each tool parses blobs | Last write wins | None |
| A database (Postgres, SQLite) | Easy, and fast | Migration | Yes, via SQL | Yes, real transactions | A server, or a file |
| Parquet files | Easy with SQL over a glob | Manual; old and new files disagree | Yes | Dangerous, no metadata | Manual layout |
| Iceberg | Easy, and filterable | Evolves in place | Yes, many engines | Atomic commits, retry on conflict | Compaction and expiry are yours |

A database is the right answer far more often than people admit, and if the data fits in one and the consumers can reach it, use it. Iceberg starts to win when the data must live in object storage, several engines have to read it, and the pipeline cannot afford a rewrite every time the schema or a consumer changes.

## When it is the wrong tool

- **Small, single-writer data.** Eight rows in one process do not need a catalog, a metadata tree and a commit protocol. A JSON cache answers every question here, in one request, and still works when the catalog is down.
- **You need transactions across many tables.** Iceberg commits one table at a time; multi-table atomicity is a catalog-level question, not a format one.
- **You need point lookups under load.** It is a scan-and-skip format, not an index. Serving a web request by primary key is a database's job.
- **Nobody will maintain it.** See below.
- **You only want the pipeline.** If you never query the output, you have added a format without a question.

## What it does not do

- **It is a format, not an engine.** You still need DuckDB, Spark, Trino or a warehouse to run queries, and what you can do depends on which one you chose.
- **It does not clean up after itself.** Compaction, snapshot expiry and orphan-file removal are scheduled jobs. Some managed catalogs do this for you; a local object store does not, and table data is often exempt from the storage's own lifecycle rules. Nothing expires unless someone runs it.
- **It does not delete cheaply.** Deletes and updates are heavier than appends, and support varies by engine. Append-heavy designs age far better than mutation-heavy ones.
- **It does not make small data fast.** Pruning saves work proportional to what you skip. With one file there is nothing to skip.
- **It does not fix concurrency, it only makes failures safe.** Retries are the mechanism; batching is the strategy.

## How to tell whether it is helping

Measure work skipped, not wall clock. "Same query, same answer, four files planned instead of four hundred" is a claim you can check at any size. A stopwatch comparison at a million rows mostly measures your page cache, and it will not convince anyone — including you.

## Where to read more

- Apache Iceberg documentation — <https://iceberg.apache.org/docs/latest/>
- The table specification, for what is actually stored — <https://iceberg.apache.org/spec/>
- DuckDB's Iceberg extension, a readable local starting point — <https://duckdb.org/docs/stable/core_extensions/iceberg/writing_to_iceberg>
