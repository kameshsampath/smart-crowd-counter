# Why Iceberg for model output

A model reads a photo and returns a count, a caption, and a few numbers. You have to store that somewhere. Most people start with one JSON file per photo, because it is quick to write and easy to read back.

That works until you want to ask a question the app did not plan for.

This page explains what a table format adds, what it costs, and when you should keep the JSON files. The examples come from an app that counts people in conference photos. The same pattern fits OCR results, transcripts, or anything else a model produces per item.

## The problem

One JSON file per photo answers one question well: what did the model say about this photo?

Every other question turns into a script: how many photos did we process, which model was more accurate, how full was Berlin last week, what changed after we edited the prompt. Each answer means listing the bucket, opening every file, and guessing the shape of what comes back.

That is fine for a hundred files. At a hundred thousand it is the whole job, and everyone writes their own version of it.

## What Iceberg adds

### 1. Give a field one name, whatever the source calls it

**The problem.** Model output changes. You add a field, rename one, drop one. Old JSON files keep the old shape, so every reader has to check which version it received. Nothing tells you which files are old.

**What Iceberg does.** You declare the columns once. Each value in each file is tied to a column id, not to its position. Add a column and older files still read, returning null for it. Rename a column and older files still read, because the id did not change.

Columns are the mechanism. The policy is a mapping table you keep beside the schema: the names a source uses on one side, the name you chose on the other.

| Your field | Names it may arrive under |
|---|---|
| `attendees` | total_attendees, attendees, people_count |
| `hands` | raised_hands, hands_up |

A field that matches a name in the table goes in that column. A field that matches nothing is new, and only then does the table gain a column. Because a column keeps its identity after a rename, the table stays narrow even when a source renames everything.

The MusicFlow demo works this way at larger scale: five festival feeds with different headers (`artist_name`, `dj_performer`, `headliner`, `act_name`) land in one Iceberg table, and only fields with no equivalent become new columns. The link is in the reading list.

**In this app.** `model`, `prompt_version` and `latency_ms` are added to a table that already holds a month of results. Old rows come back with null in the new columns, and you find them with `prompt_version IS NULL`. No rewrite, no repair script. One model and one prompt produce `total_attendees` and `raised_hands` today; a second model will not use those words, and the mapping table is what keeps both landing in `attendees` and `hands`.

Where it stops: the format supports some changes and not others. Widening a type is usually fine. A change the catalog does not implement fails the whole commit. Better than a half-applied change, still a failure.

### 2. Ask a question without reading everything

**The problem.** A dashboard load lists the photos, reads metadata for each one, then fetches a cached result. At eight photos you do not notice. At ten thousand, every page view walks the library. Filters do not help, because nothing knows what is inside a file until it opens it.

**What Iceberg does.** Files are grouped by a value you choose, such as the day or the city. Each file also records the lowest and highest value of every column it holds. A query with a filter reads only the files that could contain a match.

**In this app.** Partition by day of capture, then add city. "Berlin last week" then reads a few files instead of the whole history. The gain is work skipped, which you can measure at any size.

Where it stops: partitioning is a layout choice, and a bad one costs you. Too many small partitions cost more to plan than they save to scan.

### 3. Change the layout later

**The problem.** The first partition is a guess. You choose day because that is how uploads arrive, then the real questions turn out to be per site. With plain files, fixing the guess means rewriting the dataset, so teams stop fixing it.

**What Iceberg does.** The partition scheme is versioned. You can change it on a table that already holds data. Old files keep their layout, new files use the new one, and each file records which scheme wrote it, so queries plan both correctly.

**In this app.** Start with day of capture. Add city when the questions change. Compare the files planned before and after for the same query. No rewrite and no downtime.

Where it stops: nothing is rewritten, so a table can carry several layouts for a long time. Old layouts keep their old file sizes and their old skew.

### 4. Let other tools read the data where it sits

**The problem.** Someone wants the average hands-up rate per city. With JSON files, they either get a new endpoint, write an export job, or scrape the bucket. Each consumer builds a copy and its own parser, and the copies drift apart.

**What Iceberg does.** It is an open specification for the files and the metadata around them. DuckDB, Spark, Trino, Flink, Snowflake and BigQuery can read the same table in place, with no copy step.

**In this app.** The web app queries through DuckDB. A notebook, a Trino cluster, or a warehouse reads the same bucket by pointing at the catalog. One copy of the data, many readers.

Where it stops: engines differ in which format versions and operations they support. A table written with the newest features may not read everywhere, so write conservatively if portability is the point.

### 5. Take writes from many producers

**The problem.** Photos arrive from many sites at the same time. With one file per photo, the last write wins and nothing records what it replaced. You also cannot tell a half-finished batch from a complete one, because a reader can see part of it and believe it saw all of it.

**What Iceberg does.** A commit succeeds only if the table has not changed since the writer read it. If someone else committed first, the second writer is told to reload and try again. Readers always see a complete state, and a failed batch leaves nothing behind.

**In this app.** Ingest queues the work and one writer commits batches. When two writers collide, one retries. No lock, no lost rows.

Where it stops: this is optimistic. Under load, contention shows up as retries. What matters is how often you commit, not how many writers you have. Forty writers committing once a minute is fine. Forty committing once a row is not.

### 6. Keep what the model said before

**The problem.** Overwriting a cache destroys the previous answer. When a model upgrade moves counts by twenty percent, there is nothing to compare against, and you cannot rebuild last week's dashboard.

**What Iceberg does.** Every commit creates a snapshot. You can query the table as of an earlier snapshot or timestamp.

