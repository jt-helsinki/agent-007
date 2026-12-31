#!/usr/bin/env bash
# Restore drill (task I06): restores a backup run into a THROWAWAY compose project and verifies it. Never touches the live stack.
#   bash scripts/restore.sh <run-id|snapshot-id|latest> --target mm-restore-<name> [--allow-existing-volumes] [--keep]
#   bash scripts/restore.sh --cleanup --target mm-restore-<name>      remove a kept throwaway project (its own containers, volumes, image tags)
# The target must be named mm-restore-*, must not be the live project, and its volumes must not exist yet (unless
# --allow-existing-volumes). The throwaway project has its own volumes, NO published ports and an internal-only network, and uses
# freshly generated random passwords (the restored copy never shares the live credentials).
# Steps: resolve the snapshot -> restore the dump (sha256 checked against the manifest) with pg_restore --no-privileges ->
# check migration state and row counts (public, drizzle, graphile_worker) against the manifest -> make the cluster role marketplace_app
# real with the existing ensure-app-role step (the migrate image) -> restore the storage files -> start the worker (releases stale
# locks) -> verify (graphile_worker present, the app role authenticates over the compose network, no stale locks, storage reconcile:
# rows -> stat + size + sha256, orphan files reported, never deleted).
# --keep leaves the restored copy (personal data, password hashes, sessions) on this machine until --cleanup: remove it promptly.
# Images: the local images <prefix>-migrate and <prefix>-worker (prefix RESTORE_SOURCE_IMAGES, default the live project name) are
# tagged for the throwaway project; nothing is built or pulled. Test seams: see scripts/lib/backup-common.sh.
set -euo pipefail
umask 077
# shellcheck source=lib/backup-common.sh
source "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib/backup-common.sh"
cd "$BK_ROOT"

selector=""; target=""; allow_existing=no; keep=no; cleanup_only=no
while [[ $# -gt 0 ]]; do
  case "$1" in
    --target) [[ $# -ge 2 ]] || die "--target needs a value"; target="$2"; shift ;;
    --allow-existing-volumes) allow_existing=yes ;;
    --keep) keep=yes ;;
    --cleanup) cleanup_only=yes ;;
    -h|--help) sed -n '2,17p' "${BASH_SOURCE[0]}"; exit 0 ;;
    -*) die "unknown option: $1" ;;
    *) [[ -z "$selector" ]] || die "only one snapshot or run id"; selector="$1" ;;
  esac
  shift
done

# ---- refusals (before any Docker call)
[[ -n "$target" ]] || die "--target <throwaway project name> is required"
[[ "$target" != "$LIVE_PROJECT" ]] || die "refusing: '$target' is the live project. Restores go into a throwaway project, never the live stack."
[[ "$target" =~ ^mm-restore-[a-z0-9][a-z0-9-]{0,40}$ ]] || die "refusing: the target must be named mm-restore-<letters, digits, dashes>"
[[ "$cleanup_only" == yes || -n "$selector" ]] || die "a run id, snapshot id or 'latest' is required"
preflight_backup

VOL_PG="${target}_marketplace_pgdata"; VOL_ST="${target}_app_storage"
PREFIX="${RESTORE_SOURCE_IMAGES:-$LIVE_PROJECT}"
rcompose() { # throwaway project only; the name is validated above
  (cd "$BK_ROOT" && docker compose --progress quiet -p "$target" --env-file "$TENV" --env-file "$BACKUP_ENV_FILE" -f compose.yaml -f compose.backup.yaml --profile restore "$@")
}
cleanup_project() {
  [[ "$target" =~ ^mm-restore-[a-z0-9][a-z0-9-]{0,40}$ && "$target" != "$LIVE_PROJECT" ]] || die "refusing cleanup of '$target'"
  # Only this project's own containers, networks and volumes (compose -p), plus the image tags this script created for it.
  rcompose down -v --remove-orphans >/dev/null 2>&1 || true
  for s in migrate worker; do docker rmi "$target-$s:latest" >/dev/null 2>&1 || true; done
}

W="$(mktemp -d)"; TENV="$W/throwaway.env"
cleanup_files() { rm -f "$W/throwaway.env" "$W/marketplace.dump" "$W/manifest.json" "$W/snapshots.json" "$W/counts.tsv" "$W/migrations.tsv" "$W/rows.tsv" "$W/reconcile.out"; rmdir "$W" 2>/dev/null || true; }
fails=0
ok() { echo "PASS $1"; }
bad() { echo "FAIL $1"; fails=$((fails + 1)); }
finish() {
  local rc=$?
  if [[ "$cleanup_started" == yes && "$keep" == no ]]; then cleanup_project; echo "throwaway project $target removed"; fi
  if [[ "$cleanup_started" == yes && "$keep" == yes ]]; then echo "throwaway project $target kept; remove it with: bash scripts/restore.sh --cleanup --target $target"; fi
  cleanup_files
  exit $rc
}
cleanup_started=no
trap finish EXIT

