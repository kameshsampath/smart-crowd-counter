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

# 3. Start Ollama alone so the vision model can be pulled before the agent needs
# it. The model lives in the ollama-models volume, not in the image.
docker compose up -d ollama

if docker compose exec -T ollama ollama list | awk 'NR>1 {print $1}' | grep -qx "$AGENT_MODEL"; then
  echo "[dev] Model $AGENT_MODEL already pulled"
else
  echo "[dev] Pulling $AGENT_MODEL into the ollama container (several GB, first run only)..."
  docker compose exec -T ollama ollama pull "$AGENT_MODEL"
fi

# 4. Bring up the rest. compose waits for the RustFS healthcheck and for
# storage-init to create the buckets before starting the agent and the web app.
echo "[dev] Starting the stack: web http://localhost:3000, agent :8000, RustFS :9000 (console :9001)"
echo "[dev] Ctrl+C stops the containers; data stays in the rustfs-data and ollama-models volumes."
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