**In this app.** "Show the dashboard as it was last Tuesday" and "which rows came from the batch we regret" become ordinary queries. A reprocessing run writes new results next to the old ones, and you compare before you decide.

Where it stops: time travel reaches back only as far as the snapshots you keep, and every snapshot keeps its files. Expiry is a job you run, not a default.

### 7. Compare models

**The problem.** Is the seven billion parameter model worth five gigabytes over the three billion one? To answer that you need the same photos scored by both. One JSON per photo can hold only the latest answer, so a comparison means re-running and overwriting.

**What Iceberg does.** Nothing extra. This is the result of sections 1, 2 and 6 working together. When a run is a row and rows stay, comparison is a query.

**In this app.** Rows carry `model`, `provider`, `prompt_version` and `latency_ms`. Group by model, compare error against the known counts in the sample set.

Where it stops: rows cost storage, and each experiment adds more. That is a better problem than losing the experiment.

### 8. Same photo, different answer

**The problem.** A vision model is not deterministic. Run the same photo twice with the same prompt and you can get 17 people, then 19. Our app hides this by caching the first answer against the photo path and never running again. The number looks stable because it is frozen, not because it repeats.

**What Iceberg does.** It keeps every answer instead of overwriting. Each row records the prompt version, the model and the time of the run, so the spread is visible and each number has a cause you can name.

**In this app.** Change the prompt or force a re-run and a new row appears; the old one stays. One query gives the minimum, maximum and average per photo, which is what you want before trusting a count.

Where it stops: a table does not make a model repeatable. If you want less variance, set the sampling options, as temperature zero and a fixed seed, and still expect small differences between runs, machines and model versions. Iceberg gives you the record, not the guarantee.

## A table to start from

One row per run, not one row per photo:

| Column | Type | Why |
|---|---|---|
| `photo_path` | string | The input. Keep the bytes in object storage, not in the table |
| `captured_at` | timestamp | When the photo was taken, from EXIF. Use it to partition |
| `analyzed_at` | timestamp | When the model ran. Keeps input time separate from processing time |
| `provider`, `model` | string | Which runtime and which weights produced this row |
| `prompt_version` | string | Which instructions. Makes a prompt change testable |
| `attendees`, `hands` | int | The counts. Nullable, because the model sometimes cannot answer |
| `percentage` | double | Derived. Store it or compute it, but pick one |
| `caption` | string | Free text. The only field a person can read |
| `latency_ms` | int | What the run cost in time |
| `run_id` | string | One id per attempt, so repeats of the same photo are distinct |

Partition by day of capture first. Add city or model when the questions ask for it, not before.

Use `TIMESTAMP`, not `TIMESTAMPTZ`, for a partition column unless every writer shares a time zone. Partition values are computed from the session's zone, so a writer in another zone writes into the wrong partition and reports no error.

## Compared with the alternatives

| | Ask a new question | Schema change | Other tools | Concurrent writers | Upkeep |
|---|---|---|---|---|---|
| JSON per item | New script each time | Readers guess the shape | Each tool parses blobs | Last write wins | None |
| A database (Postgres, SQLite) | Easy and fast | Migration | Yes, over SQL | Yes, real transactions | A server, or a file |
| Parquet files | Easy with SQL over a glob | Manual; old and new files disagree | Yes | Risky, no metadata | Manual layout |
| Iceberg | Easy and filterable | Changes in place | Yes, many engines | Atomic commits, retry on conflict | Compaction and expiry |

A database is the right answer more often than people admit. If the data fits in one and every consumer can reach it, use it. Iceberg starts to win when the data has to live in object storage, several engines need to read it, and you cannot rewrite it each time the schema or a consumer changes.

## When it is the wrong tool

- **Small data with one writer.** Eight rows in one process do not need a catalog, a metadata tree and a commit protocol. A JSON cache answers every question here in one request, and it still works when the catalog is down.
- **Transactions across tables.** Iceberg commits one table at a time.
- **Point lookups under load.** It is built to scan and skip, not to serve a row by key. That is a database's job.
- **Nobody will run the upkeep.** See the next section.
- **You never query the output.** Then you have added a format without a question behind it.

## What it does not do

- **It is a format, not an engine.** You still need DuckDB, Spark, Trino or a warehouse to run queries.
- **It does not clean up after itself.** Compaction, snapshot expiry and orphan file removal are scheduled jobs. A managed catalog may do them for you. A local object store will not, and table data is often exempt from the storage's own lifecycle rules. Nothing expires unless someone runs it.
- **It does not delete cheaply.** Deletes and updates cost more than appends, and support varies by engine. Append-only designs age much better.
- **It does not make small data fast.** The saving comes from files you skip. With one file, nothing is skipped.
- **It does not make a model repeatable.** Section 8 again: it records the variance, it does not remove it.

## How to tell if it helps

Measure the work skipped, not the clock. "Same query, same answer, four files planned instead of four hundred" is a claim you can check at any size. Timing a query over a million rows on a laptop mostly measures the page cache, and it will not convince anyone.

## Where to read more

- Apache Iceberg documentation: <https://iceberg.apache.org/docs/latest/>
- The table specification, for what is actually stored: <https://iceberg.apache.org/spec/>
- DuckDB's Iceberg extension, a local starting point: <https://duckdb.org/docs/stable/core_extensions/iceberg/writing_to_iceberg>
- MusicFlow, a worked example of semantic field mapping driving Iceberg schema evolution: <https://github.com/kameshsampath/openflow-structured-data-pipeline-demo>
