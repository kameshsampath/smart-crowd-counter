#!/usr/bin/env bash
# ~/.git-template/hooks/pre-commit
# Global git pre-commit hook
#
# 1. Scans staged changes for accidental credential exposure.
# 2. Ensures an Apache License 2.0 (LICENSE) exists on initial repository commit.

set -eo pipefail

# ── 1. Security Scan: Prevent Accidental Secret Exposure ───────────────────────

# Scan only newly added/modified lines in staged files
DIFF_CONTENT=$(git diff --cached --unified=0 2>/dev/null || true)

if [[ -n "$DIFF_CONTENT" ]]; then
  # Extract only added lines (starts with '+', not '+++')
  ADDED_LINES=$(echo "$DIFF_CONTENT" | grep -E '^\+[^+]' || true)

  if [[ -n "$ADDED_LINES" ]]; then
    SECRET_DETECTED=false
    SECRET_REASON=""

    # A. Private Keys
    if grep -Eq <<< "$ADDED_LINES" -- '-----BEGIN ([A-Z0-9_-]+ )?PRIVATE KEY-----'; then
      SECRET_DETECTED=true
      SECRET_REASON="Private Key block detected (e.g. RSA, OPENSSH, PGP)"
    # B. AWS Access Keys
    elif grep -Eq <<< "$ADDED_LINES" '\bAKIA[0-9A-Z]{16}\b'; then
      SECRET_DETECTED=true
      SECRET_REASON="AWS Access Key ID detected (AKIA...)"
    # C. GitHub Personal Access Tokens
    elif grep -Eq <<< "$ADDED_LINES" '\b(ghp_[0-9a-zA-Z]{36}|github_pat_[0-9a-zA-Z_]{82})\b'; then
      SECRET_DETECTED=true
      SECRET_REASON="GitHub Personal Access Token detected"
    # D. GitLab Personal Access Tokens
    elif grep -Eq <<< "$ADDED_LINES" '\bglpat-[0-9a-zA-Z\-]{20,}\b'; then
      SECRET_DETECTED=true
      SECRET_REASON="GitLab Personal Access Token detected"
    # E. Slack Tokens
    elif grep -Eq <<< "$ADDED_LINES" '\bxox[baprs]-[0-9a-zA-Z]{10,}\b'; then
      SECRET_DETECTED=true
      SECRET_REASON="Slack Token detected"
    # F. High-Risk API Secret Keys (OpenAI, Anthropic)
    elif grep -Eq <<< "$ADDED_LINES" '\b(sk-[a-zA-Z0-9]{32,}|sk-ant-[a-zA-Z0-9]{32,})\b'; then
      SECRET_DETECTED=true
      SECRET_REASON="AI Service API Key detected (sk-...)"
    fi

    if $SECRET_DETECTED; then
      echo "" >&2
      echo "🔒 [SECURITY ALERT: POTENTIAL CREDENTIAL LEAK DETECTED]" >&2
      echo "   Reason: $SECRET_REASON" >&2
      echo "" >&2
      echo "Git has blocked this commit to protect against accidental credential exposure." >&2
      echo "Please unstage or remove the sensitive credentials before committing." >&2
      echo "" >&2
      echo "If this is intentional mock data or a false positive, bypass with:" >&2
      echo "   git commit --no-verify" >&2
      echo "" >&2
      exit 1
    fi
  fi
fi

# ── 2. License Check: Auto-create ASLv2 on Initial Commit ──────────────────────

# Only run on the very first commit of a repository (empty HEAD / root commit).
if ! git rev-parse --verify HEAD >/dev/null 2>&1; then
  WORK_TREE="$(git rev-parse --show-toplevel 2>/dev/null || true)"
  GIT_DIR="$(git rev-parse --git-dir 2>/dev/null || true)"

  if [[ -n "$WORK_TREE" && -d "$WORK_TREE" ]]; then
    has_license=false
    for lic in "LICENSE" "LICENSE.md" "LICENSE.txt" "LICENCE" "LICENCE.md" "COPYING"; do
      if [[ -f "$WORK_TREE/$lic" ]]; then
        has_license=true
        break
      fi
    done

    if ! $has_license; then
      ASL_SOURCE=""
      if [[ -f "$GIT_DIR/licenses/LICENSE-ASLv2" ]]; then
        ASL_SOURCE="$GIT_DIR/licenses/LICENSE-ASLv2"
      elif [[ -f "$HOME/.git-template/licenses/LICENSE-ASLv2" ]]; then
        ASL_SOURCE="$HOME/.git-template/licenses/LICENSE-ASLv2"
      fi

      if [[ -n "$ASL_SOURCE" ]]; then
        echo "==> [pre-commit] No license detected. Adding default Apache License 2.0 (LICENSE)..."
        cp "$ASL_SOURCE" "$WORK_TREE/LICENSE"
        git add "$WORK_TREE/LICENSE"
      fi
    fi
  fi
fi

exit 0
