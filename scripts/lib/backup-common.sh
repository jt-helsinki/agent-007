# Shared helpers for scripts/backup.sh, scripts/restore.sh, scripts/upgrade.sh and scripts/backup-smoke.sh (task I06). Sourced, not run.
# Never prints a secret: values are read only for NON-secret keys (read_env_var), and the Restic password stays in its file.
# Test seams (environment): STACK_ENV_FILE, BACKUP_ENV_FILE, BACKUP_STATE_DIR, BACKUP_COMPOSE_PROJECT (a throwaway source project),
# BK_OPENSSL (the openssl command). macOS ships bash 3.2: no associative arrays, no coproc, no ${var,,}, no flock(1).

BK_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
STACK_ENV_FILE="${STACK_ENV_FILE:-$BK_ROOT/infrastructure/docker/stack.env}"
BACKUP_ENV_FILE="${BACKUP_ENV_FILE:-$BK_ROOT/infrastructure/docker/backup.env}"
BACKUP_STATE_DIR="${BACKUP_STATE_DIR:-$BK_ROOT/temp/backup-state}"
# Exported so scripts/lib/backup-tool.py can read the secret values from these files and refuse to write any of them.
export STACK_ENV_FILE BACKUP_ENV_FILE
BK_TOOL="$BK_ROOT/scripts/lib/backup-tool.py"
BK_OPENSSL="${BK_OPENSSL:-openssl}"
LIVE_PROJECT="$(sed -n 's/^name:[[:space:]]*//p' "$BK_ROOT/compose.yaml" | head -1 | tr -d "\"' ")"
RESTIC_IMAGE="$(grep -m1 -oE 'restic/restic:[0-9][^" ]*' "$BK_ROOT/compose.backup.yaml")"

die() { echo "error: $*" >&2; exit 1; }
note() { echo "$*"; }

# read_env_var FILE NAME: the value of NAME= in FILE (quotes stripped), empty when absent. NON-secret keys only (paths).
read_env_var() {
  [[ -f "$1" ]] || return 0
  local line
  line="$(grep -E "^$2=" "$1" | tail -1 || true)"
  line="${line#"$2="}"; line="${line%\"}"; line="${line#\"}"
  printf '%s' "$line"
}

# setting NAME: from the environment if set, else from the backup env file. Used for the two host paths only.
setting() { local name="$1"; if [[ -n "${!name:-}" ]]; then printf '%s' "${!name}"; else read_env_var "$BACKUP_ENV_FILE" "$name"; fi; }
repo_dir() { setting BACKUP_REPO_DIR; }
password_file() { setting BACKUP_PASSWORD_FILE; }

# file_mode PATH: octal permission bits (macOS and Linux stat differ).
file_mode() { stat -f %Lp "$1" 2>/dev/null || stat -c %a "$1"; }

