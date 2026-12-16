# Why Apache Iceberg for model output

A model reads a photo and returns a count, a caption, and a few numbers. You have to store that somewhere. Most people start with one JSON file per photo, because it is quick to write and easy to read back.

That works until you want to ask a question the app did not plan for.

This page explains what a table format adds, what it costs, and when you should keep the JSON files. The examples come from an app that counts people in conference photos. The same pattern fits OCR results, transcripts, or anything else a model produces per item.

## Before Apache Iceberg

The app wrote one JSON object per photo into a results bucket, and stamped the counts onto the photo's own metadata. That is the baseline this page compares against. The last release without any Apache Iceberg code path is tagged `v0.1.0` (commit `85a9131`), published as the `0.1.0` images. Check that tag out when you want to see the app doing the same job with plain JSON.

## Which problem do you have?

| What you are fighting | Capability | Section |
|---|---|---|
| Readers disagree on field names | Schema evolution, plus a mapping table | 1.1 |
| Every question reads every file | Partitioning and pruning | 2.1 |
| The partition you chose is wrong | Partition evolution | 2.2 |
| Analysts want exports | One open spec, many engines | 2.3 |
| Two writers overwrite each other | Atomic commits | 3.1 |
| You cannot reproduce last week | Snapshots | 3.2 |
| Comparing models means re-running | Rows that stay | 4.1 |
| The same photo gives a different count | Every run is a row | 4.2 |

## Theme 1: the shape of the data

### 1.1 One name for one fact

**The problem.** Model output changes. You add a field, rename one, drop one. Old JSON files keep the old shape, so every reader has to check which version it received. Nothing tells you which files are old.

Names are the other half. One model returns `total_attendees`, the next returns `attendees`, an older prompt returned `people_count`. Same fact, three names. With no record of that, each reader works it out again, usually by adding one more `if`. A table with no naming discipline then grows a column per variant.

**How Apache Iceberg helps.** A column keeps an identity after you rename it. Values in old files are tied to that identity, not to a position in the file. Add a column and older files still read, returning null for it. Rename one and older files still read too. Neither needs a rewrite.

Names need a policy on top. Keep a small table of equivalences, and let a model apply it:

| Your field | Names it may arrive under |
|---|---|
| `attendees` | total_attendees, attendees, people_count |
| `hands` | raised_hands, hands_up |

A field that matches a name in the table goes in that column. A field that matches nothing is new, and only then does the table gain a column. The model does the matching. The table is what you test, review and diff.

If you own the writer, you need no table at all: the key names in your prompt are the contract. The table appears the moment a second model, or a source you do not control, names the same fact differently.

**In this app.** One model and one prompt produce `total_attendees` and `raised_hands` today, so the prompt is the contract. `model`, `prompt_version` and `latency_ms` are added to a table that already holds results, and older rows come back with null there. You find them with `prompt_version IS NULL`.

- **Good for** several sources, or several models, describing one fact.
- **Costs** a table you maintain and test. A change the catalog does not implement fails the whole commit.

