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

# 3. The vision model runs on the host, not in compose: containers get no GPU on
# macOS and need device reservations elsewhere, and the model has to fit inside
# the Docker VM. Warn rather than fail, so storage and the UI still come up.
LLM_PROVIDER="${LLM_PROVIDER:-lmstudio}"
AGENT_MODEL="${AGENT_MODEL:-}"
case "$LLM_PROVIDER" in
  lmstudio)
    LLM_URL="${LMSTUDIO_BASE_URL:-http://localhost:1234/v1}"
    LLM_LIST="$LLM_URL/models"
    LLM_KEY="id"
    AGENT_MODEL="${AGENT_MODEL:-qwen/qwen2.5-vl-7b}"
    LLM_HINT="Start LM Studio, load a vision model, then set AGENT_MODEL to the id it lists below."
    ;;
  ollama)
    LLM_URL="${OLLAMA_BASE_URL:-http://localhost:11434}"
    LLM_LIST="$LLM_URL/api/tags"
    LLM_KEY="name"
    AGENT_MODEL="${AGENT_MODEL:-qwen2.5vl:7b}"
    LLM_HINT="Start Ollama (https://ollama.com/download), then: ollama pull $AGENT_MODEL"
    ;;
  *)
    echo "[dev] LLM_PROVIDER must be 'lmstudio' or 'ollama', got '$LLM_PROVIDER'." >&2
    exit 1
    ;;
esac

LLM_BODY="$(curl -fsS --max-time 3 "$LLM_LIST" 2>/dev/null || true)"
if printf '%s' "$LLM_BODY" | grep -qF "$AGENT_MODEL"; then
  echo "[dev] $LLM_PROVIDER at $LLM_URL has $AGENT_MODEL"
else
  echo "[dev] $LLM_PROVIDER is not reachable at $LLM_URL, or it has no model '$AGENT_MODEL'." >&2
  echo "[dev]   $LLM_HINT" >&2
  # LM Studio reports its own folder names, which need not match the catalog id.
  REPORTED="$(printf '%s' "$LLM_BODY" \
    | grep -oE "\"$LLM_KEY\"[[:space:]]*:[[:space:]]*\"[^\"]+\"" \
    | sed -e 's/^[^:]*:[[:space:]]*"//' -e 's/"$//' \
    | awk 'NR>1 {printf ", "} {printf "%s", $0}')"
  if [[ -n "$REPORTED" ]]; then
    echo "[dev]   It reports: $REPORTED" >&2
  fi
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
