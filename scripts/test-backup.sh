#!/usr/bin/env bash
# Offline tests for the backup tooling (task I06): argument handling, safety refusals, failure handling of every backup stage, init,
# the manifest, the storage reconcile, the upgrade order, and (last) the compose.backup.yaml mutation test. No Docker daemon: a `docker`
# shim on PATH records every call and answers per command (SHIM_FAIL is a regex of calls that fail), so each refusal is proven to
# happen BEFORE Docker is touched. Fake values only; never reads the real stack.env, backup.env or password file. Run: pnpm test:backup
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
unset BACKUP_REPO_DIR BACKUP_PASSWORD_FILE BACKUP_COMPOSE_PROJECT RESTIC_PASSWORD RESTIC_KEEP_HOURLY RESTIC_KEEP_DAILY RESTIC_KEEP_WEEKLY RESTIC_KEEP_MONTHLY
T="$(mktemp -d)"
cleanup() { [[ "$T" == */tmp.* ]] && rm -rf -- "$T"; }   # only this script's own mktemp directory
trap cleanup EXIT
fails=0; passes=0
ok() { echo "ok   $1"; passes=$((passes+1)); }
bad() { echo "FAIL $1"; fails=$((fails+1)); }
mode() { stat -f %Lp "$1" 2>/dev/null || stat -c %a "$1"; }
sum() { if command -v sha256sum >/dev/null; then sha256sum < "$1" | cut -d' ' -f1; else shasum -a 256 < "$1" | cut -d' ' -f1; fi; }

# ---- fixtures: fake env files, a password file, an initialised-looking repository directory, a docker shim
mkdir -p "$T/bin" "$T/repo" "$T/state"; : > "$T/repo/config"
printf 'POSTGRES_PASSWORD=fake-pg-password-0123\nAPP_DB_PASSWORD=fake-app-password-0123456789\n' > "$T/stack.env"
printf 'fake-restic-password-0123456789\n' > "$T/pw"; chmod 600 "$T/pw"
printf 'BACKUP_REPO_DIR=%s\nBACKUP_PASSWORD_FILE=%s\n' "$T/repo" "$T/pw" > "$T/backup.env"
cat > "$T/bin/docker" <<'SHIM'
#!/usr/bin/env bash
a="$*"
echo "$a" >> "$DOCKER_LOG"
if [[ -n "${SHIM_FAIL:-}" && "$a" =~ $SHIM_FAIL ]]; then [[ -n "${SHIM_ERR:-}" ]] && echo "$SHIM_ERR" >&2; exit 1; fi
case "$a" in
  *"volume inspect"*) [[ -n "${SHIM_VOLUME_EXISTS:-}" ]] && exit 0 || exit 1 ;;
  *"image inspect"*) [[ -n "${SHIM_IMAGES:-}" ]] && exit 0 || exit 1 ;;
  *"compose version --short"*) echo "5.7.1" ;;
  *"pg_dump --format"*) [[ -n "${SHIM_EMPTY_DUMP:-}" ]] || printf 'PGDMP-fake-dump-bytes' ;;
  *"pg_restore --list"*) cat > /dev/null; printf '; toc\n1; 2615 1 SCHEMA - graphile_worker o\n2; 1259 2 TABLE public products o\n' ;;
  *"pg_dump --version"*) echo "pg_dump (PostgreSQL) 17.12" ;;
  *"pg_tables"*) printf 'public.products|1\ngraphile_worker._private_jobs|0\n' ;;
  *"__drizzle_migrations"*) echo '8|1|hash' ;;
  *"to_regnamespace"*) echo 'true|20' ;;
  *"current_database()"*) echo marketplace_dev ;;
  *"server_version"*) echo 17.12 ;;
  *"find /data/storage"*) echo "${SHIM_STORAGE:-0 0 0}" ;;
  *"restic backup"*) cat > /dev/null ;;
  "kill "*) [[ -s "$T_HANG" ]] && kill "$(cat "$T_HANG")" 2>/dev/null; exit 0 ;;
  *"run --name"*"copy --no-lock"*) if [[ -n "${SHIM_HANG:-}" ]]; then echo $$ > "$T_HANG"; exec sleep 30; fi ;;
  *"snapshots --json"*|*"snapshots --no-lock --json"*) run="$(sed -E 's/.*--tag run:([^ ]+).*/\1/' <<<"$a")"
    printf '[{"id":"abcdef0123456789","short_id":"abcdef01","time":"2026-01-01T00:00:00Z","tags":["marketplace","run:%s"]}]\n' "$run" ;;
  *" backup version"*) echo "restic 0.20.0" ;;
  *" backup init"*) [[ -n "${SHIM_REPO:-}" ]] && : > "$SHIM_REPO/config" ;;
esac
exit 0
SHIM
chmod +x "$T/bin/docker"
# curl shim for the heartbeat: records argv and stdin separately.
cat > "$T/bin/curl" <<'SHIM'
#!/usr/bin/env bash
echo "$*" >> "$CURL_ARGS"; cat >> "$CURL_STDIN"; [[ -z "${SHIM_CURL_FAIL:-}" ]]
SHIM
chmod +x "$T/bin/curl"; export CURL_ARGS="$T/curl.args" CURL_STDIN="$T/curl.stdin"
export DOCKER_LOG="$T/docker.log" T_HANG="$T/hang.pid"
# run SCRIPT ARGS...: S_ENV / B_ENV override the env files; any extra VAR=value for the script goes in the array X.
X=()
run() {
  : > "$DOCKER_LOG"
  OUT="$(env PATH="$T/bin:$PATH" STACK_ENV_FILE="${S_ENV:-$T/stack.env}" BACKUP_ENV_FILE="${B_ENV:-$T/backup.env}" \
    BACKUP_STATE_DIR="${STATE:-$T/state}" ${X[@]+"${X[@]}"} bash "$@" 2>&1)"; RC=$?
}
no_docker() { [[ ! -s "$DOCKER_LOG" ]]; }
refused() { # name pattern: nonzero exit, message matches, Docker never called
  if [[ $RC -ne 0 ]] && grep -qiE -- "$2" <<<"$OUT" && no_docker; then ok "$1"; else bad "$1 (rc=$RC, docker calls: $(wc -l < "$DOCKER_LOG" | tr -d ' '), out: ${OUT:0:200})"; fi
}
last_state() { tail -1 "${STATE:-$T/state}/backups.jsonl" 2>/dev/null; }
B="$ROOT/scripts/backup.sh"; R="$ROOT/scripts/restore.sh"; U="$ROOT/scripts/upgrade.sh"

