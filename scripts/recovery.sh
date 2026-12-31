#!/usr/bin/env bash
# Recovery mode for the live Docker stack (task H03). While it is ON the worker sends nothing to a marketplace (every listing command and quantity sync is
# held and comes back by itself after resume); orders are still read. Run as: bash scripts/recovery.sh <command>
#   status            recovery mode and the resume checklist (counts and fixed words only)
#   on                switch it on (idempotent; the first start time is kept)
#   restart           switch it on AND reset the start time: run this right after you move a restored database into place (a backup taken while
#                     recovery was on carries the old start time, which would let old scans count; restore.sh does this for its copy)
#   fetch             queue the order fetch (it reaches back before the backup) and a reconciliation for every connected account
#   resume --confirm  switch writes back on; refused until every account was fetched and reconciled after recovery began, no reconciliation
#                     difference is open, and you typed --confirm (it is never implied)
# The worker must be running for `fetch` to do anything. Test seam: BACKUP_COMPOSE_PROJECT (a throwaway project). docs/backup.md, Recovery mode.
set -euo pipefail
# shellcheck source=lib/backup-common.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/backup-common.sh"
cd "$BK_ROOT"
case "${1:-}" in
  status|on|restart|fetch) [[ $# -eq 1 ]] || die "usage: recovery.sh status | on | restart | fetch | resume --confirm" ;;
  resume) [[ $# -eq 1 || ( $# -eq 2 && "$2" == --confirm ) ]] || die "usage: recovery.sh status | on | restart | fetch | resume --confirm" ;;
  *) die "usage: recovery.sh status | on | restart | fetch | resume --confirm" ;;
esac
pa=()
[[ -n "${BACKUP_COMPOSE_PROJECT:-}" ]] && pa=(-p "$BACKUP_COMPOSE_PROJECT")
# A one-off container of the worker image as the app role: no ports, no published network, nothing else started.
exec docker compose --progress quiet ${pa[@]+"${pa[@]}"} --env-file "$STACK_ENV_FILE" -f compose.yaml -f compose.dev.yaml \
  run --rm --no-deps -T worker node dist/recovery.js "$@"
