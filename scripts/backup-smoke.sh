#!/usr/bin/env bash
# Manual end-to-end backup/restore smoke test (task I06). Needs Docker; NOT part of scripts/check.sh (like stack-smoke.sh).
#   bash scripts/backup-smoke.sh
# Builds (from local base images, never pulling) or reuses the migrate and worker images for a throwaway SOURCE project
# mm-bsmoke-<pid>, seeds it with synthetic data (a workspace, a product, two originals and a derivative with matching rows, one orphan
# file without a row, a tmp/ leftover, a job left locked by a "dead worker"), initialises a throwaway Restic repository and password
# file in a temp directory, runs scripts/backup.sh against the source project, then scripts/restore.sh into mm-restore-bsmoke-<pid>
# and requires RESTORE VERIFIED with the expected evidence. Cleans up ONLY what it created: both projects' containers, networks and
# volumes, the image tags it made, and its temp directory. Never touches the live project.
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
BETTER_AUTH_SECRET=$(openssl rand -hex 32)
BETTER_AUTH_URL=http://127.0.0.1:9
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
  for s in migrate worker; do docker rmi "$SRC-$s:latest" >/dev/null 2>&1; done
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
"${B[@]}" bash scripts/backup.sh > "$T/backup.log" 2>&1 && ok "backup.sh: $(grep -E '^snapshot ' "$T/backup.log")" || { bad "backup.sh"; cat "$T/backup.log"; exit 1; }
grep -q '"status": "ok"' "$T/state/backups.jsonl" && ok "state file records the run as ok" || bad "state file"
grep -qF -f "$T/restic.password" "$T/backup.log" "$T/init.log" "$T/state/backups.jsonl" && bad "the Restic password appeared in an output" || ok "the Restic password appears in no output or state file"

# Restore into a throwaway project and require the verification to pass with the expected evidence.
RESTORE_SOURCE_IMAGES="$SRC" STACK_ENV_FILE="$T/src.env" BACKUP_ENV_FILE="$T/backup.env" bash scripts/restore.sh latest --target "$DST" > "$T/restore.log" 2>&1; rrc=$?
sed 's/^/     /' "$T/restore.log"
[[ $rrc -eq 0 ]] && grep -q '^RESTORE VERIFIED' "$T/restore.log" && ok "restore.sh: RESTORE VERIFIED" || bad "restore.sh did not verify (exit $rrc)"
grep -q 'no locked jobs after worker start (before: 1)' "$T/restore.log" && ok "the stale lock was released at worker start (1 -> 0)" || bad "stale lock evidence"
grep -q 'rows=3 files=4 invalid=0 missing=0 mismatched=0 orphans=1' "$T/restore.log" && ok "reconcile: 3 rows verified, 1 orphan reported" || bad "reconcile evidence"
grep -q '"refused":true' "$T/restore.log" && ok "app role: network auth with password, wrong password refused" || bad "app role evidence"
docker volume inspect "${DST}_app_storage" >/dev/null 2>&1 && bad "restore left its throwaway volume behind" || ok "restore removed its throwaway project"

[[ $fails -eq 0 ]] && echo "backup-smoke: all passed" || { echo "backup-smoke: $fails failed"; exit 1; }
