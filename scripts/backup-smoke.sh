#!/usr/bin/env bash
# Manual end-to-end backup/restore smoke test (task I06). Needs Docker; NOT part of scripts/check.sh (like stack-smoke.sh).
#   bash scripts/backup-smoke.sh
# Builds (from local base images, never pulling) or reuses the migrate and worker images for a throwaway SOURCE project
# mm-bsmoke-<pid>, seeds it with synthetic data (a workspace, a product, two originals and a derivative with matching rows, one orphan
# file without a row, a tmp/ leftover, a job left locked by a "dead worker"), initialises a throwaway Restic repository and password
# file in a temp directory, runs scripts/backup.sh against the source project, then scripts/restore.sh into mm-restore-bsmoke-<pid>
# and requires RESTORE VERIFIED with the expected evidence. Cleans up ONLY what it created: both projects' containers, networks and
# volumes, the image tags it made, and its temp directory. Never touches the live project.
# SMOKE_OFFSITE=1 (task H02): also starts a local SFTP server container (atmoz/sftp:alpine, pinned below; pulled if absent), gives the
# source project an off-site repository on it, runs `backup.sh --offsite`, pulls it into a NEW directory (`offsite-pull`) and restores
# FROM THAT COPY with the off-site password. Off by default because it needs that image and a free local port.
# SMOKE_NEW_HOST_PLATFORM=linux/amd64 (task H02 follow-up): after the normal restore, simulate a NEW HOST of another architecture. The credential
# custody bundle is exported and restored into a new directory, the migrate and worker images are rebuilt for that platform (emulated when it
# differs from this machine), and the backup (made natively) is restored under DOCKER_DEFAULT_PLATFORM using the custody-restored
# stack.env, backup.env and Restic password (the repository directory is the one the first backup wrote). Needs the Postgres and Restic base images for that platform: they are pulled with --platform (the
# containerd image store keeps both variants; nothing is replaced). Slow when emulated.
# BACKUP_SMOKE_IMAGES=<prefix>: reuse existing local images <prefix>-migrate:latest and <prefix>-worker:latest instead of building.
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
SRC="mm-bsmoke-$$"; DST="mm-restore-bsmoke-$$"
T="$(mktemp -d)"; chmod 700 "$T"
fails=0
ok() { echo "ok   $1"; }
bad() { echo "FAIL $1"; fails=$((fails+1)); }
umask 077
cat > "$T/src.env" <<E
POSTGRES_PASSWORD=$(openssl rand -hex 16)
APP_DB_PASSWORD=$(openssl rand -hex 24)
APP_URL=http://127.0.0.1:9
POSTGRES_DB=marketplace_dev
E
openssl rand -hex 32 > "$T/restic.password"; chmod 600 "$T/restic.password"
printf 'BACKUP_REPO_DIR=%s\nBACKUP_PASSWORD_FILE=%s\n' "$T/repo" "$T/restic.password" > "$T/backup.env"
C() { docker compose --progress quiet -p "$SRC" --env-file "$T/src.env" -f compose.yaml "$@"; }
cleanup() {
  # Only this script's own projects (validated names), image tags and temp directory.
  [[ "$SRC" =~ ^mm-bsmoke-[0-9]+$ && "$DST" =~ ^mm-restore-bsmoke-[0-9]+$ ]] || { echo "refusing cleanup: unexpected project names" >&2; return; }
  C down -v --remove-orphans >/dev/null 2>&1
  STACK_ENV_FILE="$T/src.env" BACKUP_ENV_FILE="$T/backup.env" bash scripts/restore.sh --cleanup --target "$DST" >/dev/null 2>&1
  [[ -n "${SFTP:-}" ]] && { docker rm -f "$SFTP" >/dev/null 2>&1; docker volume rm "$SFTP-data" >/dev/null 2>&1; }
  for s in migrate worker; do docker rmi "$SRC-$s:latest" "$SRC-nh-$s:latest" >/dev/null 2>&1; done
  [[ -n "${NH_COMPOSE:-}" ]] && docker compose --progress quiet -p "$SRC-nh" --env-file "$T/src.env" -f compose.yaml down -v --remove-orphans >/dev/null 2>&1
  [[ "$T" == */tmp.* ]] && rm -rf -- "$T"
}
trap cleanup EXIT