# ================================================================ backup.sh: refusals before Docker
B_ENV="$T/absent.env" run "$B"; refused "backup: missing backup env file is refused" "backup env file not found"
printf 'BACKUP_REPO_DIR=%s\n' "$T/repo" > "$T/nopw.env"
B_ENV="$T/nopw.env" run "$B"; refused "backup: missing BACKUP_PASSWORD_FILE is refused" "BACKUP_PASSWORD_FILE is not set"
printf 'BACKUP_REPO_DIR=%s\nBACKUP_PASSWORD_FILE=%s\n' "$T/repo" "$T/no-such-pw" > "$T/gonepw.env"
B_ENV="$T/gonepw.env" run "$B"; refused "backup: a missing password file is refused (restore it from key custody)" "key custody"
: > "$T/emptypw"; chmod 600 "$T/emptypw"; printf 'BACKUP_REPO_DIR=%s\nBACKUP_PASSWORD_FILE=%s\n' "$T/repo" "$T/emptypw" > "$T/emptypw.env"
B_ENV="$T/emptypw.env" run "$B"; refused "backup: an empty password file is refused" "does not exist or is empty"
cp "$T/pw" "$T/pw640"; chmod 640 "$T/pw640"; printf 'BACKUP_REPO_DIR=%s\nBACKUP_PASSWORD_FILE=%s\n' "$T/repo" "$T/pw640" > "$T/pw640.env"
B_ENV="$T/pw640.env" run "$B"; refused "backup: a group-readable password file is refused" "group or others"
printf 'BACKUP_REPO_DIR=%s\nBACKUP_PASSWORD_FILE=pw\n' "$T/repo" > "$T/relpw.env"
B_ENV="$T/relpw.env" run "$B"; refused "backup: a relative password file path is refused" "absolute"
printf 'BACKUP_PASSWORD_FILE=%s\n' "$T/pw" > "$T/norepo.env"
B_ENV="$T/norepo.env" run "$B"; refused "backup: missing BACKUP_REPO_DIR is refused" "BACKUP_REPO_DIR is not set"
printf 'BACKUP_REPO_DIR=%s\nBACKUP_PASSWORD_FILE=%s\n' "$T/does-not-exist" "$T/pw" > "$T/gone.env"
B_ENV="$T/gone.env" run "$B"; refused "backup: a nonexistent repository directory is refused" "does not exist"
mkdir -p "$T/emptyrepo"; printf 'BACKUP_REPO_DIR=%s\nBACKUP_PASSWORD_FILE=%s\n' "$T/emptyrepo" "$T/pw" > "$T/uninit.env"
B_ENV="$T/uninit.env" run "$B"; refused "backup: an uninitialised repository is refused" "not initialised"
S_ENV="$T/absent-stack.env" run "$B"; refused "backup: missing stack env is refused" "stack env file not found"
run "$B" --bogus; refused "backup: an unknown option is refused" "unknown option"
run "$B" --quiesce --assume-quiesced; refused "backup: --quiesce with --assume-quiesced is refused" "either"
run "$B" --dry-run; refused "backup: --dry-run without --prune is refused" "only applies to --prune"
X=(RESTIC_KEEP_DAILY=abc); run "$B" --prune; X=(); refused "backup: a non-integer RESTIC_KEEP_* is refused" "non-negative integers"
X=(RESTIC_KEEP_DAILY=-1); run "$B" --prune; X=(); refused "backup: a negative RESTIC_KEEP_* is refused" "non-negative integers"
X=(RESTIC_KEEP_HOURLY=0 RESTIC_KEEP_DAILY=0 RESTIC_KEEP_WEEKLY=0 RESTIC_KEEP_MONTHLY=0); run "$B" --prune; X=()
refused "backup: all-zero retention is refused" "all zero"
B_ENV="$T/norepo.env" run "$B"; if grep -q 'fake-restic-password' <<<"$OUT"; then bad "backup: a refusal printed the password"; else ok "backup: refusals never print the password"; fi

# ---- concurrency: a second run while the lock is held is refused before Docker
exec 8>>"$T/state/.lock"
python3 -I -c 'import fcntl; fcntl.flock(8, fcntl.LOCK_EX | fcntl.LOCK_NB)'
run "$B"; refused "backup: a second concurrent run is refused (flock on BACKUP_STATE_DIR/.lock)" "another backup is running"
exec 8>&-

# ================================================================ backup.sh: the shim pipeline, success and each failure stage
run "$B"
if [[ $RC -eq 0 && "$OUT" == *"backup ok"* && "$(last_state)" == *'"status": "ok"'* && "$(last_state)" == *'"snapshot_id": "abcdef0123456789"'* ]]; then
  ok "backup: the full pipeline succeeds against the shim and records an ok state line"
else bad "backup happy path (rc=$RC: ${OUT:0:300})"; fi
order="$(grep -nE 'pg_dump --format|pg_restore --list|pg_tables|find /data/storage|restic backup|snapshots --json| backup check' "$DOCKER_LOG" | cut -d: -f1 | paste -sd' ' -)"
sorted="$(tr ' ' '\n' <<<"$order" | sort -n | paste -sd' ' -)"
[[ -n "$order" && "$order" == "$sorted" && "$(grep -cE 'pg_dump --format|restic backup| backup check' "$DOCKER_LOG")" == 3 ]] \
  && ok "backup: order is pg_dump, toc, counts, storage stats, restic backup, snapshot lookup, check" || bad "backup order ($order)"
# OPS02: the run reports its result into the database setting backup.status through the owner psql (no secret, no path).
: > "$DOCKER_LOG"; run "$B"
status_calls="$(grep -c "backup.status" "$DOCKER_LOG" || true)"
if [[ $RC -eq 0 && "$status_calls" == 1 ]] && grep "backup.status" "$DOCKER_LOG" | grep -q "'status', 'ok'" && grep "backup.status" "$DOCKER_LOG" | grep -q "'stage', 'done'" \
   && ! grep "backup.status" "$DOCKER_LOG" | grep -qE 'fake-(restic|pg|app|auth)|snapshot|/repo|password'; then
  ok "backup: a successful run records one backup.status row (ok, done) with no secret, path or snapshot id"
else bad "backup: backup.status success record (rc=$RC, calls=$status_calls)"; fi
: > "$DOCKER_LOG"; X=(SHIM_EMPTY_DUMP=1); run "$B"; X=()
if [[ $RC -ne 0 ]] && grep "backup.status" "$DOCKER_LOG" | grep -q "'status', 'failed'" && grep "backup.status" "$DOCKER_LOG" | grep -q "'stage', 'pg_dump'"; then
  ok "backup: a failed run records backup.status failed with its stage"
else bad "backup: backup.status failure record (rc=$RC)"; fi
: > "$DOCKER_LOG"; X=('SHIM_FAIL=backup.status'); run "$B"; X=()
[[ $RC -eq 0 && "$OUT" == *"backup ok"* && "$OUT" == *"could not record the backup status"* ]] \
  && ok "backup: a failing status write only warns; the run still succeeds" || bad "backup: status write failure must not fail the run (rc=$RC)"
grep -qE 'restic backup .*--exclude /data/storage/tmp' "$DOCKER_LOG" && ok "backup: tmp/ is excluded from the snapshot" || bad "backup: tmp/ exclusion"
grep -qE 'RESTIC_PASSWORD|fake-restic-password' "$DOCKER_LOG" && bad "backup: the password reached a docker argument" || ok "backup: the password never appears in a docker argument"
run "$B" --prune --dry-run
grep -qE 'forget .*--prune --dry-run' "$DOCKER_LOG" && [[ "$(last_state)" == *'"pruned": "dry-run"'* ]] && ok "backup: --prune --dry-run passes --dry-run to forget" || bad "backup dry-run"
run "$B" --prune
grep -qE 'forget .*--keep-hourly 48 --keep-daily 30 --keep-weekly 12 --keep-monthly 12 --prune$' "$DOCKER_LOG" && ok "backup: --prune applies the default retention" || bad "backup prune defaults"
stage_fail() { # name expected-stage [env...]
  local name="$1" stage="$2"; shift 2
  X=("$@"); run "$B" --quiesce; X=()
  local st; st="$(last_state)"
  local stop start; stop="$(grep -n 'stop web worker' "$DOCKER_LOG" | head -1 | cut -d: -f1)"; start="$(grep -n 'start web worker' "$DOCKER_LOG" | tail -1 | cut -d: -f1)"
  if [[ $RC -ne 0 && "$st" == *'"status": "failed"'* && "$st" == *"\"stage\": \"$stage\""* && -n "$stop" && -n "$start" && "$start" -gt "$stop" ]]; then
    ok "backup: $name fails the run, records stage $stage and restarts web and worker"
  else bad "backup: $name (rc=$RC, state: $st, stop=$stop start=$start)"; fi
}
stage_fail "an empty pg_dump" pg_dump SHIM_EMPTY_DUMP=1
stage_fail "an unreadable dump (pg_restore --list)" pg_dump 'SHIM_FAIL=pg_restore --list'
stage_fail "an unreadable storage file" storage 'SHIM_STORAGE=3 100 1'
stage_fail "a failing restic backup" restic_backup 'SHIM_FAIL=restic backup'
stage_fail "a failing restic check" restic_check 'SHIM_FAIL= backup check$'
X=('SHIM_FAIL=restic backup'); run "$B"; X=()
grep -q 'start web worker' "$DOCKER_LOG" && bad "backup: restarted services it did not stop" || ok "backup: without --quiesce a failure does not touch web and worker"

