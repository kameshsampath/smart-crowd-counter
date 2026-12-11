#!/usr/bin/env bash
# Sensor: instruction files stay inside their token budget.
set -eo pipefail

# Tracked and untracked-but-not-ignored skill files: no find, no globbing surprises.
list=$(git ls-files --cached --others --exclude-standard -- 'skills/' 2>/dev/null | grep '\.md$' || true)

fail=0
while IFS= read -r f; do
  [ -n "$f" ] || continue
  case "$f" in
    */SKILL.md) limit=150 ;;
    *)          limit=300 ;;
  esac
  n=$(wc -l < "$f")
  if [ "$n" -gt "$limit" ]; then
    echo "$f: $n lines > $limit. Move detail into a reference file." >&2
    fail=1
  fi
done <<< "$list"

[ "$fail" -eq 0 ] && echo "OK: instruction files within budget"
exit "$fail"
