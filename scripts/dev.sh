#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

# 1. Defaults come from .env.example, the file the README tells users to copy to
# .env for overrides. docker compose reads .env itself, so the launcher and the
# stack agree on every value, and no default is written twice. The two files are
# concatenated into one temporary file because bash 3.2 (macOS /bin/bash) drops
# the assignments from `source <(...)`.
ENV_TMP="$(mktemp)"
trap 'rm -f "$ENV_TMP"' EXIT
tr -d '\r' < .env.example > "$ENV_TMP"
if [[ -f .env ]]; then
  tr -d '\r' < .env >> "$ENV_TMP"
fi
set -a
# shellcheck disable=SC1090  # generated at run time from .env.example and .env
source "$ENV_TMP"
set +a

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
case "${LLM_PROVIDER:-}" in
  ollama)
    LLM_URL="${OLLAMA_BASE_URL:-}"
    LLM_LIST="$LLM_URL/api/tags"
    LLM_KEY="name"
    LLM_HINT="Start Ollama (https://ollama.com/download), then: ollama pull $AGENT_MODEL"
    ;;
  lmstudio)
    LLM_URL="${LMSTUDIO_BASE_URL:-}"
    LLM_LIST="$LLM_URL/models"
    LLM_KEY="id"
    LLM_HINT="Start LM Studio, then: lms get $AGENT_MODEL (downloads it) and lms server start"
    ;;
  *)
    echo "[dev] LLM_PROVIDER must be 'ollama' or 'lmstudio'; .env.example holds the defaults, got '${LLM_PROVIDER:-}'." >&2
    exit 1
    ;;
esac

if [[ -z "$LLM_URL" ]]; then
  echo "[dev] The ${LLM_PROVIDER} base URL is empty; .env.example sets OLLAMA_BASE_URL and LMSTUDIO_BASE_URL." >&2
  exit 1
fi

if [[ -z "${AGENT_MODEL:-}" ]]; then
  echo "[dev] AGENT_MODEL is empty; .env.example sets the model id for each provider." >&2
  exit 1
fi

LLM_BODY="$(curl -fsS --max-time 3 "$LLM_LIST" 2>/dev/null || true)"
# A herestring, not a pipe: under `set -o pipefail` the exit status of `grep -q` in a
# pipeline races with the writer and can report a false miss.
if grep -qF "$AGENT_MODEL" <<<"$LLM_BODY"; then
  echo "[dev] $LLM_PROVIDER at $LLM_URL has $AGENT_MODEL"
else
  echo "[dev] $LLM_PROVIDER is not reachable at $LLM_URL, or it has no model '$AGENT_MODEL'." >&2
  echo "[dev]   $LLM_HINT" >&2
  # LM Studio reports its own folder names, which need not match the catalog id.
  # grep finds nothing when the server is down; that must not trip `set -e`.
  REPORTED="$(printf '%s' "$LLM_BODY" \
    | grep -oE "\"$LLM_KEY\"[[:space:]]*:[[:space:]]*\"[^\"]+\"" \
    | sed -e 's/^[^:]*:[[:space:]]*"//' -e 's/"$//' \
    | awk 'NR>1 {printf ", "} {printf "%s", $0}' || true)"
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