# ================================================================ off-site copy (task H02, decision #81): refusals before Docker, the pipeline, the stage
printf 'fake-offsite-password-0123456789\n' > "$T/offpw"; printf 'fake-offsite-ssh-key\n' > "$T/offkey"; printf '[example.test]:22 ssh-ed25519 AAAAfake\n' > "$T/known_hosts"; chmod 600 "$T/offpw" "$T/offkey"
OFFURL='sftp://backup@example.test//srv/restic/marketplace'
offenv() { # name [extra lines...]: a backup env file with a complete off-site block, plus overrides appended
  local f="$T/$1.env"; shift
  { cat "$T/backup.env"; printf 'BACKUP_OFFSITE_REPO=%s\nBACKUP_OFFSITE_PASSWORD_FILE=%s\nBACKUP_OFFSITE_KEY_FILE=%s\nBACKUP_OFFSITE_KNOWN_HOSTS=%s\n' "$OFFURL" "$T/offpw" "$T/offkey" "$T/known_hosts"; printf '%s\n' "$@"; } > "$f"
}
run "$B" --offsite; refused "off-site: --offsite without any off-site setting is refused" "off-site backup is not configured"
offenv o1 'BACKUP_OFFSITE_REPO=/srv/restic/local'; B_ENV="$T/o1.env" run "$B" --offsite; refused "off-site: a repository that is not an sftp URL is refused (decision #81)" "sftp:"
offenv o2 "BACKUP_OFFSITE_PASSWORD_FILE=$T/pw"; B_ENV="$T/o2.env" run "$B" --offsite; refused "off-site: the local password file reused as the off-site one is refused" "different file"
cp "$T/pw" "$T/pwcopy"; chmod 600 "$T/pwcopy"; offenv o3 "BACKUP_OFFSITE_PASSWORD_FILE=$T/pwcopy"; B_ENV="$T/o3.env" run "$B" --offsite; refused "off-site: a copy of the local password is refused" "own password"
chmod 644 "$T/offkey"; offenv o4; B_ENV="$T/o4.env" run "$B" --offsite; refused "off-site: a group/world-readable SSH key is refused" "group or others"; chmod 600 "$T/offkey"
offenv o5 "BACKUP_OFFSITE_KNOWN_HOSTS=$T/no-known-hosts"; B_ENV="$T/o5.env" run "$B" --offsite; refused "off-site: a missing known_hosts file is refused (the host key is pinned)" "known_hosts"
offenv o6 "BACKUP_OFFSITE_KEY_FILE=relative.key"; B_ENV="$T/o6.env" run "$B" --offsite; refused "off-site: a relative key path is refused" "absolute"
B_ENV="$T/backup.env" run "$B" offsite-init; refused "off-site: offsite-init without settings is refused" "not configured"
offenv o7; B_ENV="$T/o7.env" run "$B" offsite-pull relative/dir; refused "off-site: offsite-pull into a relative path is refused" "absolute"
mkdir -p "$T/pullfull"; : > "$T/pullfull/x"; B_ENV="$T/o7.env" run "$B" offsite-pull "$T/pullfull"; refused "off-site: offsite-pull into a non-empty directory is refused" "not empty"
B_ENV="$T/o7.env" run "$B" offsite-pull; refused "off-site: offsite-pull without a directory is refused" "usage"
# Pipeline: copy, remote snapshot lookup, remote check; recorded; the secrets never reach a docker argument or an output.
: > "$CURL_ARGS"; : > "$CURL_STDIN"; offenv o8 'BACKUP_HEARTBEAT_URL=https://hc.example.test/ping/fake-heartbeat-token'; B_ENV="$T/o8.env" run "$B" --offsite
if [[ $RC -eq 0 && "$OUT" == *"off-site copy: snapshot present"* && "$(last_state)" == *'"offsite": "yes"'* ]] \
   && grep -qE 'run --name mm-offsite-[0-9]+-[0-9]+ --rm --no-deps -T offsite .*copy --no-lock' "$DOCKER_LOG" && grep -qE 'offsite .*snapshots --no-lock --json --tag run:' "$DOCKER_LOG" && grep -qE 'offsite .*check --no-lock' "$DOCKER_LOG"; then
  ok "off-site: --offsite copies, finds the new snapshot remotely, checks the remote repository and records offsite=yes"
else bad "off-site pipeline (rc=$RC: ${OUT:0:300})"; fi
grep -qE 'fake-offsite|sftp://|example\.test|ssh-key' "$DOCKER_LOG" && bad "off-site: a secret or the URL reached a docker argument" || ok "off-site: neither the password, the key content nor the repository URL appears in a docker argument"
grep -qE 'fake-offsite|example\.test|fake-heartbeat' <<<"$OUT$(last_state)" && bad "off-site: a secret reached the output or state file" || ok "off-site: no off-site secret in the output or the state file"
grep -q 'sftp.args=-F /dev/null -i /run/secrets/offsite_key .*StrictHostKeyChecking=yes -o UserKnownHostsFile=/run/secrets/offsite_known_hosts' "$DOCKER_LOG" && ok "off-site: the pinned host key and the key file are used (StrictHostKeyChecking=yes, BatchMode)" || bad "off-site: sftp options"
if grep -q 'fake-heartbeat' "$CURL_ARGS" || ! grep -q 'fake-heartbeat-token' "$CURL_STDIN"; then bad "heartbeat: the URL must reach curl on stdin only"; else ok "heartbeat: pinged after success, the URL goes to curl on stdin (not argv) and is never printed"; fi
: > "$CURL_ARGS"; : > "$CURL_STDIN"; X=(SHIM_CURL_FAIL=1); B_ENV="$T/o8.env" run "$B" --offsite; X=()
[[ $RC -eq 0 && "$OUT" == *"heartbeat ping failed"* && "$OUT" != *fake-heartbeat* ]] && ok "heartbeat: a failed ping only warns" || bad "heartbeat failure (rc=$RC)"
: > "$CURL_ARGS"; : > "$CURL_STDIN"; X=('SHIM_FAIL=offsite .*copy'); B_ENV="$T/o8.env" run "$B" --offsite; X=()
if [[ $RC -ne 0 && "$(last_state)" == *'"status": "failed"'* && "$(last_state)" == *'"stage": "offsite"'* && ! -s "$CURL_STDIN" ]]; then
  ok "off-site: a failing copy fails the run at stage offsite and sends no heartbeat"