# Images: reuse (tag) or build from the current Dockerfile without pulling base images.
if [[ -n "${BACKUP_SMOKE_IMAGES:-}" ]]; then
  for s in migrate worker; do docker tag "$BACKUP_SMOKE_IMAGES-$s:latest" "$SRC-$s:latest" || { echo "image $BACKUP_SMOKE_IMAGES-$s:latest not found"; exit 1; }; done
  echo "note: reusing $BACKUP_SMOKE_IMAGES-* images"
else
  C build migrate worker > "$T/build.log" 2>&1 || { echo "build failed"; tail -20 "$T/build.log"; exit 1; }
fi

# Source project: postgres, migrate (schema, graphile_worker, app role), worker (creates node-owned storage, writes the files).
C up -d --no-build --pull never --wait postgres >/dev/null 2>&1 && ok "source postgres up" || { bad "source postgres up"; exit 1; }
C run --rm --no-deps migrate >/dev/null 2>&1 && ok "source migrated (incl. graphile_worker and the app role)" || { bad "source migrate"; exit 1; }
C up -d --no-build --pull never --wait worker >/dev/null 2>&1 && ok "source worker up" || { bad "source worker up"; exit 1; }
PSQL() { C exec -T postgres sh -c 'exec psql -X -At -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "$0"' "$1"; }
WS="$(PSQL "insert into workspaces(name, default_currency) values ('smoke','EUR') returning id" | head -1)"
PR="$(PSQL "insert into products(workspace_id, sku, original_title, currency) values ('$WS','SMOKE-1','Smoke product','EUR') returning id" | head -1)"
FILES="$(C exec -T -e WS="$WS" -e PR="$PR" worker node -e '
const fs = require("fs"), crypto = require("crypto"), path = require("path"), root = "/data/storage"
function put(key, len) {
  const f = path.join(root, key); fs.mkdirSync(path.dirname(f), { recursive: true, mode: 0o700 })
  const b = crypto.randomBytes(len); fs.writeFileSync(f, b, { mode: 0o600 })
  return { key, sha: crypto.createHash("sha256").update(b).digest("hex"), len }
}
const ws = process.env.WS, pr = process.env.PR
const o1 = put(`originals/${ws}/${pr}/${crypto.randomUUID()}.jpg`, 150000)
const o2 = put(`originals/${ws}/${pr}/${crypto.randomUUID()}.png`, 64000)
const d1 = put(`derivatives/${ws}/${pr}/${crypto.randomUUID()}/thumb-320.jpg`, 8000)
put(`originals/${ws}/${pr}/${crypto.randomUUID()}.jpg`, 1000)
fs.mkdirSync(path.join(root, "tmp"), { recursive: true, mode: 0o700 }); fs.writeFileSync(path.join(root, "tmp", "half.part"), "partial", { mode: 0o600 })
console.log(JSON.stringify([o1, o2, d1]))')"
python3 -I - "$FILES" "$WS" "$PR" > "$T/rows.sql" <<'PY'
import json, sys
o1, o2, d1 = json.loads(sys.argv[1]); ws, pr = sys.argv[2], sys.argv[3]
v = json.dumps([{"variant": "thumb-320", "key": d1["key"], "mime": "image/jpeg", "bytes": d1["len"], "sha256": d1["sha"]}])
print(f"insert into product_images(workspace_id, product_id, storage_key, sha256, mime, bytes, is_primary, upload_state, variants) values "
      f"('{ws}','{pr}','{o1['key']}','{o1['sha']}','image/jpeg',{o1['len']},true,'uploaded','{v}'::jsonb), "
      f"('{ws}','{pr}','{o2['key']}','{o2['sha']}','image/png',{o2['len']},false,'uploaded','[]'::jsonb);")
PY
C exec -T postgres sh -c 'exec psql -X -q -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB"' < "$T/rows.sql" && ok "seeded 2 image rows (one with a derivative) and 4 files (one orphan) + tmp/" || bad "seed rows"
C stop worker >/dev/null 2>&1
PSQL "select graphile_worker.add_job('system.ping', '{\"note\":\"smoke\"}'::json)" >/dev/null
PSQL "update graphile_worker._private_jobs set locked_at = now(), locked_by = 'dead-worker-smoke'" >/dev/null
[[ "$(PSQL 'select count(*) from graphile_worker.jobs where locked_at is not null')" == 1 ]] && ok "one job left locked by a dead worker" || bad "stale lock seed"

