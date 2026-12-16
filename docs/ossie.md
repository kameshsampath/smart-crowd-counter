# Apache Ossie in this app

[The semantic model](semantic-model.md) explains what the closed name list is for. This page is about the standard it is written to: what Apache Ossie gives this app, the exact document we ship, and what a question turns into.

## What it gives us

Apache Ossie is a specification for exchanging semantic models — one document describing datasets, fields and metrics, readable by any tool that speaks it. It used to be called Open Semantic Interchange (OSI).

Three things made it worth adopting here rather than inventing a shape:

- **A schema we do not own.** `mise run check-ossie` validates our model against the spec's published JSON Schema. Before that, the file *claimed* to be Ossie-shaped and no key matched; a claim in a comment is not a check.
- **A declared type per metric.** The spec makes a metric say whether it is `Integer` or `Float`, and the panel formats from that: a `Float` column shows two decimals (34.00, 16.50) and an `Integer` column stays whole. The compiler carries the declared type alongside each column, so a metric renamed `mean_attendees` keeps its formatting.
- **Portability of meaning.** Another Ossie consumer can read `semantic/crowd.yaml` and know that `average_attendees` means the mean of a column, without reading this app's compiler.

What it does not give us: portability of *execution*. Ossie defines `OSSIE_SQL_2026` as the portable expression language and deliberately leaves its evaluation to the implementation. Our runner is DuckDB, so the model is portable and the query engine is not. That is stated in the YAML header too, so a reader of the file sees it.

## The document we ship

One model per document, as the spec requires. Abridged — the full file is [`semantic/crowd.yaml`](../semantic/crowd.yaml):

```yaml
version: "0.3.0.dev0"
name: crowd
description: Crowd estimates from a local vision model, one row per analysis run.

datasets:
  - name: analyses
    source: crowd.analyses
    primary_key:
      - run_id
    fields:
      - name: city
        expression:
          sql: city
        datatype: String
        description: Where the photo was taken, resolved from its GPS.
      - name: captured_at
        expression:
          sql: captured_at
        datatype: DateTime
        dimension:
          is_time: true
        description: The camera's own clock, no time zone.
    metrics:
      - name: average_attendees
        expression:
          sql: AVG(source.attendees)
        datatype: Float
        description: Mean estimated people in frame.
```

Four details are the spec's, not ours:

- **`fields`, not `dimensions`.** `dimension: {is_time: true}` is an optional *role* on a field, independent of its `datatype`.
- **`expression` is an object** with `sql` inside, so a vendor dialect could sit beside the portable form.
- **`source.column`** in a metric, versus a bare field name in a field expression.
- **`primary_key` is a list**, even with one part.

## Question to SQL, in full

Every example below is real output from the running app, not a reconstruction.

### 1. Group by one dimension

> Which prompt version has the worst hands-up rate?

The model returns names and a direction — no SQL:

```json
{"metrics": ["average_percentage"], "dimensions": ["prompt_version"],
 "orderBy": {"metric": "average_percentage", "direction": "asc"}}
```

`average_percentage` resolves to `AVG(source.percentage)` from the file, `prompt_version` to a bare column, and the compiler assembles:

```sql
SELECT prompt_version, round(avg(percentage), 2) AS average_percentage
FROM crowd.analyses
GROUP BY prompt_version
ORDER BY average_percentage ASC
LIMIT 200
```

Note what the model inferred and what it did not. *"Worst"* became `direction: asc`, because a low hands-up share is the bad case — that came from the metric's `description`. Every structural word — `FROM`, `GROUP BY`, `ORDER BY`, the rounding, the `LIMIT` — came from this app.

### 2. Bucket a time field

> Average attendees per day of capture

```json
{"metrics": ["average_attendees"], "dimensions": ["captured_at"],
 "bucket": "day", "bucketOn": "captured_at"}
```

```sql
SELECT CAST(captured_at AS DATE) AS captured_at_day, round(avg(attendees), 2) AS average_attendees
FROM crowd.analyses
GROUP BY CAST(captured_at AS DATE)
LIMIT 200
```

One field serves both roles: it appears in the select as a bucketed day and in the group by as the same expression, which is why `bucketOn` must also be listed in `dimensions`. The `round` applies to the average and not to the date because the compiler wraps only expressions beginning `avg(`; the declared `datatype` is what decides how the value is then displayed.

### 3. No grouping at all

> How many photos in total?

```sql
SELECT count(*) AS photos
FROM crowd.analyses
LIMIT 200
```

No `GROUP BY`, because the query declared no dimensions. An empty dimension list is a legitimate answer rather than a malformed one.

### 4. A refusal, which is also a result

> What was the revenue per city?

```json
{"refuse": "The provided metrics do not include 'revenue', so this question cannot be answered with the given data."}
```

No SQL is produced, and none is run. The model was given only the names in the file, found no match for "revenue", and said so. This is the property the whole design exists for: a closed list means the worst outcome is an honest refusal, never a confident query over the wrong column.

## Where the pieces live

| Concern | File |
|---|---|
| The model | [`semantic/crowd.yaml`](../semantic/crowd.yaml) |
| The vendored schema and its provenance | [`semantic/schema/`](../semantic/schema/README.md) |
| Conformance check (`mise run check-ossie`) | [`scripts/harness/check_ossie.py`](../scripts/harness/check_ossie.py) |
| Loader, into typed shapes | [`lib/semantic.ts`](../lib/semantic.ts) |
| Name validation and SQL compilation | [`lib/query.ts`](../lib/query.ts) |
| The model's prompt, built from the file | [`lib/chat.ts`](../lib/chat.ts) |

> [!NOTE]
> Moving to a newer Ossie release means replacing `semantic/schema/ossie-schema.json`, updating `OSSIE_VERSION` in `lib/semantic.ts`, and expecting `check-ossie` to fail until the model matches. The schema pins the version as a `const`, so a model declaring an older one is rejected outright.