else bad "off-site copy failure (rc=$RC, state: $(last_state))"; fi
# Overall timeout (H02 follow-up): a bad value is refused up front; a copy that never ends is killed and fails the run at stage offsite.
for bad_t in 0 abc -5 172801 1.5; do offenv ot "BACKUP_OFFSITE_TIMEOUT_SECONDS=$bad_t"; B_ENV="$T/ot.env" run "$B" --offsite; refused "off-site: BACKUP_OFFSITE_TIMEOUT_SECONDS=$bad_t is refused" "BACKUP_OFFSITE_TIMEOUT_SECONDS"; done
# the same refusal for offsite-init and offsite-pull (the pull must leave no directory behind)
offenv ot "BACKUP_OFFSITE_TIMEOUT_SECONDS=0"; B_ENV="$T/ot.env" run "$B" offsite-init; refused "off-site: offsite-init refuses a bad timeout" "BACKUP_OFFSITE_TIMEOUT_SECONDS"
B_ENV="$T/ot.env" run "$B" offsite-pull "$T/pull-bad-timeout"; refused "off-site: offsite-pull refuses a bad timeout" "BACKUP_OFFSITE_TIMEOUT_SECONDS"
[[ ! -e "$T/pull-bad-timeout" ]] && ok "off-site: a refused offsite-pull leaves no directory behind" || bad "offsite-pull created its directory before validating"
: > "$CURL_ARGS"; : > "$CURL_STDIN"
offenv ot "BACKUP_OFFSITE_TIMEOUT_SECONDS=1" 'BACKUP_HEARTBEAT_URL=https://hc.example.test/ping/fake-heartbeat-token'; : > "$T_HANG"; X=(SHIM_HANG=1 T_HANG="$T/hang.pid"); SECONDS=0; B_ENV="$T/ot.env" run "$B" --offsite; X=(); took=$SECONDS
if [[ $RC -ne 0 && "$OUT" == *"ran longer than 1 s and was stopped"* && "$(last_state)" == *'"stage": "offsite"'* ]] && grep -qE '^kill mm-offsite-[0-9]+-[0-9]+$' "$DOCKER_LOG" && (( took < 20 )) && [[ ! -s "$CURL_STDIN" ]]; then
  ok "off-site: a copy that never ends is killed after BACKUP_OFFSITE_TIMEOUT_SECONDS, fails the run at stage offsite and sends no heartbeat (${took}s)"
else bad "off-site timeout (rc=$RC, took ${took}s: ${OUT:0:300})"; fi
X=('SHIM_FAIL=offsite .*check'); B_ENV="$T/o8.env" run "$B" --offsite; X=()
[[ $RC -ne 0 && "$(last_state)" == *'"stage": "offsite"'* ]] && ok "off-site: a failing remote check fails the run at stage offsite" || bad "off-site check failure"
X=('SHIM_FAIL=offsite .*snapshots' 'SHIM_ERR=unable to open repository at sftp://backup@example.test//srv/restic/marketplace: dial tcp example.test:22: refused'); B_ENV="$T/o8.env" run "$B" --offsite; X=()
[[ $RC -ne 0 && "$OUT" == *"off-site"* && "$OUT" != *example.test* && "$OUT" != *backup@* && "$OUT" != *srv/restic* ]] && ok "off-site: restic/ssh errors are scrubbed of the repository URL, user and host on every path" || bad "off-site scrub (rc=$RC: ${OUT:0:300})"
X=('SHIM_FAIL=offsite .*copy' 'SHIM_ERR=Fatal: cannot reach backup@example.test'); B_ENV="$T/o8.env" run "$B" --offsite; X=()
[[ $RC -ne 0 && "$OUT" != *example.test* && "$OUT" != *backup@* ]] && ok "off-site: a failing copy shows a scrubbed message" || bad "off-site copy scrub (rc=$RC: ${OUT:0:300})"
offenv o9 'BACKUP_HEARTBEAT_URL=https://hc.example.test/ping/a\\b'; : > "$CURL_STDIN"; B_ENV="$T/o9.env" run "$B" --offsite
[[ $RC -eq 0 && "$OUT" == *"must be an https URL"* && ! -s "$CURL_STDIN" ]] && ok "heartbeat: a URL containing a backslash is refused (it would alter the curl config)" || bad "heartbeat backslash (rc=$RC)"
B_ENV="$T/o8.env" run "$B"; [[ $RC -eq 0 ]] && ! grep -q 'offsite' "$DOCKER_LOG" && [[ "$(last_state)" == *'"offsite": "no"'* ]] && ok "off-site: without --offsite nothing off-site is touched even when it is configured" || bad "off-site: opt-in only (rc=$RC)"
B_ENV="$T/o7.env" run "$B" offsite-init
[[ $RC -eq 0 ]] && grep -qE 'offsite .*init --copy-chunker-params' "$DOCKER_LOG" && ok "off-site: offsite-init creates the remote repository with the local chunker parameters" || bad "offsite-init (rc=$RC)"
B_ENV="$T/o7.env" run "$B" offsite-pull "$T/pulled"
[[ $RC -eq 0 ]] && grep -qE 'offsite-pull .*init --copy-chunker-params' "$DOCKER_LOG" && grep -qE 'offsite-pull .*copy --no-lock' "$DOCKER_LOG" && ok "off-site: offsite-pull initialises a new local repository and copies every snapshot" || bad "offsite-pull (rc=$RC: ${OUT:0:200})"

# ================================================================ custody bundle (J6): credentials recoverable, never printed
C="$ROOT/scripts/custody.sh"; printf 'fake-custody-passphrase-0123456789\n' > "$T/cpass"; chmod 600 "$T/cpass"
printf 'POSTGRES_PASSWORD=fake-pg-password-0123\nMARKETPLACE_CREDENTIAL_KEYS=k1:fake-credential-key-abcdef\n' > "$T/stack2.env"
custody() { X=(CUSTODY_PASSPHRASE_FILE="${CP:-$T/cpass}"); S_ENV="$T/stack2.env" B_ENV="$T/o7.env" run "$C" "$@"; X=(); }
custody export "$T/bundle.enc"
if [[ $RC -eq 0 && -s "$T/bundle.enc" && "$(file_mode_of "$T/bundle.enc" 2>/dev/null || stat -f %Lp "$T/bundle.enc" 2>/dev/null || stat -c %a "$T/bundle.enc")" == 600 ]] && ! grep -aqE 'fake-(pg|credential|restic|offsite)|POSTGRES_PASSWORD' "$T/bundle.enc" && ! grep -qE 'fake-' <<<"$OUT"; then
  ok "custody: export writes one encrypted mode-600 bundle; no secret in the bundle bytes (encrypted) or in the output"
else bad "custody export (rc=$RC: ${OUT:0:200})"; fi
custody export "$T/bundle.enc"; [[ $RC -ne 0 && "$OUT" == *"refusing to overwrite"* ]] && ok "custody: an existing bundle is never overwritten" || bad "custody overwrite (rc=$RC)"
custody verify "$T/bundle.enc"; [[ $RC -eq 0 && "$OUT" == *"stack.env: current"* && "$OUT" == *"restic.password: current"* && "$OUT" == *"matches the live files"* ]] && ok "custody: verify names the files and reports them current" || bad "custody verify (rc=$RC: ${OUT:0:300})"
printf 'POSTGRES_PASSWORD=rotated\n' > "$T/stack2.env"; custody verify "$T/bundle.enc"; [[ $RC -eq 0 && "$OUT" == *"stack.env: DIFFERS"* ]] && ok "custody: verify flags a stack.env that changed since the export" || bad "custody stale (rc=$RC)"
printf 'POSTGRES_PASSWORD=fake-pg-password-0123\nMARKETPLACE_CREDENTIAL_KEYS=k1:fake-credential-key-abcdef\n' > "$T/stack2.env"
printf 'a-different-passphrase\n' > "$T/cwrong"; chmod 600 "$T/cwrong"; CP="$T/cwrong" custody verify "$T/bundle.enc"; CP=
[[ $RC -ne 0 && "$OUT" == *"wrong passphrase"* ]] && ok "custody: a wrong passphrase file is refused" || bad "custody wrong passphrase (rc=$RC)"
cp "$T/bundle.enc" "$T/tampered.enc"; python3 -I - "$T/tampered.enc" <<'PY'
import sys
b = bytearray(open(sys.argv[1], "rb").read()); b[40] ^= 1; open(sys.argv[1], "wb").write(b)
PY
custody verify "$T/tampered.enc"; [[ $RC -ne 0 && "$OUT" == *"changed or damaged"* ]] && ok "custody: a bundle with one flipped bit is refused before anything is decrypted (HMAC)" || bad "custody tamper (rc=$RC: ${OUT:0:200})"
head -c 100 "$T/bundle.enc" > "$T/short.enc"; custody verify "$T/short.enc"; [[ $RC -ne 0 ]] && ok "custody: a truncated bundle is refused" || bad "custody truncated"
custody restore "$T/bundle.enc" "$T/custody-out"
if [[ $RC -eq 0 && -f "$T/custody-out/stack.env" && -f "$T/custody-out/restic.password" && ! -e "$T/custody-out/MANIFEST.sha256" && "$(stat -f %Lp "$T/custody-out/stack.env" 2>/dev/null || stat -c %a "$T/custody-out/stack.env")" == 600 ]] && cmp -s "$T/custody-out/stack.env" "$T/stack2.env"; then
  ok "custody: restore puts the files back byte for byte at mode 600 in a new directory"