**Read more:** [schema evolution](https://iceberg.apache.org/docs/latest/evolution/#schema-evolution)

## Theme 2: reading the data

### 2.1 Read only what a query needs

**The problem.** A dashboard load lists the photos, reads metadata for each one, then fetches a cached result. At eight photos you do not notice. At ten thousand, every page view walks the library. Filters do not help, because nothing knows what is inside a file until it opens it.

**How Apache Iceberg helps.** Files are grouped by a value derived from a column, such as the day of capture. Each file also records the lowest and highest value of every column it holds. A query with a filter reads only the files that could contain a match.

Partition on purpose. A partition is worth having when a query filters on it and it holds a moderate number of values. Date and city qualify. A photo id or a run id does not: thousands of partitions means thousands of small files, and planning them costs more than scanning one large file would have.

**In this app.** Partition by `day(captured_at)`. Add `city` only if the questions start filtering by city, which is what 2.2 does. Do not partition on `photo_path` or `run_id`. Measured on a five-row table: 4 files and 2 manifests were planned for a one-day window, against 4 files and 1 manifest for the whole table, because the window's files are pruned by their `day` partition value and the null-day file is skipped. The count is small on purpose; what matters is that the number is a count of files, not of rows.

A low-cardinality column such as `model` is a fair candidate, but each partition costs a file per commit, and a batch carrying three models then writes three files instead of one. Add it when queries filter on it and the row count justifies the extra files. That second step is exactly what partition evolution is for, and 2.2 shows it.

- **Good for** questions that narrow by time or place.
- **Costs** small files when you over-partition, and a layout you have to think about.

**Read more:** [partitioning](https://iceberg.apache.org/docs/latest/partitioning/)

### 2.2 Change the partition layout later

**The problem.** The first partition is a guess. You choose day because that is how uploads arrive, then the real questions turn out to be per site. With plain files, fixing the guess means rewriting the dataset, so teams stop fixing it.

**How Apache Iceberg helps.** The partition scheme is versioned. You can change it on a table that already holds data. Old files keep their layout, new files use the new one, and each file records which scheme wrote it, so queries plan both correctly.

**In this app.** Start with day of capture. `mise run iceberg-demo` evolves the spec to `city` and prints the files and manifests planned before and after, for the same one-day query.

Three things were measured here rather than assumed:

- **The combined spec is refused.** `SET PARTITIONED BY (day(captured_at), city)` answers `400 equivalent partition fields must reuse the same field-id`. Iceberg requires a partition field that means the same thing as an existing one to keep its field id, and the writer proposed a new one. `day(captured_at)` is a day field in spec 1, so under this catalog the table moves to `city` alone.
- **Moving to the new spec does not strand the old files.** Rows written under the day spec still read after the change, with the city they recorded. New writes file under `city=Bengaluru/` and `city=__HIVE_DEFAULT_PARTITION__/`, and one query sums across both specs: three Bengaluru rows, two Nairobi.
- **A day filter stops pruning by day.** The per-day report is still correct, because it scans and groups, but the files it reads are no longer organised by day; `mise run iceberg-report` now prints which spec is default and which one still carries the day field, so that cost is on screen instead of buried.

This is what "free at the time" costs later: the old layout stays, and so does whatever it did poorly.

- **Good for** questions that change over months, which they do.
- **Costs** nothing at the time, but old layouts stay. Old files keep their old size and their old skew.

**Read more:** [partition evolution](https://iceberg.apache.org/docs/latest/evolution/#partition-evolution)

### 2.3 Read the same table with other tools

**The problem.** Someone wants the average hands-up rate per city. With JSON files they either get a new endpoint, write an export job, or scrape the bucket. Each consumer builds a copy and its own parser, and the copies drift apart.

**How Apache Iceberg helps.** It is an open specification for the files and for the metadata around them. DuckDB, Spark, Trino, Flink, Snowflake and BigQuery can read the same table in place, with no copy step.

**In this app.** The web app queries through DuckDB. A notebook, a Trino cluster, or a warehouse reads the same bucket by pointing at the catalog.

- **Good for** more than one consumer, and for avoiding export jobs.
- **Costs** compatibility care. Engines differ in which format versions they read, so write conservatively if portability is the point.

**Read more:** [the table specification](https://iceberg.apache.org/spec/)

## Theme 3: writing the data

### 3.1 Many writers, one table

**The problem.** Photos arrive from many sites at the same time. With one file per photo, the last write wins and nothing records what it replaced. You also cannot tell a half-finished batch from a complete one, because a reader can see part of it and believe it saw all of it.

**How Apache Iceberg helps.** A commit succeeds only if the table has not changed since the writer read it. If someone else committed first, the second writer is told to reload and try again. Readers always see a complete state, and a failed batch leaves nothing behind.

**In this app.** Ingest queues the work and one writer commits batches. When two writers collide, one retries. No lock, no lost rows.

- **Good for** many producers feeding one dataset.
- **Costs** retries under contention. What matters is how often you commit, not how many writers you have: forty writers committing once a minute is fine, forty committing once a row is not.

**Read more:** [reliability](https://iceberg.apache.org/docs/latest/reliability/)

### 3.2 Keep every answer

**The problem.** Overwriting a cache destroys the previous answer. When a model upgrade moves counts by twenty percent, there is nothing to compare against, and you cannot rebuild last week's dashboard.

**How Apache Iceberg helps.** Every commit creates a snapshot. You can query the table as of an earlier snapshot or timestamp.

**In this app.** "Show the dashboard as it was last Tuesday" becomes an ordinary query. A reprocessing run writes new rows next to the old ones, and you compare before you decide. Measured: every batch is its own snapshot (`iceberg_snapshots`), and nothing here expires them, so the history is complete and it also grows without limit.

- **Good for** audits, reprocessing, and undoing a bad batch.
- **Costs** storage. Snapshots keep their files until you expire them, and expiry is a job you run.

**Read more:** [snapshots and reliability](https://iceberg.apache.org/docs/latest/reliability/)

## Theme 4: working with models

### 4.1 Compare models

**The problem.** Is the seven billion parameter model worth five gigabytes over the three billion one? To answer that you need the same photos scored by both. One JSON per photo can hold only the latest answer, so a comparison means re-running and overwriting.

**How Apache Iceberg helps.** Nothing extra. This follows from 1.1, 2.1 and 3.2: when a run is a row and rows stay, comparison is a query.

**In this app.** Rows carry `model`, `provider`, `prompt_version` and `latency_ms`. Group by model, and compare the error against the known counts in the sample set.

- **Good for** choosing a model with evidence instead of a hunch.
- **Costs** storage. Every experiment adds rows, which is a better problem than losing the experiment.

### 4.2 Repeats are not noise

**The problem.** A vision model is not deterministic. Run the same photo twice with the same prompt and you can get 17 people, then 19. Our app hides this by caching the first answer against the photo path and never running again. The number looks stable because it is frozen, not because it repeats.

**How Apache Iceberg helps.** It keeps every answer instead of overwriting. Each row records the prompt version, the model and the time of the run, so the spread is visible and each number has a cause you can name.

**In this app.** Change the prompt or clear the library and re-upload, and a new row appears with its own `run_id`; the old one stays. One query gives the minimum, maximum and average per photo, which is what you want before trusting a count. Be precise about what a row means: the dashboard still serves the first answer from its cache, so a row appears when the model actually ran, not when someone looked at the photo.

- **Good for** knowing how much a number is worth.
- **Costs** nothing to add a row, and it does not make a model repeatable. For less variance set the sampling options, temperature zero and a fixed seed, and still expect small differences between runs, machines and model versions.

## The table this app starts from

One row per run, not one row per photo.

| Column | Type | Partition | Why |
|---|---|---|---|
| `run_id` | string | | One id per attempt, so repeats of a photo stay distinct |
| `photo_path` | string | | The input. Keep the bytes in object storage, not in the table |
| `captured_at` | timestamp | `day(captured_at)` | When the photo was taken, from EXIF, as the camera's local wall clock. Null when the file carries no date, never filled from the upload time. The first partition |
| `city` | string | `identity(city)`, optional | Add it only when queries filter by city |
| `analyzed_at` | timestamp | | When the model ran. Keeps input time separate from processing time |
| `provider`, `model` | string | not at first, see 2.1 | Which runtime and which weights produced this row |
| `prompt_version` | string | | Which instructions. Makes a prompt change testable |
| `attendees`, `hands` | int | | The two counts the model returns. Nullable, because it sometimes cannot answer |
| `percentage` | double | | Derived. Store it or compute it, but pick one |
| `caption` | string | | Free text. The only field a person reads |
| `latency_ms` | int | | What the run cost in time |

> [!WARNING]
> Use `TIMESTAMP`, not `TIMESTAMPTZ`, for a partition column unless every writer shares one time zone. Partition values are computed from the session's zone, so a writer in another zone writes into the wrong partition and reports no error.
>
> A wall clock read from a file has the same trap in different clothes. EXIF records a date and a time with no zone, so every parser supplies one, and the parser's zone is the reading machine's. The same photo is then 03:30Z on a laptop in India and 06:00Z on one in Kenya, and a `TIMESTAMPTZ` column puts the two in different days. Store such a value as a plain `TIMESTAMP` and call it what it is: camera local time. A writer that converts nothing, with its session set to UTC, then writes the same bytes everywhere. "The day of the session" means the clock on the wall, not an instant, so this is also the more useful answer.

### The same thing in SQL

DuckDB 1.5 shape, and a sketch rather than a tested script. The spike confirms the partition clause and the write path before anything depends on them.

```sql
CREATE SCHEMA IF NOT EXISTS crowd;

CREATE TABLE crowd.analyses (
    run_id         VARCHAR NOT NULL,
    photo_path     VARCHAR NOT NULL,
    captured_at    TIMESTAMP,
    analyzed_at    TIMESTAMP NOT NULL,
    provider       VARCHAR,
    model          VARCHAR,
    prompt_version VARCHAR NOT NULL,
    attendees      INTEGER,
    hands          INTEGER,
    percentage     DOUBLE,
    caption        VARCHAR,
    latency_ms     INTEGER
) PARTITIONED BY (day(captured_at));

INSERT INTO crowd.analyses
SELECT * FROM read_json_auto('batch/*.json');

SELECT model,
       count(*)        AS runs,
       avg(attendees)  AS avg_attendees
FROM crowd.analyses
WHERE captured_at >= TIMESTAMP '2026-01-09'
  AND captured_at <  TIMESTAMP '2026-01-16'
GROUP BY model;
```

## Moving from JSON to a table

Do not stop writing JSON on day one. Write both for a while.

The cache keeps the app fast, and it keeps the app working when the catalog is down, restarting or half-configured. The table accumulates history next to it. When the rows have agreed with the cache for a week, point analysis at the table and leave the cache as the read path.

If the table turns out wrong, delete it. Nothing else in the app changed, and the photos and their cached results are untouched.

Backfilling old results is optional. A small script reads the cached JSON objects and appends rows, and the `analyzed_at` you write is the time of the backfill, not of the original run. Say so in the row, or omit it rather than invent one.

## Compared with the alternatives

| | Ask a new question | Schema change | Other tools | Concurrent writers | Upkeep |
|---|---|---|---|---|---|
| JSON per item | New script each time | Readers guess the shape | Each tool parses blobs | Last write wins | None |
| A database (Postgres, SQLite) | Easy and fast | Migration | Yes, over SQL | Yes, real transactions | A server, or a file |
| Parquet files | Easy with SQL over a glob | Manual; old and new files disagree | Yes | Risky, no metadata | Manual layout |
| Apache Iceberg | Easy and filterable | Changes in place | Yes, many engines | Atomic commits, retry on conflict | Compaction and expiry |

A database is the right answer more often than people admit. If the data fits in one, and every consumer can reach it, use it. Apache Iceberg starts to win when the data has to live in object storage, several engines need to read it, and you cannot rewrite it each time the schema or a consumer changes.

## When Apache Iceberg is the wrong tool

The measured cases below are the ones this app ran into, not general warnings.

- **When the question changes the partition more often than the data.** Here the questions moved from day to city, and the spec moved with them. Each change leaves the old layout in place and hands future files a new one, so a filter that used to prune by day stops pruning. Pick the partition from the questions you actually ask.
- **When a column needs backfilling.** The `city` column arrived after rows existed. Those rows read back with a null city, and filling it would be an update, which this catalog does not implement. A copy-on-write rewrite is the answer, and this writer does not do one. Append-only designs age well; backfills do not.
- **When you need the spec to say what you mean.** "Partition by day and city" is the obvious statement and the catalog refuses it. A format that refuses the phrasing you want is making you choose between two layouts.

- **Small data with one writer.** Eight rows in one process do not need a catalog, a metadata tree and a commit protocol. A JSON cache answers every question here in one request, and it still works when the catalog is down.
- **Transactions across tables.** It commits one table at a time.
- **Point lookups under load.** It is built to scan and skip, not to serve a row by key. That is a database's job.
- **Nobody will run the upkeep.** See below.
- **You never query the output.** Then you have added a format without a question behind it.

## What it does not do

- **It is a format, not an engine.** You still need DuckDB, Spark, Trino or a warehouse to run queries.
- **It does not clean up after itself.** Compaction, snapshot expiry and orphan file removal are scheduled jobs. A managed catalog may do them for you. A local object store will not, and table data is often exempt from the storage's own lifecycle rules. Nothing expires unless someone runs it.
- **It does not delete cheaply.** Deletes and updates cost more than appends, and support varies by engine. Append-only designs age much better.
- **It does not make small data fast.** The saving comes from files you skip. With one file, nothing is skipped.
- **It does not make a model repeatable.** It records the variance, it does not remove it.

## Versions and clients

Pin one format version and write down why. This app uses **format version 2**, because it is what current clients read and write: DuckDB 1.5.5 here, and PyIceberg 0.10.0 for reading.

Format version 3 adds deletion vectors, row lineage and a few other things. Clients lag behind it, and the catalog used here rejects it. Version 1 is still readable, but it has no row-level deletes worth having. Version 2 is the safe middle and the one to start with.

The catalog is a separate choice from the format. This app uses the object store's own Apache Iceberg REST catalog. Apache Polaris is the portable alternative when you want a catalog that many engines share and that lives outside the store.

| Client | Version | Reads | Writes |
|---|---|---|---|
| DuckDB | 1.5.5 | yes | yes, including `ADD COLUMN` and `SET PARTITIONED BY` on a populated table |
| DuckDB | 1.5.5 | | no `identity(...)` syntax: write `city`, not `identity(city)` |
| PyIceberg | 0.10.0 | yes | no, its commits need a vendored signing adapter |
| Apache Iceberg format | 2 | yes | yes |

The catalog is a separate set of limits. Measured on this pair: it refuses a spec change that re-adds an existing partition field, it refuses `identity(city)` written as an explicit transform, and it answers `409` for a namespace that still holds tables. Each of those is a `400` or `409` on the commit, not a silent wrong result, which is the better failure.


## How to tell if it helps

Measure the work skipped, not the clock. "Same query, same answer, four files planned instead of four hundred" is a claim you can check at any size. Timing a query over a million rows on a laptop mostly measures the page cache, and it will not convince anyone.

## Where to read more

- Apache Iceberg documentation: <https://iceberg.apache.org/docs/latest/>
- The table specification, including format versions: <https://iceberg.apache.org/spec/>
- DuckDB's Apache Iceberg extension, a local starting point: <https://duckdb.org/docs/stable/core_extensions/iceberg/writing_to_iceberg>
- MusicFlow, a worked example of semantic field mapping driving Apache Iceberg schema evolution: <https://github.com/kameshsampath/openflow-structured-data-pipeline-demo>
