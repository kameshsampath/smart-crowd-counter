# Phases

Entry and exit criteria per phase. Order is mandatory: a phase starts only after the previous one is committed with green sensors.

| # | Phase | Entry | Exit |
|---|---|---|---|
| 0 | Harness | repo at `main` | `mise run verify` exists; guard runs; the local ledger exists |
| A | RustFS replaces MinIO | Phase 0 committed | no MinIO AIStor/CLI/license references; container upload verified by a human |
| B | Iceberg tables | Phase A committed; **ask the user first** | `estimates` table written by the agent, read back from two engines |
| C | SDK swap to the AWS SDKs | user decides (done before B) | `minio` SDK packages gone from npm, PyPI and both lockfiles; guard renamed `check-s3-only` and extended to the bare word |

## Phase 0 — Harness

Adds `mise.toml`, the sensors, this skill and the local ledger (`.harness/`, gitignored). No behaviour change to the running stack. the S3-only guard is red by design; it turns green in Phase A.

## Phase A — RustFS replaces MinIO

Five commits, in this order:

1. `build(storage)` — compose: `rustfs` service (image pinned, persistent volume, `/health` and `/health/ready` probes), delete `docker/` and `mc.Dockerfile`.
2. `build(dev)` — launcher scripts: no license gate, RustFS binary download, readiness polling, awscli bucket creation.
3. `chore(config)` — `.env.example`, `.gitignore`, `.dockerignore`. The guard goes green here.
4. `refactor(app)` — UI copy, agent docstring and credential fallback, test fixtures.
5. `docs` — README sections, `AGENTS.md` storage conventions, and one paragraph on why the SDK keeps the vendor name.

Human-only verification for Phase A: `docker compose up`, an upload whose GPS metadata survives the round trip, and the scoped user authenticating.

## Phase B — Iceberg through the RustFS catalog

**Gate: ask the user before starting.** Then: enable the table bucket, create the `estimates` table, write one row per analysis run, read it back from PyIceberg and DuckDB, and only then retire the JSON cache path. Snapshot expiry stays manual; say so in the README rather than implying it is automatic.

## Phase C — SDK swap

Done, at the user's request and out of order: Phase B has not started and the user
postponed it. The web app moved to `@aws-sdk/client-s3` and the agent to `boto3`, and
`check-no-minio` became `check-s3-only`, which bans the bare vendor word outside
`skills/` and `scripts/harness/`. Two behaviours to keep: path-style addressing and
`when_required` checksums, both of which the local server needs.