else bad "custody restore (rc=$RC: ${OUT:0:200})"; fi
custody restore "$T/bundle.enc" "$T/custody-out"; [[ $RC -ne 0 && "$OUT" == *"not empty"* ]] && ok "custody: restore refuses a non-empty directory" || bad "custody restore non-empty (rc=$RC)"
cp "$T/pw" "$T/cpass-same"; chmod 600 "$T/cpass-same"; CP="$T/cpass-same" custody export "$T/bundle2.enc"; CP=
[[ $RC -ne 0 && "$OUT" == *"must differ"* && ! -e "$T/bundle2.enc" ]] && ok "custody: a passphrase equal to the Restic password is refused (the bundle would protect nothing)" || bad "custody same passphrase (rc=$RC)"
chmod 644 "$T/cpass"; custody export "$T/bundle3.enc"; chmod 600 "$T/cpass"; [[ $RC -ne 0 && "$OUT" == *"group or others"* ]] && ok "custody: a group-readable passphrase file is refused" || bad "custody passphrase mode (rc=$RC)"

# ================================================================ init
I="$T/init1"; mkdir -p "$I"
X=("BACKUP_REPO_DIR=$I/repo" "BACKUP_PASSWORD_FILE=$I/pw" "SHIM_REPO=$I/repo"); B_ENV="$I/backup.env" run "$B" init; X=()
pwv="$(cat "$I/pw" 2>/dev/null)"
if [[ $RC -eq 0 && "$pwv" =~ ^[0-9a-f]{64}$ && "$(mode "$I/pw")" == 600 && "$(mode "$I/backup.env")" == 600 && -f "$I/repo/config" ]] \
   && ! grep -qF "$pwv" <<<"$OUT" && ! grep -qF "$pwv" "$I/backup.env" && grep -q 'write-probe' "$DOCKER_LOG"; then
  ok "init: creates backup.env and a 0600 password file (64 hex, not printed, not in backup.env), probes writability, initialises"
else bad "init first run (rc=$RC: ${OUT:0:300})"; fi
before="$(sum "$I/backup.env") $(sum "$I/pw")"
B_ENV="$I/backup.env" run "$B" init
[[ $RC -eq 0 && "$(sum "$I/backup.env") $(sum "$I/pw")" == "$before" && "$OUT" == *"already initialised"* ]] && no_docker \
  && ok "init: a second run is a no-op (nothing regenerated, no Docker call)" || bad "init second run (rc=$RC: $OUT)"
mv "$I/pw" "$I/pw.saved"; B_ENV="$I/backup.env" run "$B" init
refused "init: an initialised repository whose password file is gone is refused" "key custody"
[[ ! -f "$I/pw" ]] && ok "init: ... and no new password file is generated in its place" || bad "init regenerated a password for an existing repository"
mv "$I/pw.saved" "$I/pw"
J="$T/init2"; mkdir -p "$J/repo"; : > "$J/repo/not-restic"
X=("BACKUP_REPO_DIR=$J/repo" "BACKUP_PASSWORD_FILE=$J/pw"); B_ENV="$J/backup.env" run "$B" init; X=()
refused "init: a non-empty directory that is not a Restic repository is refused" "not empty and is not a Restic repository"
[[ ! -f "$J/pw" ]] && ok "init: ... and no password file is generated for it" || bad "init generated a password for a refused directory"
K="$T/init3"; mkdir -p "$K"
X=("BACKUP_REPO_DIR=$K/repo" "BACKUP_PASSWORD_FILE=$K/pw" "SHIM_FAIL=write-probe"); B_ENV="$K/backup.env" run "$B" init; X=()
[[ $RC -ne 0 && "$OUT" == *"chown 1000:1000"* ]] && ! grep -q ' backup init' "$DOCKER_LOG" && ok "init: a repository uid 1000 cannot write fails with the chown hint before restic init" || bad "init write probe (rc=$RC: $OUT)"
X=("BACKUP_REPO_DIR=$K/r2" "BACKUP_PASSWORD_FILE=$K/p2"); S_ENV="$T/absent-stack.env" B_ENV="$K/b2.env" run "$B" init; X=()
refused "init: a missing stack env is refused" "stack env file not found"
X=("BK_OPENSSL=/nonexistent/openssl" "BACKUP_REPO_DIR=$K/r3" "BACKUP_PASSWORD_FILE=$K/p3"); B_ENV="$K/b3.env" run "$B" init; X=()
refused "init: a missing openssl is refused" "openssl is required"
B_ENV="$ROOT/scripts/not-ignored.backup.tmp" run "$B" init
if [[ $RC -ne 0 && "$OUT" == *"not git-ignored"* && ! -f "$ROOT/scripts/not-ignored.backup.tmp" ]]; then ok "init: a non-ignored env file inside the repository is refused"; else bad "init non-ignored (rc=$RC)"; rm -f "$ROOT/scripts/not-ignored.backup.tmp"; fi
git -C "$ROOT" check-ignore -q infrastructure/docker/backup.env && git -C "$ROOT" check-ignore -q infrastructure/docker/backup.password \
  && ok "backup.env and backup.password are git-ignored" || bad "backup.env or backup.password is not git-ignored"