if [[ "$cleanup_only" == yes ]]; then
  printf 'POSTGRES_PASSWORD=x\nAPP_DB_PASSWORD=x\nAPP_URL=http://127.0.0.1:9\n' > "$TENV"
  cleanup_project; echo "throwaway project $target removed"; exit 0
fi

# Existing volumes of the target: refuse (they might hold something that is not a fresh restore).
if [[ "$allow_existing" == no ]]; then
  for v in "$VOL_PG" "$VOL_ST"; do
    if docker volume inspect "$v" >/dev/null 2>&1; then die "refusing: volume $v already exists. Pick another --target, or pass --allow-existing-volumes if you know it is a leftover throwaway."; fi
  done
fi
for s in migrate worker; do
  docker image inspect "$PREFIX-$s:latest" >/dev/null 2>&1 || die "local image $PREFIX-$s:latest not found. Nothing is built or pulled automatically; build it first (pnpm stack:up) or set RESTORE_SOURCE_IMAGES."
done
docker image inspect "$RESTIC_IMAGE" >/dev/null 2>&1 || die "local image $RESTIC_IMAGE not found (not pulled automatically)"

# Throwaway credentials: random, never printed, never the live ones.
{
  echo "POSTGRES_PASSWORD=$(openssl rand -hex 16)"
  echo "APP_DB_PASSWORD=$(openssl rand -hex 24)"
  echo "APP_URL=http://127.0.0.1:9"
} > "$TENV"

rrestic() { rcompose run --rm --no-deps -T restic-restore "$@"; }
rrestic_ro() { rrestic --no-lock "$@"; }   # read commands: the repository mount is read-only, so no lock file may be written

echo "== resolve snapshot"
# `restic snapshots` needs only the repository; project volumes are created lazily by compose run, so mark cleanup first.
cleanup_started=yes
rrestic_ro snapshots --json --host marketplace --tag marketplace > "$W/snapshots.json" || die "could not read the repository"
read -r SNAP RUN_ID < <(python3 -I "$BK_TOOL" pick --snapshots "$W/snapshots.json" --selector "$selector") || die "no unique snapshot for '$selector'"
echo "snapshot ${SNAP:0:8}, run $RUN_ID"

rrestic_ro dump "$SNAP" /staging/manifest.json > "$W/manifest.json" || die "manifest not found in the snapshot"
rrestic_ro dump "$SNAP" /staging/marketplace.dump > "$W/marketplace.dump" || die "dump not found in the snapshot"
DBNAME="$(python3 -I -c 'import json,sys;print(json.load(open(sys.argv[1]))["database"])' "$W/manifest.json")"
[[ "$DBNAME" =~ ^[a-z_][a-z0-9_]{0,62}$ ]] || die "unexpected database name in the manifest"
WANT_SHA="$(python3 -I -c 'import json,sys;print(json.load(open(sys.argv[1]))["dump"]["sha256"])' "$W/manifest.json")"
[[ "$(sha256_of "$W/marketplace.dump")" == "$WANT_SHA" ]] && ok "dump sha256 matches the manifest" || { bad "dump sha256 differs from the manifest"; exit 1; }
echo "POSTGRES_DB=$DBNAME" >> "$TENV"

echo "== start the throwaway database"
for s in migrate worker; do docker tag "$PREFIX-$s:latest" "$target-$s:latest"; done
rcompose up -d --no-build --pull never --wait postgres >/dev/null || die "the throwaway postgres did not become healthy"
trc() { rcompose exec -T postgres "$@"; }
ok "restored into postgres on $(trc uname -m 2>/dev/null | tr -d '\r')"

echo "== restore the dump"
# A single-database dump carries no cluster roles, but Graphile Worker's row level security POLICIES name marketplace_app, so the
# role must exist before pg_restore. A bare placeholder is enough (no login, no password, no grants); the existing ensure-app-role
# step below turns it into the real least-privilege role (ALTER ROLE ... LOGIN, password, all grants). --no-privileges skips the
# dumped GRANTs, which ensure-app-role reapplies.
owner_psql rcompose "create role marketplace_app nologin" >/dev/null || { bad "could not create the placeholder role"; exit 1; }
trc sh -c 'exec pg_restore --no-privileges --no-owner --exit-on-error -U "$POSTGRES_USER" -d "$POSTGRES_DB"' < "$W/marketplace.dump" \
  || { bad "pg_restore failed"; exit 1; }
