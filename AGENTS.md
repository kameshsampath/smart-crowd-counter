# Smart Crowd Counter

A local, self-contained AI app: Next.js frontend/API, RustFS (Apache-2.0, single node) object storage, a Google ADK Python agent, and a local vision model served by LM Studio (the default) or Ollama. No cloud account, no license file; any S3-compatible store works through the same S3 API.

## Commands

| Command | Description |
|---------|-------------|
| `npm ci` | Install dependencies |
| `npm run dev` | Run Next.js dev server |
| `npm test` | Run vitest tests |
| `npm run build` | Production build |
| `mise run verify` | Sensors: S3-only guard, doc budgets, Ossie conformance, prompt keys, shellcheck, typecheck, tests |
| `mise run env-check` | Toolchain, storage settings, and `lms ls`/`lms ps`/`lms server status` for the default provider; exits non-zero when not ready |
| `mise run corpus` | Generate a synthetic photo corpus plus `manifest.json` into `.corpus/` (`COUNT`, `SEED`, `OUT`); the five edge cases come first |
| `mise run corpus-upload` | Upload a corpus through the app's own `/api/upload` (`COUNT`, `EDGE=1` for the hard cases, `APP_URL`, `DIR`), so `captured_at` and `city` are derived as a user's are |
| `mise run agent-smoke` | Send one sample photo through the running agent and check the four parsed keys plus the prompt version (needs the model; never part of `verify`) |
| `mise run iceberg-enable` | Enable the `warehouse` bucket for the Iceberg catalog (signed per-bucket call, idempotent) |
| `mise run iceberg-init` | Create `crowd.analyses` (format v2) partitioned by `day(captured_at)` |
| `mise run iceberg-report` | Per-day totals from the table, plus the rows a date filter would drop (`captured_at IS NULL`), and which partition spec is default |
| `mise run iceberg-demo` | Evolve the spec to `city` and print files and manifests planned before and after the same query |
| `mise run iceberg-migrate` | One-off, idempotent: add `city` and evolve the spec on a table created before B4 |
| `mise run storage-up` | Start RustFS alone (S3 :9000, console :9001) |
| `mise run storage-provision` | Create buckets and the scoped service user |
| `mise run images-build` | Build the web and agent images, tagged `$DOCKERHUB_USER/smart-crowd-counter-*:$IMAGE_TAG` |
| `mise run images-push` | Build and push both images to Docker Hub (`docker login` first) |
| `mise run images-tag-latest` | Re-point the Docker Hub `latest` tags at the current `IMAGE_TAG` |
| `docker compose up --build -d` | Full stack in Docker: web, agent, RustFS (the model server stays on the host) |
| `lms get qwen/qwen2.5-vl-7b` | Download the model for the default `lmstudio` provider; `lms server start` serves it on :1234 (`ollama pull qwen2.5vl:7b` for the `ollama` provider) |
| `./scripts/dev.sh` / `.\scripts\dev.ps1` | Start the whole stack in Docker, warning when the model server or model is missing (POSIX & WSL2 / Windows PowerShell) |

## Project Structure

