#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

# Pinned to the image tag in docker-compose.yml and mise.toml.
RUSTFS_VERSION="1.0.7"

# This launcher owns the local stack, so the endpoint is fixed: anything else
# (health probe, AWS CLI, the IAM task) would talk to a different store.
S3_ENDPOINT="localhost:9000"
S3_URL="http://$S3_ENDPOINT"

# 1. Load .env (creating from .env.example if needed)
if [[ ! -f .env ]]; then
  cp .env.example .env
  echo "[dev] Created .env from .env.example"
fi
set -a
# shellcheck disable=SC1091
# shellcheck disable=SC1090  # .env is loaded through tr to strip CRLF
source <(tr -d '\r' < .env)
set +a

# RUSTFS_ACCESS_KEY is what mise.toml [env] and the server itself read; S3_* is
# the app's name for the same pair. Keep them aligned so the IAM task signs with
# the credentials this server was started with.
ROOT_USER="${RUSTFS_ACCESS_KEY:-${S3_ACCESS_KEY:-rustfsadmin}}"
ROOT_PASSWORD="${RUSTFS_SECRET_KEY:-${S3_SECRET_KEY:-rustfsadmin}}"
APP_USER="${S3_APP_USER:-crowd-counter}"
APP_SECRET="${S3_APP_SECRET:-crowd-counter-dev-secret}"
PHOTOS_BUCKET="${S3_PHOTOS_BUCKET:-snaps}"
RESULTS_BUCKET="${S3_RESULTS_BUCKET:-analysis}"
AGENT_MODEL="${AGENT_MODEL:-qwen2.5vl:7b}"
OLLAMA_BASE_URL="${OLLAMA_BASE_URL:-http://localhost:11434}"

# 2. Ensure the RustFS binary is available (Apache-2.0, no license file)
OS="$(uname -s | tr '[:upper:]' '[:lower:]')"
case "${OS}-$(uname -m)" in
  linux-x86_64)              RUSTFS_ASSET="rustfs-linux-x86_64-musl-v${RUSTFS_VERSION}.zip" ;;
  linux-aarch64|linux-arm64) RUSTFS_ASSET="rustfs-linux-aarch64-musl-v${RUSTFS_VERSION}.zip" ;;
  darwin-arm64)              RUSTFS_ASSET="rustfs-macos-aarch64-v${RUSTFS_VERSION}.zip" ;;
  *)
    echo "[dev] RustFS publishes no binary for ${OS}-$(uname -m)." >&2
    echo "[dev] Use the container instead: 'mise run storage-up' (S3 :9000, console :9001)." >&2
    exit 1
    ;;
esac

BIN_DIR="$REPO_ROOT/.bin"
mkdir -p "$BIN_DIR"
export PATH="$BIN_DIR:$PATH"

if ! command -v rustfs >/dev/null 2>&1; then
  if ! command -v unzip >/dev/null 2>&1; then
    echo "[dev] 'unzip' is required to unpack the RustFS release archive." >&2
    exit 1
  fi
  echo "[dev] Downloading RustFS $RUSTFS_VERSION ($RUSTFS_ASSET)..."
  curl -fsSL "https://github.com/rustfs/rustfs/releases/download/$RUSTFS_VERSION/$RUSTFS_ASSET" \
    -o "$BIN_DIR/rustfs.zip"
  unzip -o -j "$BIN_DIR/rustfs.zip" rustfs -d "$BIN_DIR" >/dev/null
  rm -f "$BIN_DIR/rustfs.zip"
  chmod +x "$BIN_DIR/rustfs"
fi

RUSTFS_PID=""
AGENT_PID=""
cleanup() {
  echo ""
  echo "[dev] Stopping background services..."
  [[ -n "$AGENT_PID" ]] && kill "$AGENT_PID" 2>/dev/null || true
  [[ -n "$RUSTFS_PID" ]] && kill "$RUSTFS_PID" 2>/dev/null || true
}
trap cleanup INT TERM EXIT

# 3. Start RustFS
export RUSTFS_ACCESS_KEY="$ROOT_USER"
export RUSTFS_SECRET_KEY="$ROOT_PASSWORD"
export RUSTFS_VOLUMES="$REPO_ROOT/.rustfs-data"
export RUSTFS_ADDRESS=":9000"
export RUSTFS_CONSOLE_ENABLE="true"
export RUSTFS_CONSOLE_ADDRESS=":9001"
echo "[dev] Starting RustFS on :9000 (console :9001)..."
rustfs &
RUSTFS_PID=$!