# ================================================================ restore.sh
run "$R" latest --target marketplace-manager; refused "restore: the live project name is refused" "live project"
run "$R" latest --target marketplace-manager --allow-existing-volumes; refused "restore: the live project is refused even with --allow-existing-volumes" "live project"
run "$R" --cleanup --target marketplace-manager; refused "restore: --cleanup of the live project is refused" "live project"
run "$R" latest --target prod-copy; refused "restore: a target not named mm-restore-* is refused" "mm-restore-"
run "$R" latest --target 'mm-restore-x;rm'; refused "restore: a target with shell characters is refused" "mm-restore-"
run "$R" latest --target mm-restore-; refused "restore: an empty suffix (mm-restore-) is refused" "mm-restore-"
run "$R" latest --target mm-restore-ABC; refused "restore: uppercase is refused" "mm-restore-"
run "$R" latest --target "mm-restore-$(printf 'a%.0s' $(seq 42))"; refused "restore: a 42-character suffix is refused" "mm-restore-"
run "$R" latest --target "mm-restore-$(printf 'a%.0s' $(seq 41))"
[[ "$OUT" != *"must be named"* && "$OUT" == *"not found"* ]] && ok "restore: a 41-character suffix passes the name guard" || bad "restore 41 chars (${OUT:0:200})"
run "$R" latest; refused "restore: a missing --target is refused" "--target"
run "$R" --target mm-restore-t1; refused "restore: a missing snapshot selector is refused" "required"
B_ENV="$T/nopw.env" run "$R" latest --target mm-restore-t1; refused "restore: a missing password file is refused" "BACKUP_PASSWORD_FILE is not set"
X=(SHIM_VOLUME_EXISTS=1); run "$R" latest --target mm-restore-t1; X=()
if [[ $RC -ne 0 && "$OUT" == *"already exists"* ]] && ! grep -qE 'down|run |up ' "$DOCKER_LOG"; then ok "restore: existing target volumes are refused, nothing started or removed"; else bad "restore existing volumes (rc=$RC, out: ${OUT:0:200})"; fi
X=(SHIM_VOLUME_EXISTS=1); run "$R" latest --target mm-restore-t1 --allow-existing-volumes; X=()
if [[ "$OUT" != *"already exists"* && "$OUT" == *"not found"* ]]; then ok "restore: --allow-existing-volumes passes the volume guard (next: images, never built or pulled)"; else bad "restore --allow-existing-volumes (${OUT:0:200})"; fi
grep -qE 'build|pull' "$DOCKER_LOG" && bad "restore built or pulled" || ok "restore: never builds or pulls images"
grep -qE -- '-p marketplace-manager' "$DOCKER_LOG" && bad "restore addressed the live project" || ok "restore: the live project is never addressed as a compose project"
run "$R" --cleanup --target mm-restore-t1
if [[ $RC -eq 0 ]] && grep -qE -- '-p mm-restore-t1 .*down -v --remove-orphans' "$DOCKER_LOG" && grep -q 'rmi mm-restore-t1-migrate:latest' "$DOCKER_LOG" \
   && ! grep -q 'marketplace-manager' "$DOCKER_LOG"; then ok "restore --cleanup: removes only the named throwaway project and its image tags"; else bad "restore --cleanup (rc=$RC)"; fi
X=(SHIM_IMAGES=1 'SHIM_FAIL=snapshots --json'); run "$R" latest --target mm-restore-t2 --keep; X=()
if [[ $RC -ne 0 && "$OUT" == *"kept; remove it with"* ]] && ! grep -q 'down -v' "$DOCKER_LOG"; then ok "restore --keep: a failed restore leaves the throwaway project and says how to remove it"; else bad "restore --keep (rc=$RC: ${OUT:0:200})"; fi
X=(SHIM_IMAGES=1 'SHIM_FAIL=snapshots --json'); run "$R" latest --target mm-restore-t2; X=()
if [[ $RC -ne 0 ]] && grep -qE -- '-p mm-restore-t2 .*down -v --remove-orphans' "$DOCKER_LOG" && ! grep -E 'down|rmi' "$DOCKER_LOG" | grep -qvE -- '-p mm-restore-t2 |rmi mm-restore-t2-'; then
  ok "restore: without --keep a failed restore removes its own throwaway project (and only it)"; else bad "restore failure cleanup (rc=$RC)"; fi

# Static guard: a volume-removing compose call may appear (outside comments) only inside restore.sh's validated cleanup_project and
# backup-smoke.sh's cleanup; backup.sh and upgrade.sh never contain one.
only_in_fn() { # file function-name
  awk -v fn="$2" '
    $0 ~ "^"fn"\\(\\) \\{" { inside=1 }
    !/^[[:space:]]*#/ && /(down -v|--volumes|volume rm)/ && !inside { bad=1 }
    inside && /^\}/ { inside=0 }
    END { exit bad }' "$1"
}
only_in_fn "$ROOT/scripts/restore.sh" cleanup_project && only_in_fn "$ROOT/scripts/backup-smoke.sh" cleanup \
  && ! grep -vE '^[[:space:]]*#' "$ROOT/scripts/backup.sh" "$ROOT/scripts/upgrade.sh" | grep -qE 'down -v|--volumes|volume rm' \
  && ok "volume removal appears only in restore.sh's validated cleanup_project and backup-smoke.sh's own cleanup" || bad "volume removal outside the validated cleanup functions"

# ================================================================ upgrade.sh: order and gates
cat > "$T/fake-backup.sh" <<'FB'
#!/usr/bin/env bash
echo "BACKUP-SCRIPT $*" >> "$DOCKER_LOG"; exit "${FAKE_BACKUP_RC:-0}"
FB
urun() { X=("UPGRADE_BACKUP_SCRIPT=$T/fake-backup.sh" "FAKE_BACKUP_RC=${FAKE_BACKUP_RC:-0}" ${UX[@]+"${UX[@]}"}); run "$U" "$@"; X=(); }
UX=()
B_ENV="$T/nopw.env" urun; refused "upgrade: refused before anything is stopped when the backup is not configured" "BACKUP_PASSWORD_FILE is not set"
B_ENV="$T/uninit.env" urun; refused "upgrade: refused when the repository is not initialised" "not initialised"
urun
order="$(grep -E ' build$| stop web worker|BACKUP-SCRIPT|run --rm --no-deps migrate| up -d --wait' "$DOCKER_LOG" | awk '{ if ($0 ~ /BACKUP/) print "backup"; else if ($0 ~ /stop web worker/) print "stop"; else if ($0 ~ /migrate/) print "migrate"; else if ($0 ~ / build$/) print "build"; else print "up" }' | paste -sd' ' -)"
[[ $RC -eq 0 && "$order" == "build stop backup migrate up" ]] && ok "upgrade: order is build, stop web+worker, backup, migrate, start" || bad "upgrade order: '$order' (rc=$RC)"
grep -q 'BACKUP-SCRIPT --assume-quiesced' "$DOCKER_LOG" && ok "upgrade: the backup runs as --assume-quiesced (web and worker are already stopped)" || bad "upgrade: backup flags"
FAKE_BACKUP_RC=1 urun
if [[ $RC -ne 0 ]] && ! grep -qE 'run --rm --no-deps migrate| up -d' "$DOCKER_LOG" && grep -q 'start web worker' "$DOCKER_LOG"; then ok "upgrade: a failed backup blocks the migration and restarts web and worker"; else bad "upgrade with a failing backup (rc=$RC)"; fi
UX=('SHIM_FAIL=run --rm --no-deps migrate'); urun; UX=()
[[ $RC -ne 0 && "$OUT" == *"migrate FAILED"* && "$OUT" == *"restore.sh"* ]] && ! grep -q ' up -d' "$DOCKER_LOG" && ok "upgrade: a failed migrate leaves the stack stopped and prints the restore hint" || bad "upgrade migrate failure (rc=$RC)"
UX=('SHIM_FAIL= up -d --wait'); urun; UX=()
[[ $RC -ne 0 && "$OUT" == *"start FAILED after a successful migrate"* && "$OUT" == *"restore.sh"* ]] && ok "upgrade: a failed start after migrate prints the restore hint" || bad "upgrade start failure (rc=$RC: ${OUT:0:200})"
UX=(UPGRADE_SKIP_BUILD=1); urun; UX=(); grep -qE ' build$' "$DOCKER_LOG" && bad "upgrade: UPGRADE_SKIP_BUILD ignored" || ok "upgrade: UPGRADE_SKIP_BUILD=1 skips the build"

