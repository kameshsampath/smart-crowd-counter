# Vendored semantic layer

Two upstream trees, copied unmodified, so the agent image builds without network access
and a resolution cannot change under us.

| Path | Source | Pin |
|---|---|---|
| `ossie/` | [`apache/ossie`](https://github.com/apache/ossie) `python/`, the `apache-ossie` SDK | commit `58d5494` (`0.3.0.dev0`) |
| `ossie_to_sql/` | [`kameshsampath/ossie-to-sql`](https://github.com/kameshsampath/ossie-to-sql) `src/ossie_to_sql/` | commit `5a9b4e2` |

The SDK pin is the commit that `ossie-to-sql`'s own `uv.lock` resolved to, so the two
trees are the pair that was tested together upstream. `58d5494` is also the revision the
validator in `scripts/harness/ossie_validate.py` and the schema in `semantic/schema/`
answer to: all three describe Apache Ossie `0.3.0.dev0`, so a model that passes
`mise run check-ossie` is a model this copy accepts.

## What is copied, and what is not

`ossie/` is the four modules `site-packages` installs: `__init__.py`, `_loading.py`,
`models.py`. Nothing is added.

`ossie_to_sql/` is source only. `runner.py` and `cli.py` are present because the modules
import them; neither is called here. The agent executes SQL with
`scripts/iceberg/sql.py`, which is the one runner that understands an attached Iceberg
catalog. `ossie-to-sql`'s own runners register a CSV or Parquet view, so using them
would query the wrong relation.

No `pyproject.toml`, `LICENSE` or lockfile is copied; the agent's own
`pyproject.toml` declares what is needed, and both upstream trees are Apache-2.0, as
this repository is.

## Re-pinning

1. Copy the new `site-packages/ossie/*.py` over `ossie/`.
2. Copy the new `src/ossie_to_sql/*.py` over `ossie_to_sql/`.
3. Update both pins in the table above.
4. Re-fetch the validator and schema if the Ossie revision moved, following
   `semantic/schema/README.md`.
5. `mise run verify`, then `mise run agent-smoke` for the inference half.

The one thing to watch on a re-pin: `ossie_to_sql/compiler.py` matches metric
expressions with `_METRIC_EXPR` and re-checks them rather than trusting the YAML. That
pattern is the reason a model file cannot inject SQL. Read the diff of it before
accepting a new version, and keep `agent/tests/test_compile.py` green, since that suite
is what pins its behaviour here.
