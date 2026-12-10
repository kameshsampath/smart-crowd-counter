# Storage reference (RustFS)

Facts that cost a search or a failed run to discover. Verify against your release before betting a phase on them.

## Stack facts

| Fact | Value |
|---|---|
| License | Apache-2.0, no license file, no key |
| Image | `rustfs/rustfs:1.0.7` (GA line; `1.0.0-alpha.*` is what the Polaris quickstart pins) |
| S3 API | `:9000`, path-style addressing only |
| Console | `:9001` (`RUSTFS_CONSOLE_ENABLE=true`) |
| Iceberg REST catalog | `:9000/iceberg`, preview feature, warehouse is a bucket name |
| Container user | uid/gid `10001`; bind mounts and named volumes must be writable by it |
| Default credentials | `rustfsadmin` / `rustfsadmin`, logged as a warning; always override |
| Data path | `RUSTFS_VOLUMES=/data`; older MinIO env names `VOLUMES`/`ADDRESS` still work |

## Health

- `GET :9000/health` — liveness.
- `GET :9000/health/ready` — readiness, `503` while initialising. Prefer this over any CLI probe.
- `GET :9001/rustfs/console/health` — console.
- Disable the family with `RUSTFS_HEALTH_ENDPOINT_ENABLE=false`; the endpoints are unauthenticated.

## AWS CLI

- Works for the data plane only: `aws s3 mb`, `s3 cp`, `s3api head-object`.
- `--endpoint-url` (or `AWS_ENDPOINT_URL`) switches the CLI to path-style addressing, which RustFS requires.
- Set `request_checksum_calculation` and `response_checksum_validation` to `when_required`. RustFS does not implement the flexible-checksum extensions the CLI enables by default.
- `aws iam` does not work: RustFS answers with `NotImplemented: unknown service`.

## IAM (admin REST API)

SigV4-signed requests under `/rustfs/admin/v3`. The documented paths, all idempotent:

| Operation | Request |
|---|---|
| Create/update user | `PUT /add-user?accessKey=<name>`, body `{"secretKey":"…","status":"enabled"}` |
| Create/replace policy | `PUT /add-canned-policy?name=<policy>`, body is the policy JSON |
| Bind policy | `PUT /set-user-or-group-policy?policyName=…&userOrGroup=…&isGroup=false` |
| List users | `GET /list-users` |

Sign with `curl --aws-sigv4 "aws:amz:us-east-1:s3" --user KEY:SECRET` and pass the body hash in `x-amz-content-sha256`. Wrapped as `mise run storage-iam`.

## Iceberg (Phase B)

- Enable a bucket: signed `PUT :9000/iceberg/v1/buckets/<bucket>`; read state with `GET` on the same path.
- Client settings: catalog URI `:9000/iceberg`, warehouse = bucket name, SigV4 signing name `s3`, region `us-east-1`, path-style for file access.
- PyIceberg needs the RustFS adapter, which overrides `_init_sigv4`; stock REST config can fail a commit on a missing `x-amz-content-sha256`.
- Limits: preview, no SQL engine, one-table transaction boundary, metadata deletion and background maintenance off by default, table buckets exempt from ordinary lifecycle rules.

## Migration from existing MinIO data

RustFS reads unencrypted MinIO `xl.meta` on-disk data and imports `.minio.sys` IAM records one way. Verify a single object before trusting a whole library; `rc mirror --preserve` is the safer path.
