# Apache Ossie in this app

[The semantic model](semantic-model.md) explains what the closed name list is for. This page is about the standard it is written to: why the app uses a semantic model at all, what Apache Ossie gives us, the exact document we ship, and what a question turns into.

## Why Apache Ossie

Apache Ossie is a specification for exchanging semantic models — one document describing datasets, fields and metrics, readable by any tool that speaks it. It used to be called Open Semantic Interchange (OSI).

The semantic model is not a language model. It contains no AI and never reaches for one. It is a static, reviewable file that says which names exist and what each one means; the vision model counts people, and the language model picks names. Three things stay apart on purpose, and the diagram below is the argument for the layout:

```mermaid
flowchart TD
    Q["A question<br/>'which city had the busiest photo?'"]
    Y["semantic/crowd.yaml<br/>names + meanings<br/>no AI, just a file"]
    L["Language model<br/>picks names from the file<br/>writes no SQL"]
    V["agent/vendor/ossie_to_sql<br/>refuses a name not in the file<br/>compiles one SELECT"]
    D["DuckDB<br/>runs it read-only"]

    Q --> L
    Y -.->|"the only names allowed"| L
    L -->|"metrics: max_attendees, dimensions: city"| V
    Y -.->|"validated against"| V
    V --> D
    D --> R["Rows + the SQL, shown<br/>under every answer"]

    style Y fill:#3F8AA0,color:#fff
    style L fill:#C71A36,color:#fff
```

The dotted edges are the point: the file constrains the language model on the way in and the compiler on the way out. A model that can only copy names from a list cannot invent a join, and a compiler that re-checks every name cannot be talked into one. Delete the language model and the file still describes the data correctly; it just has nothing to answer with.

## What it gives us

Three things made it worth adopting here rather than inventing a shape:

- **A check written by the spec's own maintainers.** `mise run check-ossie` runs Apache Ossie's `validate.py` against our model: the published JSON Schema plus the spec's semantic rules, which a schema cannot express — a field and a metric sharing one namespace, a metric reaching past its dataset's declared fields. Both the schema and the validator are vendored copies, so the check is offline and pinned, and re-pinning them is ours to do. Before this the file *claimed* to be Ossie-shaped and no key matched; a claim in a comment is not a check.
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
| Conformance check (`mise run check-ossie`) | [`scripts/harness/ossie_validate.py`](../scripts/harness/ossie_validate.py), with the YAML loader it imports in `scripts/python/src/ossie/` |
| Loader, into typed shapes (vendored SDK) | [`agent/vendor/ossie/`](../agent/vendor/README.md) |
| Name validation and SQL compilation (vendored) | [`agent/vendor/ossie_to_sql/`](../agent/vendor/README.md) |
| The model's prompt, built from the file | [`agent/vendor/ossie_to_sql/resolver.py`](../agent/vendor/ossie_to_sql/resolver.py) |

> [!NOTE]
> Upgrading to a newer Ossie release is a deliberate act, not a pull: the schema, the validator, the SDK and the compiler are all vendored copies, pinned in `agent/vendor/README.md` and `semantic/schema/README.md`. See [`semantic/schema/README.md`](../semantic/schema/README.md) for the files and the re-pin commands.
