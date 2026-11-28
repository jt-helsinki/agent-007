#!/usr/bin/env bash
# Tracker helper for the agent workflows: keeps a task issue's status:* label and its card on the
# GitHub Project board ("Marketplace Manager", project 1) in step. Needs `gh` with the `project` scope.
#
#   scripts/board.sh status <issue> <proposed|ready|in-progress|in-review|blocked>
#   scripts/board.sh comment <issue> <body-file>
#   scripts/board.sh add <issue>
#   scripts/board.sh sync        # reconcile every task issue: closed => Done, open => its status label
#   BOARD_DRY=1 scripts/board.sh ...   # print what would change, change nothing
set -euo pipefail

REPO="jt-helsinki/agent-007"
OWNER="jt-helsinki"
PROJECT_NUMBER=1
PROJECT_ID="PVT_kwHOAT54qM4Btkr7"
STATUS_FIELD="PVTSSF_lAHOAT54qM4Btkr7zhrti1s"
option_id() { # state -> board Status option id (bash 3.2 compatible: no associative arrays)
  case "$1" in
    proposed) echo 997e0c6c ;; ready) echo 90b97afe ;; in-progress) echo aef6a1db ;;
    in-review) echo 57dc4662 ;; blocked) echo 637b674d ;; done) echo c9ef11b2 ;;
    *) return 1 ;;
  esac
}
LABELS=(status:proposed status:ready status:in-progress status:in-review status:blocked)

run() { if [[ "${BOARD_DRY:-}" == 1 ]]; then echo "DRY $*"; else "$@"; fi; }

item_id() { # issue number -> project item id (adds the issue to the board if missing)
  local n="$1" id
  id=$(gh project item-list "$PROJECT_NUMBER" --owner "$OWNER" --limit 500 --format json \
        -q ".items[] | select(.content.number == $n) | .id" | head -n1)
  if [[ -z "$id" ]]; then
    if [[ "${BOARD_DRY:-}" == 1 ]]; then echo "DRY add #$n to board" >&2; echo "DRY-ITEM"; return; fi
    id=$(gh project item-add "$PROJECT_NUMBER" --owner "$OWNER" \
          --url "https://github.com/$REPO/issues/$n" --format json -q .id)
  fi
  echo "$id"
}

set_board() { # issue state
  local n="$1" state="$2" id
  id=$(item_id "$n")
  run gh project item-edit --project-id "$PROJECT_ID" --id "$id" \
      --field-id "$STATUS_FIELD" --single-select-option-id "$(option_id "$state")" >/dev/null
}

cmd="${1:-}"; shift || true
case "$cmd" in
  status)
    n="${1:?issue number}"; state="${2:?proposed|ready|in-progress|in-review|blocked}"
    { option_id "$state" >/dev/null 2>&1 && [[ "$state" != done ]]; } || { echo "bad state: $state (done is set by merging the PR, then 'sync')" >&2; exit 2; }
    for l in "${LABELS[@]}"; do
      [[ "$l" == "status:$state" ]] || run gh issue edit "$n" --repo "$REPO" --remove-label "$l" >/dev/null 2>&1 || true
    done
    run gh issue edit "$n" --repo "$REPO" --add-label "status:$state" >/dev/null
    set_board "$n" "$state"
    echo "#$n -> $state (label + board)"
    ;;
  comment)
    run gh issue comment "${1:?issue number}" --repo "$REPO" --body-file "${2:?body file}"
    ;;
  add)
    item_id "${1:?issue number}" >/dev/null; echo "#$1 on board"
    ;;
  sync)
    tmp=$(mktemp)
    gh issue list --repo "$REPO" --label task --state all --limit 200 \
      --json number,state,labels > "$tmp"
    python3 - "$tmp" <<'PY' | while read -r n state; do set_board "$n" "$state"; echo "#$n -> $state"; done
import json, sys
for i in json.load(open(sys.argv[1])):
    if i["state"] == "CLOSED":
        print(i["number"], "done"); continue
    names = [l["name"] for l in i["labels"] if l["name"].startswith("status:")]
    print(i["number"], names[0].split(":", 1)[1] if names else "proposed")
PY
    rm -f "$tmp"
    ;;
  *)
    sed -n '2,10p' "$0" >&2; exit 2
    ;;
esac
