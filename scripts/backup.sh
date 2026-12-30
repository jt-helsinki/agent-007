#!/usr/bin/env bash
# Backup baseline (task I06, decision #80: LOCAL Restic repository; off-site is open decision #81). Needs Docker and the running stack.
#   bash scripts/backup.sh init    create backup.env and the Restic password FILE (generated, never printed) and the repository
#   bash scripts/backup.sh offsite-init            create the off-site SFTP repository (decision #81, task H02; docs/backup.md)
#   bash scripts/backup.sh offsite-pull <new-dir>  new host: copy every off-site snapshot into a fresh local repository directory
#   bash scripts/backup.sh [run] [--quiesce | --assume-quiesced] [--prune [--dry-run]] [--deep-check] [--offsite]
#     --offsite           after the local check: restic copy to the off-site repository, verify the new snapshot is there, check it,
#                         then ping BACKUP_HEARTBEAT_URL if set. A failure here fails the run (stage offsite); the local snapshot stays.
#     --quiesce           stop web and worker for the duration (consistent row counts), start them again after
#     --assume-quiesced   (scripts/upgrade.sh, which has already stopped them) record the run as quiesced
#     --prune             after a successful check: restic forget --prune with the retention below
#     --dry-run           with --prune: show what forget/prune would remove, remove nothing
#     --deep-check        restic check --read-data (reads every pack; slow, use weekly)
# One run, in this order (docs/backup.md):
#   1. pg_dump (custom format, whole database incl. the drizzle and graphile_worker schemas) as the OWNER inside the postgres container
#   2. counts, storage statistics (also proves the backup user can read every file) and the manifest (no secrets)
#   3. ONE restic snapshot with the dump + manifest and the app_storage volume (tmp/ excluded), tagged run:<id>. The dump is
#      complete before Restic reads the volume; files are only added and are written before their row, so every dumped row has its file.
#   4. restic check; with --prune also forget/prune. Result appended to the state file (backup status, R30) and, best effort, written to
#      the database setting `backup.status` (task OPS02) so the Settings screen and the attention banner can show it.
# Retention: RESTIC_KEEP_HOURLY=48 RESTIC_KEEP_DAILY=30 RESTIC_KEEP_WEEKLY=12 RESTIC_KEEP_MONTHLY=12 (architecture section 11);
# non-negative integers, not all zero. One run at a time: an exclusive lock on $BACKUP_STATE_DIR/.lock.
# Test seams: STACK_ENV_FILE, BACKUP_ENV_FILE, BACKUP_STATE_DIR, BACKUP_COMPOSE_PROJECT, BK_OPENSSL (scripts/lib/backup-common.sh).
set -euo pipefail
umask 077
# shellcheck source=lib/backup-common.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/backup-common.sh"
cd "$BK_ROOT"

cmd=run; quiesce=no; assumed=no; prune=no; dry=no; deep=no; offsite=no; PULL_DIR=
if [[ "${1:-}" == init || "${1:-}" == run || "${1:-}" == offsite-init || "${1:-}" == offsite-pull ]]; then cmd="$1"; shift; fi
if [[ "$cmd" == offsite-pull ]]; then PULL_DIR="${1:-}"; [[ -n "$PULL_DIR" ]] || die "usage: backup.sh offsite-pull <new-directory>"; shift; fi
while [[ $# -gt 0 ]]; do
  case "$1" in
    --quiesce) quiesce=yes ;;
    --assume-quiesced) assumed=yes ;;
    --prune) prune=yes ;;
    --dry-run) dry=yes ;;
    --deep-check) deep=yes ;;
    --offsite) offsite=yes ;;
    -h|--help) sed -n '2,24p' "${BASH_SOURCE[0]}"; exit 0 ;;
    *) die "unknown option: $1" ;;
  esac
  shift
done

restic_run() { bk_compose run --rm --no-deps -T backup "$@"; }
# restic_sh SCRIPT: the same container with sh as entrypoint (the script is a single argument; stdin passes through).
restic_sh() { bk_compose run --rm --no-deps -T -e "RUN_ID=${RUN_ID:-}" --entrypoint sh backup -c "$1"; }

