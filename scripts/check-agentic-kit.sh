#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
failed=0
for f in .claude/workflows/WORKFLOW_POLICY.md CLAUDE.md scripts/board.sh scripts/tracker.py scripts/gitflow.sh scripts/check.sh scripts/stack-init.sh scripts/stack-down.sh scripts/prod-preflight.sh scripts/check-compose.sh scripts/test-stack-init.sh scripts/stack-smoke.sh; do
  if [[ ! -f "$f" ]]; then echo "MISSING $f"; failed=1; fi
done
for f in .claude/skills/*/SKILL.md .claude/agents/*.md; do
  [[ -e "$f" ]] || continue
  name="$(basename "$(dirname "$f")")"
  if [[ "$f" == .claude/agents/* ]]; then name="$(basename "$f" .md)"; fi
  # The upstream Impeccable skill and its agents keep their upstream names (impeccable is not in skills-lock.json).
  if [[ "$name" == impeccable || "$name" == impeccable-* ]]; then continue; fi
  # Third-party skills keep their upstream names; they are listed in skills-lock.json.
  if [[ "$f" == .claude/skills/* ]] && grep -q "^    \"$name\": {" skills-lock.json 2>/dev/null; then continue; fi
  if [[ "$name" != x-* ]]; then echo "UNPREFIXED: $f"; failed=1; fi
  if ! grep -q '^name: ' "$f"; then echo "MISSING NAME: $f"; failed=1; fi
  if ! grep -q "^name: $name$" "$f"; then echo "NAME MISMATCH: $f"; failed=1; fi
done
if [[ "$failed" -ne 0 ]]; then exit 1; fi
echo "Agentic kit structure OK. This does not verify project code, Claude runtime, or installed Impeccable."