# ================================================================ manifest: fixed keys, no secrets, refuses a leak
TOOL="$ROOT/scripts/lib/backup-tool.py"
printf 'public.products|3\npublic.product_images|2\ndrizzle.__drizzle_migrations|8\ngraphile_worker._private_jobs|1\n' > "$T/counts.tsv"
printf '8|1795885968093|abc123hash\n' > "$T/migrations.tsv"; printf 'true|27\n' > "$T/graphile.tsv"
printf '; header\n1; 2615 2200 SCHEMA - graphile_worker owner\n2; 1259 1 TABLE public products owner\n3; 0 1 TABLE DATA public products owner\n4; 1259 2 TABLE drizzle __drizzle_migrations owner\n' > "$T/toc.txt"
head -c 2048 /dev/zero > "$T/fake.dump"
mk() { env ${MKENV[@]+"${MKENV[@]}"} python3 -I "$TOOL" manifest --run-id R1 --created-at 2026-01-01T00:00:00Z --git-commit deadbeef --git-dirty false \
  --app-version 0.0.0 --database "${DB:-marketplace_dev}" --quiesced "${QUIESCED:-true}" --dump-file "$T/fake.dump" --dump-sha256 "$(printf 'a%.0s' $(seq 64))" \
  --toc "$T/toc.txt" --counts "$T/counts.tsv" --migrations "$T/migrations.tsv" --graphile "$T/graphile.tsv" --journal-count 8 \
  --storage-files 4 --storage-bytes 223000 --tool restic=restic-0.20.0 --out "${MOUT:-$T/manifest.json}"; }
MKENV=(RESTIC_PASSWORD=fake-restic-password-0123456789 POSTGRES_PASSWORD=fake-pg-password-0123 APP_DB_PASSWORD=fake-app-password-0123456789 CLERK_SECRET_KEY=clerk-fake-secret-0123456789abcdef)
rm -f "$T/manifest.json"; mk
if [[ -s "$T/manifest.json" ]] && ! grep -qE 'fake-(restic|pg|app|auth)' "$T/manifest.json" && ! grep -qiE 'password|secret|postgres://' "$T/manifest.json"; then ok "manifest: no secret values, password or secret keys, or database URLs"; else bad "manifest leaks"; fi
python3 -I - "$T/manifest.json" <<'PY' && ok "manifest: fixed top-level keys; counts (incl. graphile_worker tables), graphile and schemas recorded" || bad "manifest shape"
import json, sys
m = json.load(open(sys.argv[1]))
assert list(m) == ["schema_version","run_id","created_at","git","app_version","database","quiesced","dump","migrations","graphile_worker","row_counts","storage","tools"], list(m)
assert m["row_counts"]["public.products"] == 3 and m["row_counts"]["graphile_worker._private_jobs"] == 1 and m["migrations"]["count"] == 8
assert m["graphile_worker"] == {"present": True, "migrations": 27}
assert m["dump"]["schemas"] == ["drizzle","graphile_worker","public"], m["dump"]["schemas"]
assert m["storage"]["files"] == 4 and m["dump"]["bytes"] == 2048 and len(m["dump"]["sha256"]) == 64
PY
rm -f "$T/manifest.json"; DB="x-fake-restic-password-0123456789" mk 2>/dev/null; rc=$?
[[ $rc -eq 2 && ! -s "$T/manifest.json" ]] && ok "manifest: a secret from the environment in any field: refused, nothing written" || bad "manifest env secret refusal (rc=$rc)"
rm -f "$T/manifest.json"; DB="postgres://u:hunter2pw@h/db" mk 2>/dev/null; rc=$?
[[ $rc -eq 2 && ! -s "$T/manifest.json" ]] && ok "manifest: a database URL with a password is refused" || bad "manifest URL refusal (rc=$rc)"
# A secret that exists ONLY in an env file (not in the environment), and one only in the password file.
printf 'POSTGRES_PASSWORD=only-in-the-stack-env-file-77\n' > "$T/secret-stack.env"
MKENV=("STACK_ENV_FILE=$T/secret-stack.env"); rm -f "$T/manifest.json"; DB="db-only-in-the-stack-env-file-77" mk 2>/dev/null; rc=$?; MKENV=()
[[ $rc -eq 2 && ! -s "$T/manifest.json" ]] && ok "manifest: a secret present only in stack.env is refused" || bad "manifest stack.env secret (rc=$rc)"
printf 'only-in-the-password-file-88\n' > "$T/secret-pw"; printf 'BACKUP_PASSWORD_FILE=%s\n' "$T/secret-pw" > "$T/secret-backup.env"
MKENV=("BACKUP_ENV_FILE=$T/secret-backup.env"); rm -f "$T/manifest.json"; DB="x-only-in-the-password-file-88" mk 2>/dev/null; rc=$?; MKENV=()
[[ $rc -eq 2 && ! -s "$T/manifest.json" ]] && ok "manifest: the Restic password (read from the file named in backup.env) is refused" || bad "manifest password-file secret (rc=$rc)"
rm -f "$T/state.jsonl"; python3 -I "$TOOL" state --file "$T/state.jsonl" --run-id R1 --status ok --finished-at 2026-01-01T00:00:00Z --stage done --kv snapshot_id=abc
python3 -I "$TOOL" state --file "$T/state.jsonl" --run-id R2 --status failed --finished-at 2026-01-01T00:00:00Z --stage pg_dump
[[ "$(wc -l < "$T/state.jsonl" | tr -d ' ')" == 2 ]] && ok "state file: one JSON line per run (ok and failed)" || bad "state file"
env RESTIC_PASSWORD=fake-restic-password-0123456789 python3 -I "$TOOL" state --file "$T/state.jsonl" --run-id R3 --status ok --finished-at x --stage done --kv "k=fake-restic-password-0123456789" 2>/dev/null
[[ $? -eq 2 ]] && ok "state file: a secret value is refused" || bad "state secret"

# ================================================================ snapshot selection and restored-state comparison
cat > "$T/snaps.json" <<'J'
[{"id":"aaaa1111bbbb","short_id":"aaaa1111","time":"2026-01-01T00:00:00Z","tags":["marketplace","run:RUN-A"]},
 {"id":"cccc2222dddd","short_id":"cccc2222","time":"2026-01-02T00:00:00Z","tags":["marketplace","run:RUN-B"]},
 {"id":"eeee3333ffff","short_id":"eeee3333","time":"2026-01-03T00:00:00Z","tags":["other"]}]
J
pick() { python3 -I "$TOOL" pick --snapshots "$T/snaps.json" --selector "$1" 2>/dev/null; }
[[ "$(pick latest)" == "cccc2222dddd RUN-B" ]] && ok "pick: latest ignores snapshots without the marketplace tag" || bad "pick latest"
[[ "$(pick RUN-A)" == "aaaa1111bbbb RUN-A" && "$(pick cccc2222)" == "cccc2222dddd RUN-B" ]] && ok "pick: by run id and by snapshot id" || bad "pick by id"
pick nope >/dev/null; [[ $? -ne 0 ]] && ok "pick: an unknown selector fails" || bad "pick unknown"
QUIESCED=false MOUT="$T/m2.json" mk
cmp() { python3 -I "$TOOL" compare --manifest "$T/m2.json" --counts "$1" --migrations "$2"; }
out="$(cmp "$T/counts.tsv" "$T/migrations.tsv")"; [[ $? -eq 0 && "$out" != *FAIL* ]] && ok "compare: identical counts and migration state pass" || bad "compare pass"
printf 'public.products|3\npublic.product_images|1\ndrizzle.__drizzle_migrations|8\ngraphile_worker._private_jobs|1\n' > "$T/counts2.tsv"
out="$(cmp "$T/counts2.tsv" "$T/migrations.tsv")"; [[ $? -ne 0 && "$out" == *"product_images manifest=2 restored=1"* && "$out" == *"live writes"* ]] && ok "compare: a differing row count fails and names the table" || bad "compare row drift"
printf 'public.products|3\npublic.product_images|2\ndrizzle.__drizzle_migrations|8\ngraphile_worker._private_jobs|0\n' > "$T/counts4.tsv"
out="$(cmp "$T/counts4.tsv" "$T/migrations.tsv")"; [[ $? -ne 0 && "$out" == *"graphile_worker._private_jobs manifest=1 restored=0"* ]] && ok "compare: a graphile_worker job count drift fails" || bad "compare graphile drift"
printf 'public.products|3\ndrizzle.__drizzle_migrations|8\ngraphile_worker._private_jobs|1\n' > "$T/counts3.tsv"
out="$(cmp "$T/counts3.tsv" "$T/migrations.tsv")"; [[ $? -ne 0 ]] && ok "compare: a missing table fails" || bad "compare missing table"
printf '7|1795885968093|abc123hash\n' > "$T/mig2.tsv"; out="$(cmp "$T/counts.tsv" "$T/mig2.tsv")"; [[ $? -ne 0 && "$out" == *"migration state differs"* ]] && ok "compare: a different migration count fails" || bad "compare migration"
printf '8|1795885968093|otherhash\n' > "$T/mig3.tsv"; out="$(cmp "$T/counts.tsv" "$T/mig3.tsv")"; [[ $? -ne 0 ]] && ok "compare: a different last migration hash fails" || bad "compare hash"

