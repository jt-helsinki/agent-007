#!/usr/bin/env bash
# Run the repository's configured checks and print ONE line per step. A failing step also prints only the
# tail of its log (full logs stay in temp/logs/), so a build does not pour thousands of lines into the
# conversation. Writes temp/check-last.md, which evidence comments, commit bodies and review packets reuse.
#
#   scripts/check.sh                 all configured steps
#   scripts/check.sh --only lint,build
#   scripts/check.sh --tail 40       lines of a failing log to show (default 25)
#
# Steps, in order, when present in package.json: check (alone, if it exists), check:test-chain (every workspace with a
# test script is in the root test chain), check:mutation-config (offline, <1 s: the StrykerJS configs load and validate against Stryker's schema; the mutation
# run itself is manual, docs/mutation-testing.md), check:ops-docs (offline: links, files, pnpm scripts and variables named in docs/operations exist), typecheck, lint, test, build, licenses:check (licence inventory: fails on a
# denied licence or when docs/licenses.md is stale; prints the denied count; writes nothing), check:stack (offline Docker
# stack invariants), test:stack-init (stack-init.sh test), test:backup (backup/restore/upgrade script tests, no Docker daemon), test:drop-test-db (drop-test-db.sh argument validation, offline).
# Exit: 0 all passed, 1 a step failed, 3 nothing is configured (never reported as a pass).
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
only=""; tail_n=25
while [[ $# -gt 0 ]]; do
  case "$1" in
    --only) only="$2"; shift 2 ;;
    --tail) tail_n="$2"; shift 2 ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
done
[[ -f package.json ]] || { echo "NO package.json: no checks configured" >&2; exit 3; }

pm=npm
if [[ -f pnpm-lock.yaml ]] && command -v pnpm >/dev/null 2>&1; then pm=pnpm; fi

scripts=$(python3 -c 'import json;print(" ".join(json.load(open("package.json")).get("scripts",{})))')
has() { [[ " $scripts " == *" $1 "* ]]; }

steps=()
if has check; then steps=(check); else
  for s in check:test-chain check:mutation-config check:ops-docs typecheck lint test build licenses:check check:stack test:stack-init test:backup test:railway-deploy test:drop-test-db test:prod-preflight; do has "$s" && steps+=("$s"); done
fi
if [[ -n "$only" ]]; then
  filtered=(); for s in "${steps[@]:-}"; do [[ ",$only," == *",$s,"* ]] && filtered+=("$s"); done
  steps=("${filtered[@]:-}")
fi
if [[ ${#steps[@]} -eq 0 || -z "${steps[0]:-}" ]]; then
  echo "NO CHECKS CONFIGURED in package.json (looked for check, typecheck, lint, test, build). This is not a pass." >&2
  exit 3
fi

mkdir -p temp/logs
sha=$(git rev-parse --short HEAD 2>/dev/null || echo "?")
dirty=""; [[ -n "$(git status --short 2>/dev/null)" ]] && dirty=" + uncommitted changes"
summary="Commit \`$sha\`$dirty, $(date -u '+%Y-%m-%d %H:%M UTC'), runner \`$pm\`:"$'\n'
failed=0
for s in "${steps[@]}"; do
  log="temp/logs/${s//:/-}.log"
  start=$SECONDS
  CI=1 "$pm" run "$s" >"$log" 2>&1; code=$?
  secs=$((SECONDS - start))
  if [[ $code -eq 0 ]]; then
    counts=""
    if [[ "$s" == test ]]; then
      # Test and skip counts (vitest "Tests  N passed | M skipped", node:test "ℹ pass/fail/skipped N"): a skip is never a silent pass.
      counts="$( { grep -E '^ +Tests +[0-9]' "$log" | sed -E 's/^ +//; s/ +/ /g'; grep -E '^ℹ (pass|fail|skipped) ' "$log" | sed -E 's/^ℹ //; s/ +/ /g'; } | paste -sd ';' - | sed 's/;/; /g')"
    fi
    # Shell test suites print one summary line (`<suite>: all N passed`); show it like the test counts.
    [[ "$s" == test:backup ]] && counts="$(grep -E '^backup: ' "$log" | tail -1 | sed 's/^backup: //')"
    [[ "$s" == test:drop-test-db ]] && counts="$(grep -E '^drop-test-db: ' "$log" | tail -1 | sed 's/^drop-test-db: //')"
    extra=""; [[ "$s" == licenses:check ]] && extra="  $(grep -oE 'denied: [0-9]+' "$log" | head -1)"
    echo "PASS  $s  (${secs}s)${counts:+  [$counts]}$extra"
    summary+="- PASS \`$pm run $s\` (exit 0, ${secs}s)${counts:+ - $counts}"$'\n'
  else
    failed=1
    fcounts=""; [[ "$s" == test:backup ]] && fcounts="  [$(grep -E '^backup: ' "$log" | tail -1 | sed 's/^backup: //')]"
    echo "FAIL  $s  (exit $code, ${secs}s)${fcounts}  full log: $log"
    tail -n "$tail_n" "$log" | sed 's/^/    | /'
    summary+="- FAIL \`$pm run $s\` (exit $code, ${secs}s)"$'\n'
  fi
done
printf '%s' "$summary" > temp/check-last.md
exit $failed
