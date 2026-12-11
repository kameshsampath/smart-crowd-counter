#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

# 1. Load .env (creating from .env.example if needed). docker compose reads this
# same file, so the launcher and the stack agree on every value.
if [[ ! -f .env ]]; then
  cp .env.example .env
  echo "[dev] Created .env from .env.example"
fi
set -a
# shellcheck disable=SC1091
# shellcheck disable=SC1090  # .env is loaded through tr to strip CRLF
source <(tr -d '\r' < .env)
set +a

AGENT_MODEL="${AGENT_MODEL:-qwen2.5vl:7b}"

# 2. Every service runs in Docker; check for it before touching anything else.
if ! command -v docker >/dev/null 2>&1; then
  echo "[dev] Docker is required: https://docs.docker.com/engine/install/" >&2
  exit 1
fi
if ! docker compose version >/dev/null 2>&1; then
  echo "[dev] The Docker Compose v2 plugin is required ('docker compose', not 'docker-compose')." >&2
  exit 1
fi

# 3. Ollama runs on the host, not in compose: containers get no GPU on macOS and
# need device reservations elsewhere, and the model has to fit inside the Docker
# VM. Warn rather than fail, so storage and the UI still come up.
if curl -fsS --max-time 3 "http://localhost:11434/api/tags" 2>/dev/null | grep -q "\"$AGENT_MODEL\""; then
  echo "[dev] Host Ollama has $AGENT_MODEL"
else
  echo "[dev] Host Ollama on :11434 is not reachable, or $AGENT_MODEL is not pulled." >&2
  echo "[dev]   Start Ollama (https://ollama.com/download), then: ollama pull $AGENT_MODEL" >&2
  echo "[dev]   Analysis fails until then; the rest of the stack still runs." >&2
fi

# 4. Bring up the rest. compose waits for the RustFS healthcheck and for
# storage-init to create the buckets before starting the agent and the web app.
echo "[dev] Starting the stack: web http://localhost:3000, agent :8000, RustFS :9000 (console :9001)"
echo "[dev] Ctrl+C stops the containers; data stays in the rustfs-data volume."
status=0
docker compose up --build || status=$?

# 130 is Ctrl+C, the normal way to stop this launcher.
if [[ "$status" -ne 0 && "$status" -ne 130 ]]; then
  echo "[dev] 'docker compose up' failed; see the container logs above." >&2
  exit "$status"
fi

echo ""
echo "[dev] Containers stopped. 'docker compose down' removes them; both volumes stay."
echo "[dev] Scoped storage user: 'mise run storage-iam', then set S3_APP_USER/S3_APP_SECRET."
