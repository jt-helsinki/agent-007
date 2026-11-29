#!/usr/bin/env bash
# Git steps of the agent workflows, one call each (policy: Branches, worktrees and pull requests).
# Names, issue numbers and the PR body come from the tracker, so a workflow does not assemble them by hand.
#
#   scripts/gitflow.sh start <ID> [--base B] [--no-status]   cut task/<ID>-<slug> from B (default origin/main), mark In progress
#   scripts/gitflow.sh milestone <P0> [--base B]             cut milestone/P0-<slug>
#   scripts/gitflow.sh worktree <ID> --base <integration>    ../agent-007-worktrees/<ID> on task/<ID>-<slug>, installs deps
#   scripts/gitflow.sh commit <ID> [--body file] -- <paths>  stage ONLY these paths, commit "<ID>: <title>" with checks in the body
#   scripts/gitflow.sh merge <ID>                            --no-ff merge of task/<ID>-<slug> into the current branch, then checks
#   scripts/gitflow.sh pr <ID|P0> [--notes file] [--draft] [--base B] [--skip-checks]
#                                                            checks, push, open the PR with "Closes #n", comment its URL, mark In review
#   scripts/gitflow.sh cleanup <ID>                          remove the worktree and branch after the PR is merged
# GITFLOW_DRY=1 prints the mutating commands instead of running them.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
T=(bash "$ROOT/scripts/board.sh")
DRY="${GITFLOW_DRY:-}"
run() { if [[ "$DRY" == 1 ]]; then echo "DRY $*"; else "$@"; fi; }
die() { echo "$*" >&2; exit 2; }

