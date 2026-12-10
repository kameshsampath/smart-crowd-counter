# Smart Crowd Counter

A local, self-contained AI app: Next.js frontend/API, MinIO AIStor (Free tier, single-node) object storage, a Google ADK Python agent, and Ollama for local inference. No cloud account required; any S3-compatible store works via the same S3 API.

## Commands

| Command | Description |
|---------|-------------|
| `npm ci` | Install dependencies |
| `npm run dev` | Run Next.js dev server |
| `npm test` | Run vitest tests |
| `npm run build` | Production build |
| `docker compose up --build -d` | Full stack: web, agent, AIStor, Ollama (requires `./minio.license`) |
| `docker compose exec ollama ollama pull qwen2.5vl:7b` | Pull the default vision model |
| `.\scripts\dev.ps1` / `./scripts/dev.sh` | Run full stack locally without Docker (Windows PowerShell / WSL2 & POSIX) |

## Project Structure

- `app/` — Next.js App Router pages and API routes
- `lib/` — server modules: `storage.ts` (MinIO S3 client), `analysis.ts` (agent HTTP client), `crowd.ts` (types, validation, prompt pattern), `reset-token.ts` (HMAC retry tokens)
- `agent/` — Google ADK agent (`src/smart_crowd_counter/`), FastAPI service exposing `POST /analyze` and `GET /health`
- `docker/mc.Dockerfile` — builds the `mc` client image used by the `aistor-init` compose job
- `scripts/` — `dev.ps1` (Windows PowerShell) and `dev.sh` (WSL2/Linux/macOS) one-command local stack launchers
- `components/` — React UI components
- `__tests__/` — vitest suites for API routes and lib modules

## Conventions

- Configuration comes from plain environment variables (see `.env.example`); the app never reads credential files.
- Photos live in the `snaps` bucket; analysis results are cached as JSON in the `analysis` bucket keyed by photo path.
- GPS is stored as MinIO object metadata at upload time — no sidecar database.
- The ADK agent talks to Ollama via LiteLLM (`ollama_chat/<model>`); the model is set by `AGENT_MODEL`.
- Storage code must only use the S3 API so community MinIO and AIStor are interchangeable.
- In docker compose, `aistor-init` provisions the `snaps`/`analysis` buckets and a scoped service user; the web app authenticates with `S3_APP_USER`/`S3_APP_SECRET`, never the root credentials.

## Notes

- `next.config.mjs` pins `turbopack.root` and `outputFileTracingRoot` to the app directory; do not remove these pins when changing config.
- Local vision models are rough at crowd counting; keep the "estimates, not attendance records" framing in user-facing copy.

## Build discipline

Write code through the harness skill: **`skills/harness/SKILL.md`**. It holds the phase list, the sensor contract, the commit shape and the ledger rules. Read it before changing anything: the skill is the guide, `mise run verify` is the sensor, `.harness/phases.toml` is the record of what actually landed.

Three things worth stating twice:

- Phases are gated. Phase B starts only after the user approves the A → B transition.
- `mise run verify` defines done. Container, IAM and inference checks are never assumed green; they are reported as "not run".
- The demo is for humans: `mise run storage-up`, `storage-provision`, `web-dev`, `agent-dev`, plus the README. Users never need the harness skill.
