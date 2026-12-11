#!/usr/bin/env bash
# Sensor: storage is S3-generic. No vendor-specific server, CLI, license or SDK
# reference may return to code, config or lockfiles.
#
# The app and the agent use the AWS SDKs (@aws-sdk/client-s3, boto3) against a
# custom endpoint, so any S3-compatible store works. The only places allowed to
# name the retired vendor are the agent-only skills tree (migration history) and
# this script itself.
set -eo pipefail

pattern='minio|aistor|dl\.min\.io'

hits=$(git ls-files \
  | grep -vE '^(skills/|scripts/harness/)' \
  | tr '\n' '\0' \
  | xargs -0 grep -nIiE "$pattern" 2>/dev/null || true)

if [ -n "$hits" ]; then
  echo "Vendor-specific storage references found; the stack is S3-generic (RustFS today):" >&2
  echo "$hits" >&2
  echo "Fix: use the S3 API through @aws-sdk/client-s3 or boto3. See skills/harness/storage-reference.md." >&2
  exit 1
fi
echo "OK: no vendor-specific storage references"