# Backup: init a throwaway repository, then one run against the source project.
B=(env STACK_ENV_FILE="$T/src.env" BACKUP_ENV_FILE="$T/backup.env" BACKUP_STATE_DIR="$T/state" BACKUP_COMPOSE_PROJECT="$SRC")
"${B[@]}" bash scripts/backup.sh init > "$T/init.log" 2>&1 && ok "backup.sh init (repository, password file, uid 1000 write probe)" || { bad "backup.sh init"; cat "$T/init.log"; exit 1; }
OFF=()
if [[ "${SMOKE_OFFSITE:-0}" == 1 ]]; then
  SFTP="mm-bsmoke-sftp-$$"; OFF=(--offsite)
  ssh-keygen -q -t ed25519 -N '' -f "$T/offsite.key" && chmod 600 "$T/offsite.key"
  openssl rand -hex 32 > "$T/offsite.password"; chmod 600 "$T/offsite.password"
  docker volume create "$SFTP-data" >/dev/null
  docker run --rm --entrypoint chown -v "$SFTP-data:/d" atmoz/sftp:alpine 1001:100 /d   # the sftp user (uid 1001) must own the upload directory
  docker run -d --name "$SFTP" -p 127.0.0.1::22 -v "$T/offsite.key.pub:/home/u/.ssh/keys/id.pub:ro" -v "$SFTP-data:/home/u/upload" atmoz/sftp:alpine u::1001 >/dev/null || { bad "could not start the SFTP server"; exit 1; }
  PORT="$(docker port "$SFTP" 22/tcp | head -1 | sed 's/.*://')"
  for _ in $(seq 1 30); do ssh-keyscan -p "$PORT" -t ed25519 127.0.0.1 > "$T/scan" 2>/dev/null; [[ -s "$T/scan" ]] && break; sleep 1; done
  [[ -s "$T/scan" ]] || { bad "the SFTP server did not answer"; exit 1; }
  sed "s/^[^ ]* /[host.docker.internal]:$PORT /" "$T/scan" > "$T/known_hosts"
  {
    echo "BACKUP_OFFSITE_REPO=sftp://u@host.docker.internal:$PORT//upload/repo"
    echo "BACKUP_OFFSITE_PASSWORD_FILE=$T/offsite.password"; echo "BACKUP_OFFSITE_KEY_FILE=$T/offsite.key"; echo "BACKUP_OFFSITE_KNOWN_HOSTS=$T/known_hosts"
  } >> "$T/backup.env"
  "${B[@]}" bash scripts/backup.sh offsite-init > "$T/offinit.log" 2>&1 && ok "backup.sh offsite-init (SFTP repository created)" || { bad "offsite-init"; cat "$T/offinit.log"; exit 1; }
fi
"${B[@]}" bash scripts/backup.sh ${OFF[@]+"${OFF[@]}"} > "$T/backup.log" 2>&1 && ok "backup.sh: $(grep -E '^snapshot ' "$T/backup.log")" || { bad "backup.sh"; cat "$T/backup.log"; exit 1; }
grep -q '"status": "ok"' "$T/state/backups.jsonl" && ok "state file records the run as ok" || bad "state file"
grep -qF -f "$T/restic.password" "$T/backup.log" "$T/init.log" "$T/state/backups.jsonl" && bad "the Restic password appeared in an output" || ok "the Restic password appears in no output or state file"

