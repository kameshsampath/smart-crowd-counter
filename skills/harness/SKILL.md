---
name: harness
description: Build discipline for agents changing this repo. Load before writing, committing or verifying code. Not needed to run or demo the stack; that is mise tasks plus README.
---

# Harness: phased build discipline

Guides (this file and its references) tell you what to do before acting. Sensors (`mise run verify`) tell you whether you were right. The ledger (`.harness/phases.toml`) records what actually landed. A phase is not done until a sensor says so.

## Scope

Agent-only. A user runs and demos the stack with `mise run ...` and the README; they never need this skill.

## Required actions

- Run `mise run verify` before every commit. That command defines done.
- Record every phase state change with `mise run phase <id> <status> <note>`, in the same commit that causes it.
- Keep one phase per commit series, in the order listed in [phases.md](phases.md).
- In the commit message, separate what sensors proved from what only a human can verify: containers, the RustFS IAM call, model inference.
- Stop at the A→B boundary and ask. Phase transitions are human decisions, not agent ones.
- Put operational facts discovered the hard way into [storage-reference.md](storage-reference.md), one line each, instead of into prose in the middle of a workflow.
- Keep `work/BUILDLOG.md` current with every change: status, next step, verified, not run. It is the handoff for a fresh session. It lives outside git (excluded by the user's global gitignore), so it is never committed. The same goes for `.harness/phases.toml`, which `.gitignore` excludes: both are per-machine working state, and the tracked record is the skill plus the commit history.

## Forbidden

- FORBIDDEN: hand-edit `.harness/phases.toml`. Only `mise run phase` writes it.
- FORBIDDEN: call a phase complete on static checks alone when its container checks were never run. Say "not run" instead.
- FORBIDDEN: reintroduce a vendor-specific object store, its CLI, a license file or its SDK; `check-s3-only` rejects the bare word anywhere outside `skills/` and `scripts/harness/`.
- FORBIDDEN: let `SKILL.md` exceed 150 lines or a reference exceed 300. Split the file.
- FORBIDDEN: put user-facing run or demo instructions here. Those belong in the README and in mise task descriptions.

## Loop

1. Read the phase entry and exit criteria in [phases.md](phases.md).
2. Make the smallest change that satisfies the current phase.
3. `mise run verify`. Read the failure, fix, repeat. Do not commit red.
4. Commit using the shape in [commits.md](commits.md).
5. `mise run phase <id> <status> "<note>"` as you go. The ledger is gitignored, so there is nothing to commit for it.

## References

- [phases.md](phases.md) — phase list, entry and exit criteria, the A→B gate
- [sensors.md](sensors.md) — what each check proves, and what it cannot
- [commits.md](commits.md) — commit series and message shape
- [storage-reference.md](storage-reference.md) — RustFS facts that cost a search to rediscover
