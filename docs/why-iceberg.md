# Why Iceberg here

For anyone forking this demo, or wondering why a crowd counter has a table format in it at all. The frame is the demo at scale rather than as shipped: many sites uploading photos, one central processor, months of history. Each problem below is one that shows up at that size; each solution is what Apache Iceberg does about it, and what this repository actually plans to implement.

> [!NOTE]
> Status: the plan is frozen (B1–B4, in `skills/harness/phases.md`) and the table lands in B2. Until then this page is the case for the work, not a description of running code. Operational facts, client pins and traps live in `skills/harness/storage-reference.md`.

| Problem | Iceberg's answer |
|---|---|
| The output shape keeps changing | Schema evolution by column ID; old files stay readable |
| Every question reads every photo | Partitioning, manifest pruning, per-file statistics |
| Analysis has to leave the app | One open table; any engine reads the same files in place |
| Many producers, one dataset | Atomic commits; a reader sees a consistent snapshot |
| No history of what the model said | Snapshots and time travel |
| Comparing models means re-running everything | The row is the measurement: one `GROUP BY` |
| Deleting a result means hunting objects | Delete files, recorded in the table's history |

## 1. The output shape keeps changing

**Problem.** Each analysis is a JSON object keyed by photo path. The moment the model, the prompt or the desired fields change — adding `model` and `latency_ms`, dropping `percentage_with_hands_up` — older objects keep the old shape. Every reader then has to guess which variant it received, and there is no way to ask "which of these predate the change".

**Solution.** A schema that evolves by column ID. Adding, renaming or dropping a column leaves existing data files readable, because values are matched by identifier rather than position; older rows simply carry null where a new column was added.

**Here.** `model`, `prompt_version` and `latency_ms` are added to a table that already holds rows. That is the schema half of B3, and it is the half that is safe on this stack.

**Limit.** Any update type the catalog does not implement fails the *whole* commit with a 400, so evolution stays inside add, rename, drop and update column.

## 2. Every question reads every photo

**Problem.** A dashboard load lists the photo objects, reads each photo's metadata, and reads one cached JSON per photo. At eight photos that is invisible. At ten thousand photos across thirty days and twenty sites, answering "how full was Berlin last week" still touches everything.

**Solution.** Partitioning plus statistics. A partitioned table keeps min/max and null counts per file, so a filtered query plans only the files that can contain matches; the query engine never opens the rest.

**Here.** Partitioned by `day(captured_at)`, extended with `city` in B3, and measured as **files and manifests planned** rather than wall clock — see the last section.

**Limit.** Not a speed claim. The gain shows up in work skipped, which is measurable at any size; a stopwatch claim at a million rows is not measurable here.

## 3. Analysis has to leave the app

**Problem.** An analyst who wants average hands-up rate per city has to write an export script, or scrape the bucket, or ask for another endpoint. Every consumer builds its own pipeline, and each one drifts from the others.

**Solution.** One table, many readers. DuckDB, Spark, Trino and Snowflake read the same files in place, without a copy step and without the writer's involvement.

**Here.** The chat panel reads through DuckDB; a notebook or a Trino cluster points at the same bucket with no export.

## 4. Many producers, one dataset

**Problem.** Sites upload concurrently. With one object per photo, concurrent writers mean last-write-wins and no record of what was overwritten; there is also no way to tell a half-finished batch from a complete one.

**Solution.** Atomic commits with compare-and-swap on the table metadata: a reader always sees a consistent snapshot, and a failed batch leaves no partial rows behind.

**Here.** Ingest queues, and the writer commits rows in batches. A losing writer gets a retryable conflict and reloads.

**Limit.** The transaction boundary is one table, so more writers means more retries. The answer at scale is batching, not more concurrency; the catalog publishes no maximum writer count and does not claim active-active multi-region writes.

## 5. No history of what the model said

**Problem.** Overwriting the cached JSON destroys the previous answer. When a model upgrade moves counts by twenty percent, there is nothing left to compare against, and no way to reconstruct last week's dashboard.

**Solution.** Every commit is a snapshot. An audit is a query against an earlier snapshot; a bad batch is a rollback rather than a repair job.

**Here.** Appends keep history, so an earlier snapshot reproduces the dashboard as it was.

## 6. Comparing models means re-running everything

**Problem.** "Is the 7B model worth five gigabytes over the 3B" needs the same corpus scored by both. One JSON per photo can only hold the latest answer, so the comparison means re-running and overwriting.

**Solution.** Make the run the row: photo, model, provider, quantization, prompt version, counts, latency. Then the comparison is one `GROUP BY` over rows that coexist.

**Here.** `model` and `prompt_version` are columns, so the leaderboard over `data/` is a query rather than a script.

## 7. Deleting a result means hunting objects

**Problem.** Removing one photo's analysis is a delete-by-prefix against the bucket, with no record of what was removed or why.

**Solution.** Row-level deletes are written as delete files, so the deletion is part of the table's history and is visible to every reader.

**Limit.** Not exercised in this demo. Purge-on-drop is unsupported on this catalog and deletes after a spec change are broken on the pinned DuckDB version, so retention is documented as a gap rather than demoed.

## When it is the wrong tool

- At eight rows none of this pays for itself. The JSON cache answers every question the dashboard has, in one request, and keeps working when the catalog is disabled or restarting.
- With a single writer on a laptop, compare-and-swap costs nothing and buys nothing.
- Maintenance is manual: there is no scheduler, so snapshot expiry and compaction happen only when someone runs them, and table buckets are exempt from ordinary lifecycle rules, so files accumulate.
- The catalog is a preview feature: no nested namespaces, no format v3, credential vending off unless requested.
- Someone who only wants the vision pipeline should delete the table, not learn it.

## What is claimed, and what is not

Claimed: pruning and both evolution types are demonstrable, and rows written before a change stay readable after it. Not claimed: wall-clock speedups at this data volume, or that this catalog suits a production multi-tenant load. The measurement is files and manifests planned before and after a partition change, printed by `mise run iceberg-demo`.
