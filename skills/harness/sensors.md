# Sensors

Every check is deterministic and local. `mise run verify` runs all of them; none of them touch the network or a container.

| Sensor | Proves | Cannot prove |
|---|---|---|
| `check-no-minio` | No AIStor/`mc`/license reference in code or config. Docs narrating the migration are exempt: `README.md`, `AGENTS.md`, `skills/` and `scripts/harness/` | That storage works; the SDK names are deliberately allowed |
| `check-doc-size` | Instruction files stay inside their token budget | That a file is well written |
| `shellcheck` | Launcher scripts have no common shell defects | That provisioning succeeds against a live server |
| `typecheck` | TypeScript compiles across app, lib and tests | Runtime behaviour or S3 request shapes |
| `test` | Vitest suites pass | Anything requiring a container, model call or network |

## Rules of use

- Run `mise run verify` before every commit. A red sensor is never waived; either fix it or lower the phase's exit criteria explicitly and say so.
- When a sensor cannot cover a change, name the gap in the commit message: "not run: compose up, IAM call".
- Add a sensor the second time the same mistake lands. A rule stated twice in prose is a check you have not written yet.
- Keep every sensor under a few seconds. Slow checks stop being run, and a check that is not run is not a sensor.
- Custom failure messages must say how to fix the problem, not just that it failed. The agent reads the output, not the intent.

## Gaps that stay human

- RustFS provisioning: `mise run storage-provision` against a live container.
- IAM: the signed admin API calls in `mise run storage-iam` are unverified until a human runs them once.
- Inference: any claim about counts or captions needs one real run.
