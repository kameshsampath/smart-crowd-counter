# Vendored Apache Ossie schema

`ossie-schema.json` is an unmodified copy of the Apache Ossie core specification's JSON
Schema. It is vendored rather than fetched so `mise run check-ossie` works offline, in CI,
and at the same revision as the model it validates.

- Source: <https://github.com/apache/ossie/blob/main/core-spec/ossie-schema.json>
- Spec version it pins: `0.3.0.dev0` (the schema's `version` property is a `const`, so a
  model declaring any other version fails validation)
- Licence: Apache-2.0, see the repository's `LICENSE`

To move to a newer spec, replace the file and update `OSSIE_VERSION` in `lib/semantic.ts`:

```sh
curl -fsSL https://raw.githubusercontent.com/apache/ossie/main/core-spec/ossie-schema.json \
  -o semantic/schema/ossie-schema.json
mise run check-ossie
```

A new schema usually means new required keys, so expect `check-ossie` to fail until
`semantic/crowd.yaml` is updated to match. That is the point of vendoring it.
