#!/usr/bin/env bash
# Single writer for .harness/phases.toml (append-only ledger).
# Usage: PHASE_ID=2 PHASE_STATUS=complete PHASE_NOTE="..." mise run phase
set -eo pipefail

id="${PHASE_ID:-}"
status="${PHASE_STATUS:-}"
note="${PHASE_NOTE:-}"

if [ -z "$id" ] || [ -z "$status" ]; then
  echo "usage: PHASE_ID=<id> PHASE_STATUS=<status> [PHASE_NOTE=<note>] mise run phase" >&2
  exit 1
fi
case "$status" in
  in_progress|complete|blocked) ;;
  *) echo "PHASE_STATUS must be in_progress, complete or blocked" >&2; exit 1 ;;
esac

ledger=".harness/phases.toml"
mkdir -p "$(dirname "$ledger")"
[ -f "$ledger" ] || printf '# Phase ledger. Append-only; written only by the mise phase task.\n' > "$ledger"
printf '\n[[phase]]\nid = "%s"\nstatus = "%s"\nat = "%s"\nnote = "%s"\n' \
  "$id" "$status" "$(date -u +%Y-%m-%dT%H:%M:%SZ)" "$( printf "%s" "$note" | tr -d '"')" >> "$ledger"
echo "recorded phase $id -> $status"
