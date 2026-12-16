#!/usr/bin/env bash
# Sensor: the vision prompt still names every key the parsers read, and prints the
# version the agent will report. A prompt edit that drops a key fails here, in
# `mise run verify`, instead of at runtime where a local model answers with JSON that
# nothing can parse.
set -eo pipefail

prompt="${PROMPT_FILE:-agent/prompts/crowd-v1.md}"
if [ ! -f "$prompt" ]; then
  echo "$prompt is missing: the agent reads it at startup and will not serve." >&2
  exit 1
fi

# agent/src/smart_crowd_counter/main.py valid_counts() and lib/crowd.ts
# normalizeAnalysis() both read exactly these four keys.
fail=0
for key in total_attendees raised_hands percentage_with_hands_up caption; do
  if ! grep -qF -- "$key" "$prompt"; then
    echo "$prompt: no '$key'. Both parsers read it: add the key back, or change them in the same commit." >&2
    fail=1
  fi
done
if [ "$fail" -ne 0 ]; then
  exit 1
fi

# The agent hashes the file's bytes, so hash the same bytes here.
version=$(shasum -a 256 "$prompt" | cut -c1-12)
echo "OK: $prompt names all four parser keys (prompt version $version)"