# ================================================================ storage reconcile
REC="$ROOT/scripts/lib/storage-reconcile.sh"
S="$T/store"; mkdir -p "$S/originals/w/p" "$S/derivatives/w/p/i" "$S/tmp"
printf 'one' > "$S/originals/w/p/a.jpg"; printf 'twotwo' > "$S/originals/w/p/b.png"; printf 'thumb' > "$S/derivatives/w/p/i/thumb-320.jpg"
printf 'orphan' > "$S/originals/w/p/orphan.jpg"; printf 'half' > "$S/tmp/x.part"
rows() { printf 'originals/w/p/a.jpg|%s|3\noriginals/w/p/b.png|%s|6\nderivatives/w/p/i/thumb-320.jpg|%s|5\n' "$(sum "$S/originals/w/p/a.jpg")" "$(sum "$S/originals/w/p/b.png")" "$(sum "$S/derivatives/w/p/i/thumb-320.jpg")"; }
rows > "$T/rows.tsv"
recon() { out="$(TMPDIR="$T" sh "$REC" "$S" "$1" 2>&1)"; rc=$?; }
recon "$T/rows.tsv"
[[ $rc -eq 0 && "$out" == *"rows=3 files=4 invalid=0 missing=0 mismatched=0 orphans=1"* && "$out" == *"ORPHAN originals/w/p/orphan.jpg"* && -f "$S/originals/w/p/orphan.jpg" ]] && ok "reconcile: all rows verified, the orphan is reported and NOT deleted, tmp/ ignored" || bad "reconcile happy path (rc=$rc: $out)"
rm "$S/originals/w/p/b.png"; recon "$T/rows.tsv"
[[ $rc -eq 1 && "$out" == *"MISSING originals/w/p/b.png"* ]] && ok "reconcile: a row whose file is missing fails" || bad "reconcile missing (rc=$rc)"
printf 'twotwo' > "$S/originals/w/p/b.png"; printf 'TAMPER' > "$S/originals/w/p/a.jpg"; recon "$T/rows.tsv"
[[ $rc -eq 1 && "$out" == *"SIZE_MISMATCH originals/w/p/a.jpg"* ]] && ok "reconcile: a file with the wrong size fails" || bad "reconcile size (rc=$rc)"
printf 'ONE' > "$S/originals/w/p/a.jpg"; recon "$T/rows.tsv"
[[ $rc -eq 1 && "$out" == *"SHA_MISMATCH originals/w/p/a.jpg"* ]] && ok "reconcile: same size but different content (sha256) fails" || bad "reconcile sha (rc=$rc)"
printf 'one' > "$S/originals/w/p/a.jpg"; mv "$S/originals/w/p/b.png" "$T/b.png"; ln -s "$T/b.png" "$S/originals/w/p/b.png"; recon "$T/rows.tsv"
[[ $rc -eq 1 && "$out" == *"MISSING originals/w/p/b.png"* ]] && ok "reconcile: a symlink is not accepted as the file" || bad "reconcile symlink (rc=$rc)"
rm "$S/originals/w/p/b.png"; mv "$T/b.png" "$S/originals/w/p/b.png"
: > "$T/none.tsv"; recon "$T/none.tsv"
[[ $rc -eq 0 && "$out" == *"rows=0 files=4"*"orphans=4"* ]] && ok "reconcile: with no rows every file is an orphan (reported, rc 0)" || bad "reconcile no rows (rc=$rc: $out)"
printf 'outside' > "$T/outside.jpg"
invalid_ok=0
for k in '../outside.jpg' '/etc/passwd' 'originals/w/../../outside.jpg' "originals/w/p/a$(printf '\t')b.jpg" 'tmp/x.part' 'originals' 'other/w/p/a.jpg'; do
  printf '%s||\n' "$k" > "$T/bad.tsv"; recon "$T/bad.tsv"
  rest="$(grep -vE '^(ORPHAN |reconcile: )' <<<"$out")"
  if [[ $rc -eq 1 && "$out" == *"invalid=1 missing=0 mismatched=0"* && "$rest" == "INVALID_KEY row 1 (not read)" ]]; then invalid_ok=$((invalid_ok+1)); else bad "reconcile: key '$k' not rejected (rc=$rc: $out)"; fi
done
[[ $invalid_ok -eq 7 ]] && ok "reconcile: keys with '..', a leading '/', a control character, tmp/ or outside originals|derivatives are INVALID, never read or echoed"
printf 'originals/w/p/a.jpg|x|3|extra\n' > "$T/bad.tsv"; recon "$T/bad.tsv"
[[ $rc -eq 1 && "$out" == *"invalid=1"* ]] && ok "reconcile: a line with a '|' inside a field (4 fields) is INVALID" || bad "reconcile pipe (rc=$rc: $out)"

# ================================================================ recovery.sh (task H03): usage is refused before Docker
RV="$ROOT/scripts/recovery.sh"
for bad_args in "" "bogus" "status extra" "restart extra" "restart --confirm" "on --confirm" "fetch --confirm" "resume --nope" "resume --confirm extra" "--confirm"; do
  # shellcheck disable=SC2086
  run "$RV" $bad_args; refused "recovery.sh '$bad_args' is refused with the usage line" "usage: recovery.sh"
done
# The one command that can switch writes back on must carry the flag through to the worker image, and nothing else may start.
run "$RV" resume --confirm
[[ "$(grep -c 'run --rm --no-deps -T worker node dist/recovery.js resume --confirm' "$DOCKER_LOG")" -eq 1 && "$(wc -l < "$DOCKER_LOG" | tr -d ' ')" -eq 1 ]] && ok "recovery.sh resume --confirm runs exactly one one-off worker container with the flag" || bad "recovery.sh docker calls: $(cat "$DOCKER_LOG")"
run "$RV" status
grep -q 'worker node dist/recovery.js status$' "$DOCKER_LOG" && ok "recovery.sh status runs the status command in a one-off worker container" || bad "recovery.sh status call"

# ================================================================ compose.backup.yaml mutation test (docker compose CLI only, no daemon)
mout="$(bash "$ROOT/scripts/check-compose-mutation-test.sh" 2>&1)"; mrc=$?
mline="$(tail -1 <<<"$mout")"
if [[ $mrc -eq 0 && "$mline" == "mutation: all "*" passed" ]]; then ok "compose.backup.yaml invariants: $mline (scripts/check-compose-mutation-test.sh)"
else bad "mutation test: $mline"; grep '^FAIL' <<<"$mout" | head -10; fi

echo
if [[ $fails -eq 0 ]]; then echo "backup: all $passes passed"; else echo "backup: $fails failed, $passes passed"; exit 1; fi