- `app/` — Next.js App Router pages and API routes
- `lib/` — server modules: `storage.ts` (S3 client), `analysis.ts` (agent HTTP client), `crowd.ts` (types, validation, prompt pattern), `iceberg.ts` (analysis history: the batch queue and the writer), `geocode.ts` (reverse geocoding for the `city` partition value), `chat.ts` (asks the agent to compile a question, then runs what comes back), `query-runner.ts` + `scripts/iceberg/sql.py` (read-only execution), `reset-token.ts` (HMAC retry tokens). No SQL compiler lives on this side: that moved to `agent/vendor/`
- `agent/` — Google ADK agent (`src/smart_crowd_counter/`), FastAPI service exposing `POST /analyze` and `GET /health`
- `agent/prompts/crowd-v1.md` — the vision prompt. Its version is the first 12 hex characters of the file's sha256, which the agent reports as `prompt_version`; the app uses it in the cache key and the photo stamp
- `mise.toml` — tools, environment and the task contract for the local stack
- `scripts/` — `dev.sh` (WSL2/Linux/macOS) and `dev.ps1` (Windows PowerShell) wrappers that start the compose stack and warn when the model server is unreachable, `generate-sample-photos.mjs` (`--count` corpora plus `manifest.json`), `iceberg/analyses.py` (the table's DDL, batched writer and report), `iceberg/sql.py` (one read-only statement), plus `scripts/harness/` sensor bodies
- `semantic/crowd.yaml` — the semantic model for the chat, conforming to the Apache Ossie core spec 0.3.0.dev0 (`datasets[].fields`, `datasets[].metrics`, `expression: {sql}`). It is the closed set of names a question may resolve to, so it is the file to edit when the chat should answer something new. It is loaded by the agent, through the vendored Apache Ossie SDK in `agent/vendor/ossie/`, not by the app. `mise run check-ossie` runs Apache Ossie's own `validate.py` against it, so a key the spec does not define or a name that collides across a dataset's fields and metrics fails `verify`
- `skills/harness/` — agent-only build discipline: phases, sensors, commit rules, storage reference
- `docs/` — the long form, where the README points instead of growing: `quickstart.md` (the whole tier 1 -> tier 2 arc in commands, each section ending in a check before the next), `why-apache-iceberg.md` (what a table format gives an inference pipeline, and when it is overkill), `analysis-history.md` (the second tier: turning it on, the host-only constraint, what each row carries), `ask-the-history.md` (resolving a question to one reviewed `SELECT`), `semantic-model.md` (the closed name set, the query limits, adding a metric), `costs-and-limits.md`. New prose goes here, not into `README.md`
- `.harness/phases.toml` — append-only phase ledger, written only by `mise run phase`; local state, gitignored like `work/BUILDLOG.md`
- `components/` — React UI components
- `data/` — eight CC0 synthetic sample photos (illustrated figures, EXIF GPS) plus their provenance note, generated by `scripts/generate-sample-photos.mjs`
- `.corpus/` — generated corpora from `mise run corpus`, with `manifest.json` ground truth; gitignored, since 56 KB a photo fills a repository
- `__tests__/` — vitest suites for API routes and lib modules

## Conventions

- Configuration comes from plain environment variables (see `.env.example`); the app never reads credential files.
- Photos live in the `snaps` bucket; analysis results are cached as JSON in the `analysis` bucket at `<prompt_version>/<photo>.json`, keyed by photo path and prompt version.
- The vision prompt is `agent/prompts/crowd-v1.md` and nothing else: the file's bytes are sent as the instruction, so a header or a comment would reach the model. The version is the first 12 hex of its sha256, so an edit changes it without a bump; `mise run check-prompt-keys` fails if an edit drops a key the parsers read.
- GPS, the camera's clock and the `city` are stored as S3 object metadata at upload time (`latitude`, `longitude`, `captured_at`, `city`), so any S3-compatible store keeps the map and the partition value working. The city is the one lookup outside the stack: Nominatim, one request per photo with GPS, five seconds, null on any failure, and `GEOCODER_URL` points it at a self-hosted instance. Never let it fail an upload. `captured_at` is a wall clock with no zone, because EXIF has no offset field; a photo with no date tag keeps it empty, and the table column stays null for it.
- The chat resolves a question into names from `semantic/crowd.yaml` and nothing else, and all of that happens in the agent: `agent/vendor/ossie_to_sql/` validates every field, compiles one statement by hand, refuses what the file does not declare and proves the result is a single read with `assert_read_only` before `POST /query` returns it. The app runs what comes back and compiles nothing, so there is one compiler, not two that could disagree. `scripts/iceberg/sql.py` refuses anything that is not a single `SELECT` with a `LIMIT` as the second line of defence. Never let a model produce SQL, a table name or a function call, and never execute a statement the agent did not compile. `agent/vendor/README.md` carries both pins and the re-pin steps.
- Analysis history is optional and off: `ICEBERG_ENABLED=false` writes nothing, and `lib/iceberg.ts` is the only module that knows a table exists. Turned on, each fresh analysis becomes one row in `crowd.analyses`, batched so a page of twelve is one commit, written after the response so a page load never waits on it, and a failed write is logged and dropped. The JSON cache stays the fast path and answers alone. The writer is DuckDB through `uv`, which the web image does not ship: this is a host-run feature (`mise run web-dev`), not a compose one.
- The ADK agent reaches the host model through LiteLLM. `LLM_PROVIDER` selects `lmstudio` (OpenAI API on :1234, `lm_studio/<model>`, the default) or `ollama` (:11434, `ollama_chat/<model>`), and `AGENT_MODEL` is the model id inside that runtime, so the two providers use different id formats: LM Studio catalog ids from `lms ls`, Ollama tags. `.env.example` is the single place the defaults live: the launchers read it and then apply `.env` overrides, so do not repeat model ids or base URLs in scripts.
- Storage code uses the S3 API only, through `@aws-sdk/client-s3` (web) and `boto3` (agent), so RustFS, SeaweedFS and AWS stay interchangeable. `mise run check-s3-only` bans vendor-specific server, CLI, license and SDK references in code, config and lockfiles; only `skills/` and `scripts/harness/` may narrate the migration.
- Both clients set path-style addressing and send checksums only when required, because the local server supports neither virtual-hosted bucket URLs nor flexible checksums. Do not remove either setting.
- In docker compose, `storage-init` creates the `snaps`/`analysis` buckets with the AWS CLI and the app runs on the root credentials so a bare `docker compose up` works. For a scoped user, run `mise run storage-iam` and set `S3_APP_USER`/`S3_APP_SECRET`: the AWS CLI cannot create RustFS users, that lives on the RustFS admin API.

## Notes

- Documentation uses GitHub admonitions for asides, never bold prose or a stray
  "Note:" line: `> [!NOTE]` for background, `> [!TIP]` for a shortcut, `> [!IMPORTANT]`
  for a step that breaks the app when skipped, `> [!WARNING]` for something a user
  cannot undo. `README.md` and `data/README.md` both follow this.
- `next.config.mjs` pins `turbopack.root` and `outputFileTracingRoot` to the app directory; do not remove these pins when changing config.
- Local vision models are rough at crowd counting; keep the "estimates, not attendance records" framing in user-facing copy.

## Build discipline

Write code through the harness skill: **`skills/harness/SKILL.md`**. It holds the phase list, the sensor contract, the commit shape and the ledger rules. Read it before changing anything: the skill is the guide, `mise run verify` is the sensor, and the phase ledger records what actually landed. The ledger and `work/BUILDLOG.md` live outside git on purpose: the tracked state is the skill plus the commit history.

Three things worth stating twice:

- Phases are gated. Phase B starts only after the user approves the A → B transition.
- `mise run verify` defines done. Container, IAM and inference checks are never assumed green; they are reported as "not run".
- The demo is for humans: `mise run storage-up`, `storage-provision`, `web-dev`, `agent-dev`, plus the README. Users never need the harness skill.
