# The semantic model

[Ask the history](ask-the-history.md) turns a question into one SQL statement. This page is about the file that makes that safe: [`semantic/crowd.yaml`](../semantic/crowd.yaml).

The short version: the file is a closed list of names, and a question can only be answered with those names. A local language model does not write SQL. It fills in a small JSON object with names copied from this file, and the agent's vendored compiler turns that object into a statement by hand.

## Why a file rather than prompting for SQL

A model that writes SQL is a model that can write `DROP TABLE`, invent a join, or guess a column name that happens to exist. You do not find out until it has run.

A model that picks names from a list can only produce one of the statements the compiler knows how to build. If a question cannot be expressed in that list, the answer is a refusal naming what is missing, which is a better answer than a confident query over the wrong thing.

The same property makes the answer auditable. Every answer in the panel shows its SQL, and that SQL always has the same shape: select some declared dimensions, aggregate some declared metrics, group by what was selected, end in `LIMIT`.

## What the file declares

Three kinds of entry, using the Apache Ossie core specification's own keys (0.3.0.dev0). The file is read by this app's small loader rather than Ossie tooling, but the shape is the spec's, and `mise run check-ossie` runs the spec's own validator against the vendored schema.

| Entry | Ossie key | What it is | Example |
|---|---|---|---|
| Dataset | `datasets[]` | A source table, with a description and a primary key | `source: crowd.analyses` |
| Field | `datasets[].fields[]` | A column you can group or filter by | `city`, `prompt_version`, `captured_at` |
| Metric | `datasets[].metrics[]` | A named aggregate over one column | `photos`, `average_attendees` |

A field's `dimension: {is_time: true}` marks it as something the query layer may bucket by day, week or month. The role flag is the spec's; it is independent of the field's `datatype`, so `captured_at` is a `DateTime` that also happens to be a time dimension.

An expression is an object, not a bare string:

```yaml
- name: average_attendees
  expression:
    sql: AVG(source.attendees)
  datatype: Float
  description: Mean estimated people in frame.
```

Ossie writes a source column as `source.column`, so a metric reads `source.attendees` while a field reads the bare `attendees`. The compiler re-checks every expression: `checkedExpression` accepts one aggregate over one column and refuses anything else, which is what keeps "the model cannot write SQL" true even if this file is edited carelessly.

> [!NOTE]
> Conformance is about the file, not the execution. Ossie defines `OSSIE_SQL_2026` as the portable expression language and deliberately leaves its evaluation to the implementation, so a conformant model is readable by any Ossie consumer while this app's query runner stays DuckDB-specific.

## What a question may contain

The limits are in `agent/vendor/ossie_to_sql/intent.py` and are enforced twice: once when the model's JSON is validated, and again when the statement is compiled.

| Limit | Value |
|---|---|
| Metrics per question | 4 |
| Dimensions per question | 2 |
| Filters | 4 |
| Rows returned | 200, always with a `LIMIT` |

A day, week or month grouping is a `bucket` on a time dimension, and that dimension must also appear in the dimension list — the compiler refuses a bucket it cannot group by. Two dimensions is why "average attendees per day of capture" resolves to one dimension and one bucket, not two dimensions.

## The round trip, in concrete terms

The question *"how many photos per city"* becomes:

```json
{"metrics": ["photos"], "dimensions": ["city"]}
```

which compiles to:

```sql
SELECT city, count(*) AS photos
FROM crowd.analyses
GROUP BY city
LIMIT 200
```

And *"average attendees per day of capture"*:

```json
{"metrics": ["average_attendees"], "dimensions": ["captured_at"], "bucket": "day", "bucketOn": "captured_at"}
```

```sql
SELECT CAST(captured_at AS DATE) AS captured_at_day, round(avg(attendees), 2) AS average_attendees
FROM crowd.analyses
GROUP BY CAST(captured_at AS DATE)
LIMIT 200
```

Averages carry `round(..., 2)` and the panel shows them with two decimals always, so a column of averages lines up. Counts and sums are integers and are left alone.

## Teaching it a new question

The chat can only answer what the file declares, so adding a metric is the normal way to extend it.

1. Add an entry under the dataset's `metrics`, with a `name`, an `expression: {sql: ...}`, a `datatype` and a `description`.
2. Keep the expression to a single aggregate over one column. `COUNT`, `AVG`, `SUM`, `MAX` and `MIN` are allowed; a `CASE`, a join or arithmetic is not, and will be refused.
3. Run `mise run verify`. `check-ossie` proves the file still conforms, and the prompt the model receives is generated from this file, so the new name appears in it without further work.
4. Ask the question. If the model keeps choosing the wrong name, improve the `description` — that text is the only thing the model sees about the metric.

> [!NOTE]
> The tests in `__tests__/lib/suggestions.test.ts` resolve every starting question the panel offers against this file. Adding a suggestion without the metric behind it fails the suite, which is the check that keeps the panel honest about what can be answered.

## Editing discipline

The prompt the local model receives is built from this file at request time, so there is nothing to keep in sync by hand. What to watch instead:

- **A description is a prompt.** Vague text produces vague choices. "Mean estimated people in frame" is better than "average".
- **Do not rename a metric casually.** Answers quote the name in the SQL under them, and `docs` and tests refer to them by name.
- **A metric over a column the table does not have** fails at query time, not at load time, so a change here wants one real question asked against it before you trust it.
