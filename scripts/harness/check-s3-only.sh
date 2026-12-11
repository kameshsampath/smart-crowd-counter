#!/usr/bin/env bash
# Sensor: no MinIO AIStor, mc CLI or license references may return to code/config.
# Documentation may narrate the migration: README, AGENTS.md and the agent-only
# skills/ tree are exempt, as are the Apache-2.0 minio SDK package names.
set -eo pipefail

pattern='aistor|dl\.min\.io|quay\.io/minio|minio\.license|minio server|MINIO_ROOT_|minioadmin'

hits=$(git ls-files \
  | grep -vE '^(README\.md|AGENTS\.md|LICENSE|NOTICE)$' \
  | grep -vE '^(skills/|scripts/harness/)' \
  | grep -vE '(package-lock\.json|uv\.lock)$' \
  | grep -vE '^mise\.toml$' \
  | tr '\n' '\0' \
  | xargs -0 grep -nIiE "$pattern" 2>/dev/null || true)

if [ -n "$hits" ]; then
  echo "MinIO AIStor/CLI/license references found; the stack is RustFS-only:" >&2
  echo "$hits" >&2
  echo "Fix: replace with RustFS equivalents (see skills/harness/storage-reference.md)." >&2
  exit 1
fi
echo "OK: no MinIO server, CLI or license references"
