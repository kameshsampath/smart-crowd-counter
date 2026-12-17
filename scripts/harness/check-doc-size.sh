#!/usr/bin/env bash
# Sensor: every tracked markdown file has a line budget, and knows it.
# Budgets live where the file is read: tight for what enters a context window,
# generous for what a human reads. Nothing may be unclassified.
set -eo pipefail

# Tracked and untracked-but-not-ignored markdown: no find, no globbing surprises.
list=$(git ls-files --cached --others --exclude-standard -- '*.md' 2>/dev/null || true)

budget() {
  case "$1" in
    */SKILL.md)                  echo 150 "loaded whole, every session" ;;
    skills/*)                    echo 300 "loaded on demand" ;;
    AGENTS.md)                   echo 120 "always in context" ;;
    README.md)                   echo 340 "the shop window; quickstart stays, essays move to docs/" ;;
    docs/*)                      echo 320 "long-form rationale; one subject per page" ;;
    data/README.md|agent/README.md) echo 160 "a component's own note, not a manual" ;;
    semantic/schema/README.md)   echo 80 "provenance note beside a vendored file" ;;
    agent/vendor/README.md)      echo 80 "provenance note beside a vendored file" ;;
    agent/prompts/*)             echo 120 "sent as bytes to the model; every line is tokens" ;;
    *)                           echo "" "" ;;
  esac
}

fail=0
while IFS= read -r f; do
  [ -n "$f" ] || continue
  read -r limit why <<< "$(budget "$f")"
  n=$(wc -l < "$f")
  if [ -z "$limit" ]; then
    echo "$f: $n lines, no class. Add a pattern and a limit to budget() in $0." >&2
    fail=1
  elif [ "$n" -gt "$limit" ]; then
    echo "$f: $n lines > $limit ($why). Split it, or move detail into docs/." >&2
    fail=1
  fi
done <<< "$list"

[ "$fail" -eq 0 ] && echo "OK: every markdown file is classified and within budget"
exit "$fail"
