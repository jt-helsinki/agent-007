#!/usr/bin/env bash
# Safe upgrade of the dev Docker stack (task I06): backup, THEN migrate, then start. There are no down migrations: the way back
# from a bad upgrade is a restore (docs/backup.md), so the backup is a hard gate. Run as: pnpm stack:upgrade
#   1. refuse unless the backup is configured (before anything is stopped)
#   2. build the new images (nothing stopped yet; a build failure changes nothing)
#   3. stop web and worker (docs/worker.md upgrade order; also gives a consistent backup)
#   4. scripts/backup.sh --assume-quiesced   (on failure: start web and worker again, do NOT migrate, exit 1)
#   5. run the one-shot migrate service (forward-only; on failure the stack STAYS stopped and the backup run id is printed)
#   6. start everything and wait until healthy (on failure after a successful migrate: the same hint; the schema is already new)
# Test seams: BACKUP_COMPOSE_PROJECT (a throwaway project), UPGRADE_BACKUP_SCRIPT (default scripts/backup.sh), UPGRADE_SKIP_BUILD=1 (no build), STACK_ENV_FILE, BACKUP_ENV_FILE.
set -euo pipefail
# shellcheck source=lib/backup-common.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/backup-common.sh"
cd "$BK_ROOT"
BACKUP_SCRIPT="${UPGRADE_BACKUP_SCRIPT:-$BK_ROOT/scripts/backup.sh}"

preflight_backup
[[ -f "$(repo_dir)/config" ]] || die "the backup repository is not initialised. Run: bash scripts/backup.sh init"
# BACKUP_COMPOSE_PROJECT (test seam) points the whole run at a throwaway project instead of the live one.
dc() {
  local pa=()
  [[ -n "${BACKUP_COMPOSE_PROJECT:-}" ]] && pa=(-p "$BACKUP_COMPOSE_PROJECT")
  docker compose ${pa[@]+"${pa[@]}"} --env-file "$STACK_ENV_FILE" -f compose.yaml -f compose.dev.yaml "$@"
}

if [[ "${UPGRADE_SKIP_BUILD:-}" != 1 ]]; then
  echo "== build"
  dc build
fi
echo "== stop web and worker"
dc stop web worker
echo "== backup"
if ! bash "$BACKUP_SCRIPT" --assume-quiesced; then
  echo "backup failed: NOT migrating. Starting web and worker again." >&2
  dc start web worker || true
  exit 1
fi
# The run id of the backup this upgrade just took (last ok line of the state file), for the hint below.
last_run() { python3 -I -c 'import json,sys
runs=[json.loads(l) for l in open(sys.argv[1]) if l.strip()]
ok=[r for r in runs if r.get("status")=="ok"]
print(ok[-1]["run_id"] if ok else "latest")' "$BACKUP_STATE_DIR/backups.jsonl" 2>/dev/null || echo latest; }
restore_hint() {
  local run; run="$(last_run)"
  echo "$1 There are no down migrations: the way back is the backup taken just before (run $run)." >&2
  echo "  1. verify it in a throwaway project: bash scripts/restore.sh $run --target mm-restore-rollback" >&2
  echo "  2. rolling the LIVE stack back is a manual, destructive step that needs explicit approval (docs/backup.md, Rolling back)." >&2
}
echo "== migrate"
if ! dc run --rm --no-deps migrate; then
  restore_hint "migrate FAILED. The stack stays stopped."
  exit 1
fi
echo "== start"
if ! dc up -d --wait; then
  restore_hint "start FAILED after a successful migrate (the database schema is already upgraded)."
  exit 1
fi
echo "upgrade ok"
