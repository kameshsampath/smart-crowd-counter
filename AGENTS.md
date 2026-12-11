# Smart Crowd Counter

A local, self-contained AI app: Next.js frontend/API, RustFS (Apache-2.0, single node) object storage, a Google ADK Python agent, and a local vision model served by LM Studio or Ollama. No cloud account, no license file; any S3-compatible store works through the same S3 API.

## Commands

| Command | Description |
|---------|-------------|
| `npm ci` | Install dependencies |
| `npm run dev` | Run Next.js dev server |
| `npm test` | Run vitest tests |
| `npm run build` | Production build |
| `mise run verify` | Sensors: no-MinIO guard, doc budgets, shellcheck, typecheck, tests |
| `mise run storage-up` | Start RustFS alone (S3 :9000, console :9001) |
| `mise run storage-provision` | Create buckets and the scoped service user |
| `docker compose up --build -d` | Full stack in Docker: web, agent, RustFS (the model server stays on the host) |
| `ollama pull qwen2.5vl:7b` | Pull the model for the `ollama` provider; LM Studio loads models from its UI |
| `./scripts/dev.sh` / `.\scripts\dev.ps1` | Start the whole stack in Docker and pull the vision model on first run (POSIX & WSL2 / Windows PowerShell) |

## Project Structure

- `app/` — Next.js App Router pages and API routes
- `lib/` — server modules: `storage.ts` (S3 client), `analysis.ts` (agent HTTP client), `crowd.ts` (types, validation, prompt pattern), `reset-token.ts` (HMAC retry tokens)
- `agent/` — Google ADK agent (`src/smart_crowd_counter/`), FastAPI service exposing `POST /analyze` and `GET /health`
- `mise.toml` — tools, environment and the task contract for the local stack
- `scripts/` — `dev.sh` (WSL2/Linux/macOS) and `dev.ps1` (Windows PowerShell) wrappers that start the compose stack and pull the model, plus `scripts/harness/` sensor bodies
- `skills/harness/` — agent-only build discipline: phases, sensors, commit rules, storage reference
- `.harness/phases.toml` — append-only phase ledger, written only by `mise run phase`
- `components/` — React UI components
- `__tests__/` — vitest suites for API routes and lib modules

## Conventions

- Configuration comes from plain environment variables (see `.env.example`); the app never reads credential files.
- Photos live in the `snaps` bucket; analysis results are cached as JSON in the `analysis` bucket keyed by photo path.
- GPS is stored as S3 object metadata at upload time, so any S3-compatible store keeps the map working.
- The ADK agent reaches the host model through LiteLLM. `LLM_PROVIDER` selects `lmstudio` (OpenAI API on :1234, `lm_studio/<model>`) or `ollama` (:11434, `ollama_chat/<model>`), and `AGENT_MODEL` is the model id inside that runtime, so the two providers use different id formats.
- Storage code must only use the S3 API, so RustFS, MinIO and AWS remain interchangeable. The `minio` client packages (npm, PyPI) are Apache-2.0 and stay until an optional SDK swap.
- In docker compose, `storage-init` creates the `snaps`/`analysis` buckets with the AWS CLI and the app runs on the root credentials so a bare `docker compose up` works. For a scoped user, run `mise run storage-iam` and set `S3_APP_USER`/`S3_APP_SECRET`: the AWS CLI cannot create RustFS users, that lives on the RustFS admin API.

## Notes

- `next.config.mjs` pins `turbopack.root` and `outputFileTracingRoot` to the app directory; do not remove these pins when changing config.
- Local vision models are rough at crowd counting; keep the "estimates, not attendance records" framing in user-facing copy.

## Build discipline

Write code through the harness skill: **`skills/harness/SKILL.md`**. It holds the phase list, the sensor contract, the commit shape and the ledger rules. Read it before changing anything: the skill is the guide, `mise run verify` is the sensor, `.harness/phases.toml` is the record of what actually landed.

Three things worth stating twice:

- Phases are gated. Phase B starts only after the user approves the A → B transition.
- `mise run verify` defines done. Container, IAM and inference checks are never assumed green; they are reported as "not run".
- The demo is for humans: `mise run storage-up`, `storage-provision`, `web-dev`, `agent-dev`, plus the README. Users never need the harness skill.