load_ref() { # sets num id slug title ms
  local line; line=$("${T[@]}" ref "$1")
  IFS='|' read -r num id slug title ms <<<"$line"
}
opt() { # opt <name> <default> args...  -> value after --name, else default
  local name="$1" def="$2"; shift 2
  while [[ $# -gt 0 ]]; do [[ "$1" == "$name" ]] && { echo "$2"; return; }; shift; done
  echo "$def"
}
has_flag() { local f="$1"; shift; for a in "$@"; do [[ "$a" == "$f" ]] && return 0; done; return 1; }

warn_stale_base() {
  local base="$1"
  if [[ "$base" == origin/* ]] && git rev-parse --verify -q main >/dev/null; then
    local ahead; ahead=$(git rev-list --count "$base..main" 2>/dev/null || echo 0)
    if [[ "$ahead" -gt 0 ]]; then
      die "REFUSING: local main has $ahead commit(s) not on $base, so a branch cut from $base would not contain them (and switching could drop tracked files). Push main (needs the user's approval) or pass --base main."
    fi
  fi
  return 0
}

cut_branch() { # branch base
  local branch="$1" base="$2"
  git fetch origin --quiet 2>/dev/null || echo "(fetch failed: working from local refs)"
  echo "Starting git status:"; git status --short | head -20 | sed 's/^/  /'
  warn_stale_base "$base"
  run git switch -c "$branch" "$base"
  run git config "branch.$branch.agent-base" "$(git rev-parse "$base")"
  echo "On $branch (from $base)"
}

cmd="${1:-}"; shift || true
case "$cmd" in
  start)
    load_ref "${1:?task ID}"; shift
    base=$(opt --base origin/main "$@")
    cut_branch "task/$id-$slug" "$base"
    has_flag --no-status "$@" || "${T[@]}" status "$num" in-progress
    ;;
  milestone)
    load_ref "${1:?phase, e.g. P0}"; shift
    base=$(opt --base origin/main "$@")
    cut_branch "milestone/$id-$slug" "$base"
    ;;
  worktree)
    load_ref "${1:?task ID}"; shift
    base=$(opt --base "" "$@"); [[ -n "$base" ]] || die "worktree needs --base <integration branch>"
    wt="$ROOT/../agent-007-worktrees/$id"
    run git worktree add "$wt" -b "task/$id-$slug" "$base"
    run git config "branch.task/$id-$slug.agent-base" "$(git rev-parse "$base")"
    if [[ -f "$wt/pnpm-lock.yaml" && "$DRY" != 1 ]]; then (cd "$wt" && pnpm install --frozen-lockfile); fi
    "${T[@]}" status "$num" in-progress
    echo "Worktree: $(cd "$wt" 2>/dev/null && pwd || echo "$wt")  branch task/$id-$slug"
    tdb="marketplace_test_$(printf '%s' "$id" | tr '[:upper:]' '[:lower:]' | tr -cd 'a-z0-9' | cut -c1-24)"
    echo "Hint: use your own test database in this worktree:  export MARKETPLACE_TEST_DB=$tdb   (drop later: scripts/drop-test-db.sh $tdb)"
    ;;
  commit)
    load_ref "${1:?task ID}"; shift
    body=""; [[ "${1:-}" == "--body" ]] && { body="$2"; shift 2; }
    [[ "${1:-}" == "--" ]] && shift
    [[ $# -gt 0 ]] || die "commit needs explicit paths after --  (never git add -A)"
    br=$(git rev-parse --abbrev-ref HEAD)
    [[ "$br" != main && "$br" != master ]] || die "refusing to commit on $br; run 'start $id' first"
    [[ -z "$(git diff --cached --name-only)" ]] || die "something is already staged; unstage it so only task files are committed"
    run git add -- "$@"
    msg=$(mktemp)
    { echo "$id: $title"; echo
      if [[ -n "$body" ]]; then cat "$body"; else echo "Checks:"; cat temp/check-last.md 2>/dev/null || echo "(not run)"; fi
      echo; echo "Co-Authored-By: Claude Code <noreply@anthropic.com>"; } > "$msg"
    if [[ "$DRY" == 1 ]]; then echo "DRY git commit -F (message below)"; cat "$msg"; else git commit -q -F "$msg"; fi
    rm -f "$msg"
    echo "committed $(git rev-parse --short HEAD) on $br"
    ;;
  merge)
    load_ref "${1:?task ID}"
    run git merge --no-ff -m "Merge task/$id-$slug" "task/$id-$slug"
    [[ "$DRY" == 1 ]] || bash "$ROOT/scripts/check.sh"
    ;;
  pr)
    ref="${1:?task ID or phase}"; shift
    notes=$(opt --notes "" "$@"); base=$(opt --base main "$@")
    load_ref "$ref"
    br=$(git rev-parse --abbrev-ref HEAD)
    [[ "$br" != main && "$br" != master ]] || die "refusing to open a PR from $br"
    if ! has_flag --skip-checks "$@" && [[ "$DRY" != 1 ]]; then bash "$ROOT/scripts/check.sh" || die "checks failed; fix before opening the PR"; fi
    start=$(git config --get "branch.$br.agent-base" || echo "origin/$base")
    nums=()
    if [[ "$id" == P* ]]; then
      pr_title="${ms/ /: }"
      for tid in $(git log --format=%s "$start..HEAD" | sed -n 's/^\([A-Z]\{1,3\}[0-9]\{2\}\): .*/\1/p' | sort -u); do
        line=$("${T[@]}" ref "$tid"); nums+=("${line%%|*}")
      done
    else
      pr_title="$id: $title"; nums=("$num")
    fi
    bodyf=$(mktemp)
    { [[ -n "$notes" ]] && { cat "$notes"; echo; }
      echo "## Tasks"; for n in "${nums[@]:-}"; do [[ -n "$n" ]] && echo "Closes #$n"; done
      echo; echo "## Commits"; git log --oneline "$start..HEAD"
      echo; echo "## Checks"; cat temp/check-last.md 2>/dev/null || echo "(scripts/check.sh not run)"
      echo; echo "🤖 Generated with [Claude Code](https://claude.com/claude-code)"; } > "$bodyf"
    run git push -u origin "$br"
    draft=(); has_flag --draft "$@" && draft=(--draft)
    if [[ "$DRY" == 1 ]]; then echo "DRY gh pr create --base $base --head $br --title \"$pr_title\" ${draft[*]:-}"; cat "$bodyf"; url="https://example.invalid/pr"
    else url=$(gh pr create --base "$base" --head "$br" --title "$pr_title" --body-file "$bodyf" ${draft[@]+"${draft[@]}"}); fi
    for n in "${nums[@]:-}"; do
      [[ -n "$n" ]] || continue
      c=$(mktemp); echo "Pull request: $url" > "$c"
      "${T[@]}" comment "$n" "$c"; rm -f "$c"
      "${T[@]}" status "$n" in-review
    done
    rm -f "$bodyf"; echo "PR: $url"
    ;;
  cleanup)
    load_ref "${1:?task ID}"
    wt="$ROOT/../agent-007-worktrees/$id"
    [[ -d "$wt" ]] && run git worktree remove "$wt"
    run git branch -d "task/$id-$slug"
    ;;
  *) sed -n '2,15p' "$0" >&2; exit 2 ;;
esac