# check_password_file: exists, absolute, non-empty, no group/other permission bits. The content is never read by the shell.
check_password_file() {
  local pf; pf="$(password_file)"
  [[ -n "$pf" ]] || die "BACKUP_PASSWORD_FILE is not set (backup env file or environment). Refusing: a repository without its password cannot be created or opened."
  [[ "$pf" == /* ]] || die "BACKUP_PASSWORD_FILE must be an absolute path"
  [[ -s "$pf" ]] || die "the Restic password file does not exist or is empty. Restore it from your key custody copy (docs/backup.md), or run: bash scripts/backup.sh init"
  local m; m="$(file_mode "$pf")"
  [[ "$m" =~ ^[0-7]?[0-7]00$ ]] || die "the Restic password file must not be readable by group or others (chmod 600; it is mode $m)"
}

# preflight_backup: everything that can be refused WITHOUT touching Docker. Called first by backup.sh, restore.sh and upgrade.sh.
preflight_backup() {
  [[ -f "$STACK_ENV_FILE" ]] || die "stack env file not found ($STACK_ENV_FILE). Run pnpm stack:init."
  [[ -f "$BACKUP_ENV_FILE" ]] || die "backup env file not found. Run: bash scripts/backup.sh init"
  check_password_file
  [[ -n "$(repo_dir)" ]] || die "BACKUP_REPO_DIR is not set (backup env file or environment)."
  [[ "$(repo_dir)" == /* ]] || die "BACKUP_REPO_DIR must be an absolute path"
  [[ -d "$(repo_dir)" ]] || die "the repository directory does not exist. Run: bash scripts/backup.sh init"
  command -v docker >/dev/null 2>&1 || die "docker CLI not found"
}

# Live-project compose (backup service). BACKUP_COMPOSE_PROJECT names a throwaway SOURCE project (backup-smoke.sh, tests).
bk_compose() {
  local pa=()
  [[ -n "${BACKUP_COMPOSE_PROJECT:-}" ]] && pa=(-p "$BACKUP_COMPOSE_PROJECT")
  (cd "$BK_ROOT" && docker compose --progress quiet ${pa[@]+"${pa[@]}"} --env-file "$STACK_ENV_FILE" --env-file "$BACKUP_ENV_FILE" \
    -f compose.yaml -f compose.backup.yaml --profile backup "$@")
}

# sha256 of a file, portable (macOS shasum, Linux sha256sum).
sha256_of() { if command -v sha256sum >/dev/null 2>&1; then sha256sum "$1" | cut -d' ' -f1; else shasum -a 256 "$1" | cut -d' ' -f1; fi; }

# owner_psql COMPOSE_FUNCTION SQL: runs SQL inside the postgres container as the OWNER over the local socket (the official image
# trusts it; no password travels). Output: unaligned, tuples only, fields separated by "|".
owner_psql() {
  local fn="$1" sql="$2"
  "$fn" exec -T postgres sh -c 'exec psql -X -At -F "|" -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "$0"' "$sql"
}

# record_backup_status RUN_ID STATUS STAGE [CHECK QUIESCED]: upserts settings['backup.status'] (task OPS02) so the Settings screen and the
# attention banner can show the last run: the web service cannot read the host state file or the Restic repository. Best effort (a failed
# write only warns; the run's result is already in backups.jsonl). The record holds a run id, ok/failed, a time, the stage name and two
# flags: no path, no snapshot id, no secret. Every value is checked against a strict pattern before it is placed in SQL.
record_backup_status() {
  local run="$1" st="$2" stage="$3" check="${4:-}" quiesced="${5:-}"
  [[ "$run" =~ ^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{6}$ && "$st" =~ ^(ok|failed)$ && "$stage" =~ ^[a-z_]{1,32}$ ]] || { echo "warning: backup status not recorded (unexpected value)" >&2; return 0; }
  local extra=""
  [[ "$check" =~ ^(structure|deep)$ ]] && extra="$extra, 'check', '$check'"
  [[ "$quiesced" =~ ^(true|false)$ ]] && extra="$extra, 'quiesced', $quiesced"
  local sql="insert into settings (workspace_id, key, value) select id, 'backup.status', jsonb_build_object('runId', '$run', 'status', '$st', 'finishedAt', to_char(clock_timestamp() at time zone 'UTC', 'YYYY-MM-DD\"T\"HH24:MI:SS.MS\"Z\"'), 'stage', '$stage'$extra) from workspaces limit 1 on conflict (workspace_id, key) do update set value = excluded.value, version = settings.version + 1"
  owner_psql bk_compose "$sql" >/dev/null 2>&1 || echo "warning: could not record the backup status in the database (the Settings screen will show it as not reported)" >&2
  return 0
}

# take_lock FILE: an exclusive, non-blocking flock(2) on FILE held for the life of the calling shell (fd 9). Python's fcntl.flock is
# used because macOS has no flock(1); the lock belongs to the open file description shared with this shell, so it outlives the
# python process and the kernel releases it when the shell exits (no stale lock after a crash).
take_lock() {
  mkdir -p "$(dirname "$1")"
  exec 9>>"$1"
  python3 -I -c 'import fcntl, sys
try:
    fcntl.flock(9, fcntl.LOCK_EX | fcntl.LOCK_NB)
except OSError:
    sys.exit(1)'
}

# SQL shared by backup.sh (manifest) and restore.sh (verification): exact row counts of every table in public, drizzle and
# graphile_worker (jobs, queues, Graphile's migrations); a schema that does not exist simply contributes no rows.
SQL_COUNTS="select schemaname || '.' || tablename, (xpath('/row/c/text()', query_to_xml(format('select count(*) as c from %I.%I', schemaname, tablename), false, true, '')))[1]::text from pg_tables where schemaname in ('public','drizzle','graphile_worker') order by 1"
SQL_MIGRATIONS="select count(*), coalesce(max(created_at), 0), coalesce((select hash from drizzle.__drizzle_migrations order by created_at desc, id desc limit 1), '') from drizzle.__drizzle_migrations"
SQL_GRAPHILE="select (to_regnamespace('graphile_worker') is not null)::text, case when to_regnamespace('graphile_worker') is not null then (xpath('/row/c/text()', query_to_xml('select count(*) as c from graphile_worker.migrations', false, true, '')))[1]::text else '0' end"