ok "pg_restore completed"
owner_psql rcompose "$SQL_COUNTS" > "$W/counts.tsv"
owner_psql rcompose "$SQL_MIGRATIONS" > "$W/migrations.tsv"
python3 -I "$BK_TOOL" compare --manifest "$W/manifest.json" --counts "$W/counts.tsv" --migrations "$W/migrations.tsv" > "$W/reconcile.out" || true
while IFS= read -r l; do case "$l" in PASS*) ok "${l#PASS }" ;; *) bad "${l#FAIL }" ;; esac; done < "$W/reconcile.out"

echo "== make the app role real (existing ensure-app-role step in the migrate image)"
if rcompose run --rm --no-deps migrate > "$W/reconcile.out" 2>&1; then ok "migrate --ensure-app-role: $(tr '\n' ';' < "$W/reconcile.out" | sed 's/;$//')"; else bad "migrate --ensure-app-role failed: $(tail -3 "$W/reconcile.out" | tr '\n' ' ')"; exit 1; fi

echo "== restore the storage files"
# A fresh named volume is root-owned: hand it to uid 1000 (one capability, this one command), then restore as uid 1000.
rcompose run --rm --no-deps -T --user 0 --cap-add CHOWN --entrypoint chown restic-restore 1000:1000 /data/storage || { bad "could not prepare the storage volume"; exit 1; }
rrestic_ro restore "$SNAP:/data/storage" --target /data/storage > "$W/reconcile.out" 2>&1 || { tail -3 "$W/reconcile.out"; bad "restic restore of the storage failed"; exit 1; }
rcompose run --rm --no-deps -T --entrypoint sh restic-restore -c 'mkdir -p -m 700 /data/storage/tmp && echo ok' >/dev/null && ok "storage restored (tmp/ recreated empty)"

echo "== recovery mode ON in the restored copy (H03): a restore must never come up able to write to a marketplace"
# Before the worker starts, so no held command can run. The worker image's own recovery command writes it (as the app role, audited; `restart` also resets the start time, because a backup taken while recovery was on carries the old one); a copy with no
# workspace yet has nothing to protect and says so.
REC_OUT="$(rcompose run --rm --no-deps -T worker node dist/recovery.js restart 2>&1)" && ok "$(printf '%s' "$REC_OUT" | tail -1)" || { bad "could not switch recovery mode on: $(printf '%s' "$REC_OUT" | tail -1)"; exit 1; }
echo "== start the worker (throwaway network is internal-only; no published ports)"
LOCKED_BEFORE="$(owner_psql rcompose "select count(*) from graphile_worker.jobs where locked_at is not null" 2>/dev/null || echo "n/a")"
rcompose up -d --no-build --pull never --wait worker >/dev/null && ok "worker healthy" || bad "worker did not become healthy"
LOCKED_AFTER="$(owner_psql rcompose "select count(*) from graphile_worker.jobs where locked_at is not null" 2>/dev/null || echo "n/a")"
[[ "$LOCKED_AFTER" == 0 ]] && ok "no locked jobs after worker start (before: $LOCKED_BEFORE)" || bad "locked jobs after worker start: $LOCKED_AFTER (before: $LOCKED_BEFORE)"

echo "== verify"
[[ "$(owner_psql rcompose "select (to_regnamespace('graphile_worker') is not null)::text")" == true ]] && ok "graphile_worker schema present" || bad "graphile_worker schema missing"
JOBS="$(owner_psql rcompose "select count(*) from graphile_worker.jobs" 2>/dev/null || echo n/a)"
echo "info graphile_worker.jobs rows: $JOBS"
# The app role must authenticate the way the application does: from the worker container, over the throwaway project's internal
# compose network, with the worker's own DATABASE_URL (role marketplace_app, its password). A second connection with a WRONG password
# must be refused (SQLSTATE 28P01), which proves the network path requires the password (pg_hba scram-sha-256, not trust). Prints
# only the role name and booleans, never the URL or the password.
APPCHK="$(rcompose exec -T worker node -e '
const { Client } = require("pg")
;(async () => {
  const url = process.env.DATABASE_URL
  const c = new Client({ connectionString: url })
  await c.connect()
  const r = await c.query("select current_user as u, inet_server_addr() is not null as tcp, (select count(*) from public.products)::int as p, (select count(*) from graphile_worker.jobs)::int as j")
  await c.end()
  const wrong = new URL(url); wrong.password = "wrong-" + "x".repeat(24)
  let refused = false
  try { const b = new Client({ connectionString: wrong.toString() }); await b.connect(); await b.end() } catch (e) { refused = e.code === "28P01" }
  console.log(JSON.stringify({ user: r.rows[0].u, tcp: r.rows[0].tcp, refused }))
})().catch((e) => { console.log(JSON.stringify({ error: String(e.code || e.name) })); process.exit(1) })' 2>/dev/null || true)"
echo "info app role check: $APPCHK"
[[ "$APPCHK" == '{"user":"marketplace_app","tcp":true,"refused":true}' ]] \
  && ok "app role marketplace_app authenticates over the compose network with its password and reads public and graphile_worker; a wrong password is refused" \
  || bad "app role check over the compose network failed"

