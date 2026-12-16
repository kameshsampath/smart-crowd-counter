# Ask the history

With [the history table](analysis-history.md) on, the dashboard gains "Ask the history": a question about the analysis rows, answered with a table and the SQL that produced it. This is a checkout-only feature, because the query runs DuckDB through `uv`.

```sh
export ICEBERG_ENABLED=true     # the chat reads the Iceberg table, not the cache
mise run web-dev                # plus the agent: mise run agent-dev
```

Ask it things like "how many photos per city", "average attendees per day of capture" or "which prompt version has the worst hands-up rate". The answers come from [`semantic/crowd.yaml`](../semantic/crowd.yaml): six metrics and eight dimensions, each a name the query layer knows how to compile. [The semantic model](semantic-model.md) explains that file, the limits on a question, and how to teach the chat a new one.

## How it works, and what it is not

- **The model resolves, it does not write SQL.** The local model picks metric and dimension names out of that file and fills a small JSON object. `lib/query.ts` validates every field against the file, compiles one statement by hand, and refuses anything else. A name the file does not declare is a refusal a person can read, not a query nobody reviewed.
- **Two attempts, then it gives up.** A local 7B model misreads a question fairly often, so a bad answer gets one more turn with the validator's message as its correction. Refusals from the model come back as they are: "the history does not record revenue" is a better answer than a guess.
- **Every statement is read-only and row-limited.** Compiled queries always end in `LIMIT`, and both the app and `scripts/iceberg/sql.py` refuse a statement that is not a single `SELECT`. The SQL sits under the answer so you can check it.
- **Nulls are rows.** A photo with no date has no day, so a per-day answer shows a `—` group rather than dropping those rows.

> [!NOTE]
> Question answering needs the agent, which needs the vision model runtime; `mise run env-check` says whether it is ready. Without it the panel reports that the model could not be reached.
