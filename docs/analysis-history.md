# Upgrading to durable history

The app runs complete without this page. A page of photos is analysed, cached and drawn on the dashboard with nothing but `docker compose up`, and the JSON cache answers every request on its own.

This page adds a second tier: every fresh analysis also becomes a row in an Apache Iceberg table, so questions that span many photos are answered by one scan instead of one object read per photo. Read [`why-apache-iceberg.md`](why-apache-iceberg.md) first if you are deciding whether the table is worth it; this page assumes you decided yes.

## The constraint that shapes everything here

> [!IMPORTANT]
> The writer is DuckDB, spawned through `uv`, and the web image ships no Python. Analysis history is a checkout-only feature (`mise run web-dev`), never a compose one: in the containers `ICEBERG_ENABLED` stays false. Setting the variable inside a compose run writes nothing and reports nothing, because the writer cannot start.

That is not a preference. Shipping a Python toolchain and DuckDB into a Node image to write twelve rows was the alternative, and it was worse than the split.

## Turn it on

```sh
mise run storage-provision   # creates the warehouse bucket beside snaps and analysis
mise run iceberg-enable      # enables that bucket for the catalog (per-bucket, idempotent)
mise run iceberg-init        # creates crowd.analyses, format v2, partitioned by day(captured_at)

export ICEBERG_ENABLED=true  # then start the app the usual way
mise run web-dev
```

`ICEBERG_ENABLED=false` writes nothing, and a clone with no table bucket behaves exactly as it did before the table existed. The JSON cache stays the fast path and answers alone.

## Give it something to chew on

Eight demo photos are one page, and a page in one city on one day gives the table nothing to prune on. Generate more and push them through the app:

```sh
COUNT=100 mise run corpus            # synthetic photos into .corpus/, with manifest.json
mise run corpus-upload               # upload 100 of them through the app's own upload route
mise run corpus-upload COUNT=24      # a quicker run, same shape
mise run corpus-upload EDGE=1        # include the five hard cases, for comparing models
```

The corpus spans four days and eight cities at a hundred photos, which is what gives the day partition something to separate. `corpus-upload` warns rather than quietly sending fewer if the corpus is smaller than `COUNT`.

Uploading through the app is the point, not a shortcut. `captured_at` and `city` are derived from EXIF and the reverse geocoder *at upload*, so a file copied straight into the `snaps` bucket leaves both null; every row then lands in the null partition and the report looks broken rather than empty. `corpus-upload` posts four at a time with the same header the browser sends, so the resulting objects are indistinguishable from a user's.

The script prints the spread it achieved, because that spread decides whether the table is worth reading yet:

```text
{ "uploaded": 95, "distinct_days": 4, "distinct_cities": 8,
  "hint": "analyse a page in the dashboard, then `mise run iceberg-report`" }
```

> [!NOTE]
> Nothing is analysed at upload, so no rows appear yet. Analysis happens on a page load, and the table is written after that response. Browse the dashboard for a couple of pages, twelve photos at a time, and the rows accumulate. That keeps the cost visible: one model call per photo is the thing you are paying for, and simulating a hundred users means a hundred calls.

On simulating several users: the app has one shared library and no sessions, so concurrent users are not something the data can express. What the corpus gives you is the *shape* those users would produce, many photos spread across days and cities, which is what partitioning and the chat actually depend on.

Analyse a page of photos, then read the history:

```sh
mise run iceberg-report   # per-day totals, and the rows a date filter would drop
mise run iceberg-state    # format version, partition specs and columns, from the catalog
mise run iceberg-demo     # evolve the partition to city, printing files planned before and after
```

## What each row carries

Each row is one model run, not one photo: analysing the same photo again under a changed prompt is a new row rather than an overwrite. Rows also carry the `city` the photo was taken in, resolved from its GPS by a reverse geocoder (OpenStreetMap's Nominatim) once at upload time, because a partition value has to exist before it can be used. Set `GEOCODER_URL` to a self-hosted instance to keep the lookups local.

> [!NOTE]
> The geocoder runs at upload, in the app, whichever tier you are on. A first-tier run therefore pays one lookup per photo for a column nothing in that tier reads. It has to happen at upload because the value is partition input, and a backfill would re-read every object later.

## Writes are batched and best-effort

A page of twelve analyses is one commit, one snapshot and one file per day partition. The commit is scheduled after the response, so a page load never waits on it, and a failed write is logged and dropped, because losing history is cheaper than losing an answer.

`lib/iceberg.ts` is the only module that knows a table exists.

## The report prints two lists on purpose

`captured_at` is the camera's own clock, taken from EXIF at upload, and a photo with no date tag keeps it null rather than borrowing the upload time. `day(captured_at)` files those rows in a null partition, which a date filter skips in silence, so the report's second list names exactly what the day totals leave out.

> [!IMPORTANT]
> A table created before the `city` column existed needs one command from the checkout that has an older database, not from your browser: `mise run iceberg-migrate`. It adds the column and moves the spec to `city`, both idempotent. Days are still reported correctly afterwards, but the files stop being organised by day, which is the cost of a partition change and the thing `iceberg-demo` exists to show.
