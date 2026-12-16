# Sensors

Every check is deterministic and local. `mise run verify` runs all of them; none of them touch the network or a container.

| Sensor | Proves | Cannot prove |
|---|---|---|
| `check-s3-only` | No vendor-specific storage name (server, CLI, license or SDK) in any tracked file outside `skills/` and `scripts/harness/`, lockfiles included | That storage works, and that the clients stay S3-generic |
| `check-ossie` | `semantic/crowd.yaml` conforms to the vendored Apache Ossie schema (`semantic/schema/ossie-schema.json`, spec 0.3.0.dev0), so a key that is not the spec's fails the build | That this app's query runner is portable: Ossie leaves expression evaluation to the implementation |
| `check-doc-size` | Every tracked markdown file is classified in `budget()` and inside its line budget: 150 for `SKILL.md`, 300 for other skill files, 120 for `AGENTS.md`, 340 for `README.md`, 320 for `docs/`, 160 for a component README, 120 for a prompt file | That a file is well written, or that the budget is the right one |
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
