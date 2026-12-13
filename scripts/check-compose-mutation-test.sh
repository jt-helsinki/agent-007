#!/usr/bin/env bash
# Mutation test for the compose.backup.yaml invariants in scripts/check-compose.sh (task I06). Needs only the `docker compose` CLI
# (renders, no daemon). Copies the files check-compose.sh reads (never stack.env or backup.env) into a temp directory, checks that the
# UNMUTATED copy passes, then applies each mutation to a fresh copy of compose.backup.yaml and asserts check-compose.sh fails WITH
# THE NAMED MESSAGE (not just any failure). Run by scripts/test-backup.sh (pnpm test:backup).
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
T="$(mktemp -d)"
cleanup() { [[ "$T" == */tmp.* || "$T" == */T/tmp.* ]] && rm -rf -- "$T"; }   # only this script's own mktemp directory
trap cleanup EXIT
C="$T/repo"
mkdir -p "$C/scripts" "$C/infrastructure/docker" "$C/infrastructure/proxy" "$C/apps/worker"
for f in compose.yaml compose.dev.yaml compose.prod.yaml compose.backup.yaml package.json scripts/check-compose.sh \
         infrastructure/docker/web.Dockerfile infrastructure/docker/worker.Dockerfile infrastructure/docker/migrate.Dockerfile infrastructure/proxy/Caddyfile; do
  cp "$ROOT/$f" "$C/$f"
done
cp -R "$ROOT/apps/worker/src" "$C/apps/worker/src"
cp "$C/compose.backup.yaml" "$T/original.yaml"
fails=0; passes=0
check() { CHECK_ROOT="$C" CHECK_COMPOSE_SKIP_CADDY=1 bash "$C/scripts/check-compose.sh" > "$T/out" 2>&1; }

if check; then echo "ok   unmutated copy passes"; passes=$((passes+1)); else echo "FAIL unmutated copy does not pass"; cat "$T/out"; exit 1; fi

# mutate NAME EXPECTED-MESSAGE PYTHON-REPLACEMENT-OLD PYTHON-REPLACEMENT-NEW
mutate() {
  cp "$T/original.yaml" "$C/compose.backup.yaml"
  if ! python3 -I - "$C/compose.backup.yaml" "$3" "$4" <<'PY'
import sys
p, old, new = sys.argv[1], sys.argv[2].encode().decode("unicode_escape"), sys.argv[3].encode().decode("unicode_escape")
s = open(p).read()
if old not in s:
    sys.exit(3)
open(p, "w").write(s.replace(old, new, 1))
PY
  then echo "FAIL $1: mutation does not apply (compose.backup.yaml changed?)"; fails=$((fails+1)); return; fi
  if check; then echo "FAIL $1: check-compose.sh still passes"; fails=$((fails+1))
  elif grep -qF -- "$2" "$T/out"; then echo "ok   $1"; passes=$((passes+1))
  else echo "FAIL $1: failed, but without '$2'"; sed 's/^/     /' "$T/out" | head -5; fails=$((fails+1)); fi
}

mutate "cap_drop ALL removed"                  "cap_drop must be ALL"                     "cap_drop: [ALL]" "cap_drop: []"
mutate "a capability added"                    "cap_drop must be ALL"                     "cap_drop: [ALL]" "cap_drop: [ALL]\n  cap_add: [DAC_READ_SEARCH]"
mutate "runs as root"                          "must run as 1000:1000"                    'user: "1000:1000"' 'user: "0:0"'
mutate "network_mode none removed"             "must have no network"                     "  network_mode: none\n" ""
mutate "a port published"                      "must not publish ports"                   "  network_mode: none\n" "  ports: [\"127.0.0.1:9999:9999\"]\n"
mutate "root filesystem writable"              "root filesystem must be read-only"        "  read_only: true\n  network_mode" "  read_only: false\n  network_mode"
mutate "no-new-privileges removed"             "no-new-privileges missing"                'security_opt: ["no-new-privileges:true"]' 'security_opt: []'
mutate "tmpfs without noexec"                  "noexec,nosuid"                            "- /tmp:noexec,nosuid" "- /tmp"
mutate "image not pinned"                      "pinned to an exact restic version"        "image: restic/restic:0.20.0" "image: restic/restic:latest"
mutate "password as an environment variable"   "RESTIC_PASSWORD in its environment"       "RESTIC_PASSWORD_FILE: /run/secrets/restic_password" "RESTIC_PASSWORD_FILE: /run/secrets/restic_password\n    RESTIC_PASSWORD: \${BACKUP_PASSWORD_FILE}"
mutate "password file writable"                "the password file must be the BACKUP_PASSWORD_FILE bind, read-only" "target: /run/secrets/restic_password\n        read_only: true" "target: /run/secrets/restic_password"
mutate "app_storage writable in backup"        "mounted READ-ONLY in the backup service"  "target: /data/storage\n        read_only: true" "target: /data/storage"
mutate "repository writable in restore"        "READ-ONLY in the restore service"         "target: /repo\n        read_only: true" "target: /repo"
mutate "Compose may create the repository dir" "must not let Compose create /repo"        "target: /repo\n        bind:\n          create_host_path: false" "target: /repo"
mutate "Docker socket mounted"                 "expected exactly /repo, the password file and /data/storage" "    command: [\"version\"]\n\n  # Used ONLY" "      - /var/run/docker.sock:/var/run/docker.sock\n    command: [\"version\"]\n\n  # Used ONLY"
mutate "backup started by default"             "must be only in profile"                  'profiles: ["backup"]' 'profiles: []'
mutate "restore service in the backup profile" "must be only in profile"                  'profiles: ["restore"]' 'profiles: ["backup"]'
mutate "offsite started by default"            "must be only in profile"                  'profiles: ["offsite"]' 'profiles: []'
mutate "offsite local repository writable"     "READ-ONLY in the offsite service"         "target: /repo, read_only: true" "target: /repo"
mutate "offsite sees the application volume"   "must not mount the application volume"    "target: /etc/passwd, read_only: true, bind: {create_host_path: false}}\n    command: [\"version\"]\n\n  # Disaster" "target: /etc/passwd, read_only: true, bind: {create_host_path: false}}\n      - {type: volume, source: app_storage, target: /data/storage}\n    command: [\"version\"]\n\n  # Disaster"
mutate "offsite key writable"                  "must be read-only mounts"                 "target: /run/secrets/offsite_key, read_only: true" "target: /run/secrets/offsite_key"
mutate "offsite password as an env variable"   "RESTIC_PASSWORD in its environment"       "RESTIC_PASSWORD_FILE: /run/secrets/offsite_password\n      RESTIC_FROM_REPOSITORY: /repo" "RESTIC_PASSWORD_FILE: /run/secrets/offsite_password\n      RESTIC_PASSWORD: x\n      RESTIC_FROM_REPOSITORY: /repo"

echo
if [[ $fails -eq 0 ]]; then echo "mutation: all $passes passed"; else echo "mutation: $fails failed, $passes passed"; exit 1; fi