# Restore into a throwaway project and require the verification to pass with the expected evidence.
LOSS_AT="$(date +%s)"   # the simulated host loss: the restore starts now
RESTORE_SOURCE_IMAGES="$SRC" STACK_ENV_FILE="$T/src.env" BACKUP_ENV_FILE="$T/backup.env" bash scripts/restore.sh latest --target "$DST" > "$T/restore.log" 2>&1; rrc=$?
sed 's/^/     /' "$T/restore.log"
[[ $rrc -eq 0 ]] && grep -q '^RESTORE VERIFIED' "$T/restore.log" && ok "restore.sh: RESTORE VERIFIED" || bad "restore.sh did not verify (exit $rrc)"
grep -q 'no locked jobs after worker start (before: 1)' "$T/restore.log" && ok "the stale lock was released at worker start (1 -> 0)" || bad "stale lock evidence"
grep -q 'rows=3 files=4 invalid=0 missing=0 mismatched=0 orphans=1' "$T/restore.log" && ok "reconcile: 3 rows verified, 1 orphan reported" || bad "reconcile evidence"
grep -q '"refused":true' "$T/restore.log" && ok "app role: network auth with password, wrong password refused" || bad "app role evidence"
# H03 (journey J6): the restored copy came up with external writes OFF, and cannot be resumed by accident.
grep -q 'recovery mode is ON in the restored copy' "$T/restore.log" && ok "recovery mode is ON in the restored copy (external writes off)" || bad "recovery mode not on after restore"
grep -q '^     recovery mode: ON' "$T/restore.log" && ok "recovery.js status in the restored copy reports ON" || bad "recovery status evidence"
grep -q 'resume without --confirm is refused in the restored copy' "$T/restore.log" && ok "resume without --confirm is refused" || bad "resume refusal evidence"
RTO="$(sed -n 's/^info restore duration: \([0-9]*\)s.*/\1/p' "$T/restore.log")"
BK_AT="$(python3 -I -c 'import json,sys
from datetime import datetime
runs=[json.loads(l) for l in open(sys.argv[1]) if l.strip()]
ok=[r for r in runs if r.get("status")=="ok"]
print(int(datetime.fromisoformat(ok[-1]["finished_at"].replace("Z","+00:00")).timestamp()) if ok and "finished_at" in ok[-1] else "")' "$T/state/backups.jsonl" 2>/dev/null || true)"
RPO_S=""; [[ -n "$BK_AT" ]] && RPO_S=$(( LOSS_AT - BK_AT ))
echo "info J6 measured on TEST DATA on this machine (not a statement about real data): the last backup finished ${RPO_S:-?}s before the simulated loss (the data of that window would be lost: RPO of this drill); the restore took ${RTO:-?}s (RTO of this drill)"
if [[ "${SMOKE_OFFSITE:-0}" == 1 ]]; then
  grep -q 'off-site copy: snapshot present' "$T/backup.log" && grep -q '"offsite": "yes"' "$T/state/backups.jsonl" && ok "off-site copy made, verified and recorded" || bad "off-site evidence"
  grep -qF -f "$T/offsite.password" "$T/backup.log" "$T/offinit.log" "$T/state/backups.jsonl" && bad "the off-site password appeared in an output" || ok "the off-site password appears in no output or state file"
  "${B[@]}" bash scripts/backup.sh offsite-pull "$T/pulled" > "$T/pull.log" 2>&1 && ok "offsite-pull into a new directory" || { bad "offsite-pull"; cat "$T/pull.log"; }
  # New-host recovery: restore FROM THE PULLED COPY (its password is the off-site one).
  RESTORE_SOURCE_IMAGES="$SRC" STACK_ENV_FILE="$T/src.env" BACKUP_ENV_FILE="$T/backup.env" BACKUP_REPO_DIR="$T/pulled" BACKUP_PASSWORD_FILE="$T/offsite.password" \
    bash scripts/restore.sh latest --target "$DST" > "$T/restore2.log" 2>&1; r2=$?
  [[ $r2 -eq 0 ]] && grep -q '^RESTORE VERIFIED' "$T/restore2.log" && ok "restore.sh from the off-site copy: RESTORE VERIFIED" || { bad "restore from the off-site copy (exit $r2)"; tail -15 "$T/restore2.log"; }
fi
if [[ -n "${SMOKE_NEW_HOST_PLATFORM:-}" ]]; then
  P="$SMOKE_NEW_HOST_PLATFORM"; [[ "$P" == linux/amd64 || "$P" == linux/arm64 ]] || { bad "SMOKE_NEW_HOST_PLATFORM must be linux/amd64 or linux/arm64"; P=; }