# Recovery mode (H03): the restored copy must be ON (or have no workspace yet, so nothing that could write).
REC_NOW="$(owner_psql rcompose "select coalesce((select value->>'active' from settings where key = 'recovery.mode'), case when exists (select 1 from workspaces) then 'missing' else 'no-workspace' end)" 2>/dev/null || echo error)"
case "$REC_NOW" in
  true) ok "recovery mode is ON in the restored copy: external writes are off until an explicit resume" ;;
  no-workspace) ok "the restored copy has no workspace yet: nothing that could write to a marketplace" ;;
  *) bad "recovery mode is not on in the restored copy ($REC_NOW)" ;;
esac

REC_STATUS="$(rcompose run --rm --no-deps -T worker node dist/recovery.js status 2>&1 || true)"
printf '%s\n' "$REC_STATUS" | sed 's/^/     /'
# Writes cannot be switched back on by accident: a resume without --confirm is refused (exit 1), with the checklist printed.
if [[ "$REC_NOW" == true ]]; then
  if REC_RES="$(rcompose run --rm --no-deps -T worker node dist/recovery.js resume 2>&1)"; then bad "resume without --confirm was accepted"; else
    [[ "$REC_RES" == *"refused: add --confirm"* || "$REC_RES" == *"refused: the checklist is not complete"* ]] && ok "resume without --confirm is refused in the restored copy" || bad "resume refusal not recognised"
  fi
fi
# Storage reconcile: every row's file (stat, size, sha256); files without a row are reported as orphans, never deleted.
owner_psql rcompose "select storage_key, sha256, bytes::text from product_images union all select v->>'key', v->>'sha256', v->>'bytes' from product_images, jsonb_array_elements(variants) v" > "$W/rows.tsv"
RC_OUT="$(docker run --rm --network none --read-only --tmpfs /tmp --cap-drop ALL --security-opt no-new-privileges:true --user 1000:1000 --entrypoint sh \
     -v "${VOL_ST}:/data/storage:ro" -v "$BK_ROOT/scripts/lib/storage-reconcile.sh:/reconcile.sh:ro" -v "$W/rows.tsv:/rows.tsv:ro" \
     "$RESTIC_IMAGE" -c 'sh /reconcile.sh /data/storage /rows.tsv'; echo "rc=$?")"
echo "$RC_OUT" | grep -v "^rc=" | sed "s/^/     /"
[[ "$RC_OUT" == *"rc=0" ]] && ok "storage reconcile: every row has its file with the stored size and sha256" || bad "storage reconcile found missing or mismatching files"
M_FILES="$(python3 -I -c 'import json,sys;print(json.load(open(sys.argv[1]))["storage"]["files"])' "$W/manifest.json")"
R_FILES="$(docker run --rm --network none --read-only --tmpfs /tmp --cap-drop ALL --user 1000:1000 --entrypoint sh -v "${VOL_ST}:/data/storage:ro" "$RESTIC_IMAGE" -c 'find /data/storage -path /data/storage/tmp -prune -o -type f -print | wc -l' | tr -d ' ')"
[[ "$R_FILES" -ge "$M_FILES" ]] && ok "restored storage files ($R_FILES) >= manifest ($M_FILES): files are only added between manifest and snapshot" || bad "restored storage has fewer files ($R_FILES) than the manifest ($M_FILES)"

echo
echo "info restore duration: ${SECONDS}s (the whole script: dump, files, worker start and every check)"
if [[ $fails -eq 0 ]]; then echo "RESTORE VERIFIED (run $RUN_ID) in throwaway project $target"; else echo "RESTORE NOT VERIFIED: $fails check(s) failed"; exit 1; fi
