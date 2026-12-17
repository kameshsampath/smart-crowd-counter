# Vendored Apache Ossie schema and validator

Three files here and under `scripts/` are unmodified copies of Apache Ossie. They are
vendored rather than fetched so `mise run check-ossie` works offline, in CI, and at the
same revision as the model it validates.

| File | Source | Why |
|---|---|---|
| `ossie-schema.json` | `core-spec/ossie-schema.json` | The machine-readable schema |
| `scripts/harness/ossie_validate.py` | `validation/validate.py` | The spec's own validator: schema plus semantic rules |
| `scripts/python/src/ossie/_loading.py` | `python/src/ossie/_loading.py` | The duplicate-key-rejecting YAML loader the validator imports |

- Repository: <https://github.com/apache/ossie>
- Spec version pinned: `0.3.0.dev0` (the schema's `version` property is a `const`, so a
  model declaring any other version fails validation)
- Licence: Apache-2.0, see the repository's `LICENSE` and `NOTICE`

The validator is what makes the check worth running. Schema validation alone accepts a
field and a metric that share a name, and a metric that reads a column its dataset does not
declare; the spec's own semantic rules reject both.

`_loading.py` is not imported as a package. `ossie_validate.py` looks for it at
`parents[1]/python/src/ossie/_loading.py` relative to itself, so the copy sits under
`scripts/` to match upstream's checkout layout, which keeps the vendored validator
byte-identical to upstream. It needs only `pyyaml`.

## Re-pinning to a newer spec

Replace all three files, and update `OSSIE_VERSION` in `lib/semantic.ts`:

```sh
BASE=https://raw.githubusercontent.com/apache/ossie/main
curl -fsSL "$BASE/core-spec/ossie-schema.json"          -o semantic/schema/ossie-schema.json
curl -fsSL "$BASE/validation/validate.py"               -o scripts/harness/ossie_validate.py
curl -fsSL "$BASE/python/src/ossie/_loading.py"         -o scripts/python/src/ossie/_loading.py
mise run check-ossie
```

A new schema usually means new required keys, so expect `check-ossie` to fail until
`semantic/crowd.yaml` is updated to match. That is the point of vendoring it.

To check a candidate without editing the pinned copies, point the validator at a schema
file directly:

```sh
uv run --with "jsonschema>=4.26.0" --with "pyyaml>=6.0.3" --with "sqlglot>=30.29.0" \
  python scripts/harness/ossie_validate.py semantic/crowd.yaml --schema path/to/schema.json --report
```

`--report` adds a portability summary: how many fields and metrics carry a portable `sql`
expression and how many rely on a vendor dialect only.