fi
if [[ -n "${P:-}" ]]; then
  echo "== new host: $P (source host: $(uname -m))"
  # 1. credentials: custody bundle out of the source files, back into a NEW directory (the repository itself stays on disk: it stands for the pulled off-site copy).
  openssl rand -hex 32 > "$T/custody.pass"; chmod 600 "$T/custody.pass"
  CU() { CUSTODY_PASSPHRASE_FILE="$T/custody.pass" STACK_ENV_FILE="$T/src.env" BACKUP_ENV_FILE="$T/backup.env" bash scripts/custody.sh "$@"; }
  CU export "$T/custody.bundle" > "$T/custody.log" 2>&1 && CU restore "$T/custody.bundle" "$T/newhost" >> "$T/custody.log" 2>&1 \
    && cmp -s "$T/src.env" "$T/newhost/stack.env" && cmp -s "$T/restic.password" "$T/newhost/restic.password" && cmp -s "$T/backup.env" "$T/newhost/backup.env" \
    && ok "credentials: the custody bundle restores stack.env, backup.env and the Restic password byte for byte" || { bad "custody bundle round trip"; sed 's/^/     /' "$T/custody.log"; }
  grep -qF -f "$T/restic.password" "$T/custody.log" && bad "custody: the Restic password appeared in an output" || ok "custody: no secret in its output"
  # 2. images for the new platform (base images are pulled for that platform only; the tag keeps this machine's variant too).
  # With the classic image store a platform pull would MOVE the tag (and the live stack's arm64 postgres would become amd64): refuse.
  DOCKER_INFO="$(docker info 2>/dev/null)"; grep -q 'io.containerd.snapshotter' <<<"$DOCKER_INFO" || { bad "SMOKE_NEW_HOST_PLATFORM needs Docker's containerd image store (a pull would replace the live tags)"; echo "backup-smoke: $fails failed"; exit 1; }
  PG_IMG="$(grep -m1 -oE '^ +image: postgres:[0-9][^" ]*' compose.yaml | sed 's/^ *image: //')"; RS_IMG="$(grep -m1 -oE 'restic/restic:[0-9][^" ]*' compose.backup.yaml)"
  docker pull --platform "$P" "$PG_IMG" > "$T/pull.nh.log" 2>&1 && docker pull --platform "$P" "$RS_IMG" >> "$T/pull.nh.log" 2>&1 \
    && ok "base images for $P present ($PG_IMG, $RS_IMG)" || { bad "pulling base images for $P"; tail -3 "$T/pull.nh.log"; }
  NH_COMPOSE=1
  DOCKER_DEFAULT_PLATFORM="$P" docker compose --progress quiet -p "$SRC-nh" --env-file "$T/src.env" -f compose.yaml build migrate worker > "$T/build.nh.log" 2>&1 \
    && ok "migrate and worker images built for $P" || { bad "building for $P"; tail -10 "$T/build.nh.log"; }
  # 3. restore on the 'new host': only the custody-restored files, every container for the new platform.
  DOCKER_DEFAULT_PLATFORM="$P" RESTORE_SOURCE_IMAGES="$SRC-nh" STACK_ENV_FILE="$T/newhost/stack.env" BACKUP_ENV_FILE="$T/newhost/backup.env" \
    BACKUP_PASSWORD_FILE="$T/newhost/restic.password" bash scripts/restore.sh latest --target "$DST" > "$T/restore.nh.log" 2>&1; nrc=$?
  sed 's/^/     /' "$T/restore.nh.log"
  [[ $nrc -eq 0 ]] && grep -q '^RESTORE VERIFIED' "$T/restore.nh.log" && ok "new host $P: RESTORE VERIFIED from the custody-restored credentials" || bad "new host restore (exit $nrc)"
  want="$([[ "$P" == linux/amd64 ]] && echo x86_64 || echo aarch64)"
  grep -q "restored into postgres on $want" "$T/restore.nh.log" && ok "the restored database ran on $want (the backup was made on $(uname -m))" || bad "new host architecture evidence"
  grep -q 'rows=3 files=4 invalid=0 missing=0 mismatched=0 orphans=1' "$T/restore.nh.log" && ok "new host: images restored and reconciled (3 rows, 4 files, 1 orphan reported)" || bad "new host image evidence"
fi
docker volume inspect "${DST}_app_storage" >/dev/null 2>&1 && bad "restore left its throwaway volume behind" || ok "restore removed its throwaway project"

[[ $fails -eq 0 ]] && echo "backup-smoke: all passed" || { echo "backup-smoke: $fails failed"; exit 1; }