# ---------------------------------------------------------------- init
if [[ "$cmd" == init ]]; then
  command -v "$BK_OPENSSL" >/dev/null 2>&1 || die "openssl is required to generate the Restic password"
  command -v docker >/dev/null 2>&1 || die "docker CLI not found"
  [[ -f "$STACK_ENV_FILE" ]] || die "stack env file not found ($STACK_ENV_FILE). Run pnpm stack:init."
  # Neither the env file nor the password file may be committable when it lives inside the repository.
  pf_default="$(dirname "$BACKUP_ENV_FILE")/backup.password"
  for f in "$BACKUP_ENV_FILE" "$(password_file)" "$pf_default"; do
    case "$f" in
      "$BK_ROOT"/*) git -C "$BK_ROOT" check-ignore -q "$f" || die "$f is not git-ignored; refusing to write Restic credentials there" ;;
    esac
  done
  if [[ ! -f "$BACKUP_ENV_FILE" ]]; then
    {
      echo "# Restic repository and password FILE for scripts/backup.sh (task I06). Git-ignored. NOT the app's stack.env."
      echo "# LOSING THE PASSWORD FILE MEANS LOSING EVERY BACKUP. Keep a copy OUTSIDE this machine (docs/backup.md, Key custody)."
      echo "BACKUP_REPO_DIR=${BACKUP_REPO_DIR:-$HOME/marketplace-backups/restic}"
      echo "BACKUP_PASSWORD_FILE=${BACKUP_PASSWORD_FILE:-$pf_default}"
    } > "$BACKUP_ENV_FILE"
    chmod 600 "$BACKUP_ENV_FILE"
    note "created the backup env file"
  fi
  pf="$(password_file)"; rd="$(repo_dir)"
  [[ -n "$pf" && "$pf" == /* ]] || die "BACKUP_PASSWORD_FILE must be an absolute path in the backup env file"
  [[ -n "$rd" && "$rd" == /* ]] || die "BACKUP_REPO_DIR must be an absolute path in the backup env file"
  # An initialised repository is left exactly as it is: no new password, no Docker call.
  if [[ -f "$rd/config" ]]; then check_password_file; note "repository already initialised"; exit 0; fi
  if [[ -d "$rd" && -n "$(ls -A "$rd")" ]]; then die "the repository directory is not empty and is not a Restic repository"; fi
  if [[ ! -f "$pf" ]]; then
    "$BK_OPENSSL" rand -hex 32 > "$pf"
    chmod 600 "$pf"
    note "generated the Restic password file (not shown). Copy it OUTSIDE this machine now (docs/backup.md, Key custody)."
  fi
  check_password_file
  mkdir -p "$rd"
  # The container user (uid 1000) must be able to write the repository and read the password file. Docker Desktop maps ownership;
  # on Linux the directory and the file must belong to uid 1000.
  bk_compose run --rm --no-deps -T --entrypoint sh backup -c 'test -r /run/secrets/restic_password && touch /repo/.write-probe && rm /repo/.write-probe' >/dev/null 2>&1 \
    || die "the backup container (uid 1000) cannot write $rd or read the password file. On Linux: sudo chown 1000:1000 $rd $pf"
  restic_run init >/dev/null
  note "repository initialised at the configured BACKUP_REPO_DIR (local; no off-site copy exists, decision #81 is open)"
  exit 0
fi

# ---------------------------------------------------------------- off-site: create the repository / pull it on a new host
if [[ "$cmd" == offsite-init ]]; then
  preflight_backup; preflight_offsite
  [[ -f "$(repo_dir)/config" ]] || die "initialise the local repository first: bash scripts/backup.sh init"
  # --copy-chunker-params: the same chunker as the local repository, so copies deduplicate.
  offsite_try init --copy-chunker-params || die "could not create the off-site repository (wrong URL, key or host key, or it already exists)"
  note "off-site repository created (its URL, key and password are not shown)"
  exit 0
fi
if [[ "$cmd" == offsite-pull ]]; then
  [[ "$PULL_DIR" == /* ]] || die "the target directory must be an absolute path"
  [[ ! -e "$PULL_DIR" || -z "$(ls -A "$PULL_DIR" 2>/dev/null)" ]] || die "$PULL_DIR is not empty: pull into a NEW directory"
  [[ -f "$BACKUP_ENV_FILE" ]] || die "backup env file not found: create it with the off-site settings (docs/backup.md, Recovery on a new host)"
  command -v docker >/dev/null 2>&1 || die "docker CLI not found"
  # The pull needs only the off-site settings, not a local repository or password.
  r="$(setting BACKUP_OFFSITE_REPO)"; [[ "$r" =~ ^sftp:[^[:space:]]+$ || "$r" =~ ^sftp://[^[:space:]]+$ ]] || die "BACKUP_OFFSITE_REPO must be an sftp: or sftp:// URL"
  [[ ! -L "$PULL_DIR" ]] || die "$PULL_DIR is a symbolic link; pull into a real new directory"
  private_file BACKUP_OFFSITE_PASSWORD_FILE "$(setting BACKUP_OFFSITE_PASSWORD_FILE)"
  private_file BACKUP_OFFSITE_KEY_FILE "$(setting BACKUP_OFFSITE_KEY_FILE)"
  [[ -s "$(setting BACKUP_OFFSITE_KNOWN_HOSTS)" ]] || die "BACKUP_OFFSITE_KNOWN_HOSTS must be an existing known_hosts file"
  secs="$(offsite_timeout)"
  mkdir -p "$PULL_DIR"
  export BACKUP_PULL_DIR="$PULL_DIR"
  pull() { local n="mm-offsite-pull-$$-$RANDOM"; with_deadline "$n" "$secs" bk_compose --profile offsite-pull run --name "$n" --rm --no-deps -T offsite-pull -o "sftp.args=$OFFSITE_SFTP_ARGS" "$@" 2> >(offsite_scrub >&2); }
  pull init --copy-chunker-params >/dev/null || die "could not initialise $PULL_DIR from the off-site repository"
  pull copy --no-lock >/dev/null || die "the off-site copy failed (the new directory is left as it is)"
  note "pulled every off-site snapshot into $PULL_DIR. Restore with: BACKUP_REPO_DIR=$PULL_DIR BACKUP_PASSWORD_FILE=<off-site password file> bash scripts/restore.sh latest --target mm-restore-<name>"
  exit 0
fi

# ---------------------------------------------------------------- run: refusals first (nothing below runs without them)
preflight_backup
[[ "$offsite" == no ]] || preflight_offsite
[[ "$quiesce" == no || "$assumed" == no ]] || die "use either --quiesce or --assume-quiesced"
[[ "$dry" == no || "$prune" == yes ]] || die "--dry-run only applies to --prune"
KEEP_H="${RESTIC_KEEP_HOURLY:-48}"; KEEP_D="${RESTIC_KEEP_DAILY:-30}"; KEEP_W="${RESTIC_KEEP_WEEKLY:-12}"; KEEP_M="${RESTIC_KEEP_MONTHLY:-12}"
for k in "$KEEP_H" "$KEEP_D" "$KEEP_W" "$KEEP_M"; do [[ "$k" =~ ^[0-9]{1,4}$ ]] || die "RESTIC_KEEP_* must be non-negative integers"; done
(( 10#$KEEP_H + 10#$KEEP_D + 10#$KEEP_W + 10#$KEEP_M > 0 )) || die "RESTIC_KEEP_* are all zero: that would forget every snapshot"
[[ -f "$(repo_dir)/config" ]] || die "the repository is not initialised. Run: bash scripts/backup.sh init"
take_lock "$BACKUP_STATE_DIR/.lock" || die "another backup is running (lock $BACKUP_STATE_DIR/.lock); refusing a concurrent run"

RUN_ID="$(date -u +%Y%m%dT%H%M%SZ)-$("$BK_OPENSSL" rand -hex 3)"
WORK="$(mktemp -d)"
STAGE=start
STOPPED=no
finish() {
  local rc=$?
  # Only files this run created are removed (fixed names inside its own mktemp directory).
  rm -f "$WORK/marketplace.dump" "$WORK/manifest.json" "$WORK/toc.txt" "$WORK/counts.tsv" "$WORK/migrations.tsv" "$WORK/graphile.tsv" \
        "$WORK/snapshots.json" "$WORK/offsite-snapshots.json" "$WORK/restic-backup.log" "$WORK/storage.txt" "$WORK/storage.err"
  rmdir "$WORK" 2>/dev/null || true
  if [[ "$STOPPED" == yes ]]; then bk_compose start web worker >/dev/null 2>&1 || echo "warning: could not restart web and worker; run: docker compose start web worker" >&2; fi
  if [[ $rc -ne 0 ]]; then
    python3 -I "$BK_TOOL" state --file "$BACKUP_STATE_DIR/backups.jsonl" --run-id "$RUN_ID" --status failed \
      --finished-at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --stage "$STAGE" 2>/dev/null || true
    record_backup_status "$RUN_ID" failed "$STAGE"
    echo "backup FAILED at stage '$STAGE' (run $RUN_ID)" >&2
  fi
}
trap finish EXIT

if [[ "$quiesce" == yes ]]; then
  STAGE=quiesce
  STOPPED=yes
  bk_compose stop web worker >/dev/null
fi

# 1. pg_dump first. As the owner, over the container's local socket. The whole database: public, drizzle (migration bookkeeping) and
#    graphile_worker. Cluster roles (marketplace_app) are NOT in a single-database dump; restore.sh recreates the role (docs/backup.md).
STAGE=pg_dump
bk_compose exec -T postgres sh -c 'exec pg_dump --format=custom --no-password -U "$POSTGRES_USER" -d "$POSTGRES_DB"' > "$WORK/marketplace.dump"
[[ -s "$WORK/marketplace.dump" ]] || die "pg_dump produced an empty file"
bk_compose exec -T postgres pg_restore --list < "$WORK/marketplace.dump" > "$WORK/toc.txt" || die "the dump is not readable by pg_restore"
DUMP_SHA="$(sha256_of "$WORK/marketplace.dump")"

# 2. Facts for the manifest (counts are taken right after the dump; see docs/backup.md on live writes).
STAGE=manifest
owner_psql bk_compose "$SQL_COUNTS" > "$WORK/counts.tsv"
owner_psql bk_compose "$SQL_MIGRATIONS" > "$WORK/migrations.tsv"
owner_psql bk_compose "$SQL_GRAPHILE" > "$WORK/graphile.tsv"
DBNAME="$(owner_psql bk_compose 'select current_database()')"
PG_VERSION="$(owner_psql bk_compose 'show server_version')"
PGDUMP_VERSION="$(bk_compose exec -T postgres pg_dump --version | tr -d '\r')"
# Storage statistics from INSIDE the backup container: it is the proof that uid 1000 can read every file with all capabilities
# dropped. Unreadable entries fail the run. tmp/ is excluded like in the snapshot.
STAGE=storage
restic_sh '
  find /data/storage -path /data/storage/tmp -prune -o -type f -print 2>/tmp/ferr | {
    n=0; s=0; u=0
    while IFS= read -r f; do
      if c=$(wc -c < "$f" 2>/dev/null); then n=$((n+1)); s=$((s+c)); else u=$((u+1)); fi
    done
    echo "$n $s $u"
  }
  [ ! -s /tmp/ferr ] || echo "find-errors" ' > "$WORK/storage.txt" 2> "$WORK/storage.err" || die "could not read the storage volume (see docs/backup.md: the backup user must be the file owner, uid 1000)"
read -r SFILES SBYTES SUNREADABLE < <(head -1 "$WORK/storage.txt") || true
[[ "${SUNREADABLE:-1}" == 0 && "$(wc -l < "$WORK/storage.txt" | tr -d ' ')" == 1 ]] || die "the backup user could not read ${SUNREADABLE:-some} file(s) on app_storage; the backup would be incomplete"
STAGE=manifest
RESTIC_VERSION="$(restic_run version | head -1 | tr -d '\r')"
DIRTY=false; [[ -n "$(git status --short 2>/dev/null || true)" ]] && DIRTY=true
python3 -I "$BK_TOOL" manifest --run-id "$RUN_ID" --created-at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
  --git-commit "$(git rev-parse HEAD 2>/dev/null || echo unknown)" --git-dirty "$DIRTY" \
  --app-version "$(python3 -I -c 'import json;print(json.load(open("apps/web/package.json")).get("version","unknown"))')" \
  --database "$DBNAME" --quiesced "$([[ "$quiesce$assumed" == *yes* ]] && echo true || echo false)" \
  --dump-file "$WORK/marketplace.dump" --dump-sha256 "$DUMP_SHA" --toc "$WORK/toc.txt" --counts "$WORK/counts.tsv" \
  --migrations "$WORK/migrations.tsv" --graphile "$WORK/graphile.tsv" \
  --journal-count "$(python3 -I -c 'import json;print(len(json.load(open("packages/db/drizzle/meta/_journal.json"))["entries"]))')" \
  --storage-files "$SFILES" --storage-bytes "$SBYTES" \
  --tool "restic=$RESTIC_VERSION" --tool "postgres_server=$PG_VERSION" --tool "pg_dump=$PGDUMP_VERSION" \
  --tool "docker_compose=$(docker compose version --short 2>/dev/null || echo unknown)" --out "$WORK/manifest.json"

# 3. ONE snapshot: dump + manifest (streamed into the container's tmpfs /staging as a tar, so nothing is staged on a host path) and
#    the volume. The dump already exists in full; the volume is read after it.
STAGE=restic_backup
if ! COPYFILE_DISABLE=1 tar -C "$WORK" -cf - marketplace.dump manifest.json | restic_sh '
    set -e
    tar -x -C /staging
    exec restic backup --host marketplace --tag marketplace --tag "run:$RUN_ID" --exclude /data/storage/tmp --no-scan /staging /data/storage' \
    > "$WORK/restic-backup.log" 2>&1; then
  tail -5 "$WORK/restic-backup.log" >&2
  die "restic backup failed"
fi
restic_run snapshots --json --tag "run:$RUN_ID" > "$WORK/snapshots.json"
SNAP="$(python3 -I "$BK_TOOL" pick --snapshots "$WORK/snapshots.json" --selector "$RUN_ID" | cut -d' ' -f1)"
note "snapshot ${SNAP:0:8} saved (run $RUN_ID): dump $(wc -c < "$WORK/marketplace.dump" | tr -d ' ') bytes, $SFILES storage file(s), $SBYTES bytes"

# 4. Check, optional retention.
STAGE=restic_check
if [[ "$deep" == yes ]]; then restic_run check --read-data >/dev/null || die "restic check --read-data failed"; else restic_run check >/dev/null || die "restic check failed"; fi
note "restic check: ok$([[ "$deep" == yes ]] && echo ' (all data read)')"
# 4b. Off-site copy (decision #81). --no-lock everywhere: the local repository is mounted read-only (a lock write would retry for hours)
#     and an append-only remote key cannot delete the lock files it creates. Retention is NOT applied off-site from here: the SSH key is meant to be append-only, so pruning
#     the remote is a separate operator step with another key (docs/backup.md, Off-site copy).
OFFSITE_DONE=no
if [[ "$offsite" == yes ]]; then
  STAGE=offsite
  offsite_try copy --no-lock || die "restic copy to the off-site repository failed"
  offsite_run snapshots --no-lock --json --tag "run:$RUN_ID" > "$WORK/offsite-snapshots.json" || die "could not list the off-site snapshots"
  python3 -I "$BK_TOOL" pick --snapshots "$WORK/offsite-snapshots.json" --selector "$RUN_ID" >/dev/null || die "the new snapshot is not in the off-site repository after the copy"
  offsite_try check --no-lock || die "restic check of the off-site repository failed"
  OFFSITE_DONE=yes
  note "off-site copy: snapshot present and repository check ok"
fi
PRUNED=no
if [[ "$prune" == yes ]]; then
  STAGE=restic_forget
  forget=(forget --host marketplace --tag marketplace --group-by host,paths --keep-hourly "$KEEP_H" --keep-daily "$KEEP_D"
          --keep-weekly "$KEEP_W" --keep-monthly "$KEEP_M" --prune)
  if [[ "$dry" == yes ]]; then
    restic_run "${forget[@]}" --dry-run
    PRUNED=dry-run
    note "retention dry run: nothing was removed"
  else
    restic_run "${forget[@]}" >/dev/null
    PRUNED=yes
    note "retention applied (forget --prune)"
  fi
fi
STAGE=state
python3 -I "$BK_TOOL" state --file "$BACKUP_STATE_DIR/backups.jsonl" --run-id "$RUN_ID" --status ok \
  --finished-at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" --stage done --kv "snapshot_id=$SNAP" --kv "dump_sha256=$DUMP_SHA" \
  --kv "manifest_sha256=$(sha256_of "$WORK/manifest.json")" --kv "check=$([[ "$deep" == yes ]] && echo deep || echo structure)" --kv "pruned=$PRUNED" --kv "offsite=$OFFSITE_DONE" \
  --kv "quiesced=$([[ "$quiesce$assumed" == *yes* ]] && echo true || echo false)"
record_backup_status "$RUN_ID" ok done "$([[ "$deep" == yes ]] && echo deep || echo structure)" "$([[ "$quiesce$assumed" == *yes* ]] && echo true || echo false)"
STAGE=done
note "backup ok: run $RUN_ID"
heartbeat