# 4. Wait for readiness. /health/ready returns 503 until storage is usable.
ready=0
for _ in $(seq 1 60); do
  if curl -fsS "$S3_URL/health/ready" >/dev/null 2>&1; then
    ready=1
    break
  fi
  if ! kill -0 "$RUSTFS_PID" 2>/dev/null; then
    echo "[dev] RustFS exited during startup. Is :9000 already taken (a storage container?)?" >&2
    exit 1
  fi
  sleep 1
done
if [[ "$ready" -ne 1 ]]; then
  echo "[dev] RustFS did not report ready at $S3_URL/health/ready after 60s." >&2
  exit 1
fi

# 5. Create the buckets with the AWS CLI. RustFS needs path-style addressing and
# the flexible checksums turned off, exactly as storage-init does.
if ! command -v aws >/dev/null 2>&1; then
  echo "[dev] The AWS CLI is required to create buckets: 'mise install awscli'." >&2
  exit 1
fi
# A profile inherited from the user's shell wins over these variables and may not
# exist, while pointing the CLI at real AWS if it does.
unset AWS_PROFILE AWS_DEFAULT_PROFILE
export AWS_ACCESS_KEY_ID="$ROOT_USER"
export AWS_SECRET_ACCESS_KEY="$ROOT_PASSWORD"
export AWS_ENDPOINT_URL="$S3_URL"
export AWS_REGION="us-east-1"
export AWS_DEFAULT_REGION="us-east-1"
export AWS_EC2_METADATA_DISABLED="true"
export AWS_REQUEST_CHECKSUM_CALCULATION="when_required"
export AWS_RESPONSE_CHECKSUM_VALIDATION="when_required"

for bucket in "$PHOTOS_BUCKET" "$RESULTS_BUCKET"; do
  if aws s3api head-bucket --bucket "$bucket" >/dev/null 2>&1; then
    echo "[dev] Bucket $bucket already exists"
  else
    aws s3api create-bucket --bucket "$bucket" >/dev/null
    echo "[dev] Created bucket $bucket"
  fi
done

# 6. Scoped service user. RustFS IAM lives on its own admin API, which the AWS
# CLI cannot reach, so this delegates to the single shared implementation. That
# task reads RUSTFS_ACCESS_KEY / RUSTFS_SECRET_KEY from mise.toml [env], which is
# why this script uses the same names above.
APP_USER_READY=0
if command -v mise >/dev/null 2>&1; then
  echo "[dev] Provisioning the scoped service user ($APP_USER) via 'mise run storage-iam'..."
  if mise run storage-iam; then
    APP_USER_READY=1
  else
    echo "[dev] 'mise run storage-iam' failed; falling back to root credentials." >&2
  fi
else
  echo "[dev] mise not found: run 'mise run storage-iam' to create $APP_USER." >&2
fi

# 7. Low-RAM Ollama defaults & S3 settings for both agent and web app
export OLLAMA_MAX_LOADED_MODELS="${OLLAMA_MAX_LOADED_MODELS:-1}"
export OLLAMA_KEEP_ALIVE="${OLLAMA_KEEP_ALIVE:-2m}"
export OLLAMA_BASE_URL
export OLLAMA_API_BASE="$OLLAMA_BASE_URL"
export AGENT_MODEL
export S3_ENDPOINT
export S3_USE_TLS="false"
if [[ "$APP_USER_READY" -eq 1 ]]; then
  export S3_ACCESS_KEY="$APP_USER"
  export S3_SECRET_KEY="$APP_SECRET"
else
  export S3_ACCESS_KEY="$ROOT_USER"
  export S3_SECRET_KEY="$ROOT_PASSWORD"
  echo "[dev] Using the root storage credentials for the agent and web app." >&2
fi

echo "[dev] Syncing and starting Google ADK agent ($AGENT_MODEL) on :8000..."
(
  cd "$REPO_ROOT/agent"
  uv sync
  exec uv run smart-crowd-counter-agent
) &
AGENT_PID=$!

# 8. Start Next.js web app
if [[ ! -d node_modules ]]; then
  echo "[dev] Installing npm dependencies..."
  npm ci
fi

echo "[dev] Starting Next.js on http://localhost:3000 (Ctrl+C to stop all services)..."
npm run dev
