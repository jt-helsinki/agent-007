#!/usr/bin/env bash
# Offline invariant checks for the Docker stack (task F03). Needs only the `docker compose` CLI (no daemon, no build).
# Renders the compose files with FAKE values and asserts the security and layout invariants with python3.
# CHECK_ROOT overrides the directory checked (used by the mutation self-test below). Run: pnpm check:stack
# Optional: `caddy validate` runs only if the pinned caddy image is already present locally (CHECK_COMPOSE_SKIP_CADDY=1 skips it).
set -uo pipefail
ROOT="${CHECK_ROOT:-$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)}"
cd "$ROOT"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
command -v docker >/dev/null 2>&1 || { echo "docker CLI not found" >&2; exit 1; }
cat > "$T/dev.env" <<'E'
POSTGRES_PASSWORD=fake-pg-password
APP_DB_PASSWORD=fake-app-db-password-0123456789ab
APP_URL=http://127.0.0.1:8088
CLERK_SECRET_KEY=sk_test_fakeForChecks0123456789abcdef
VITE_CLERK_PUBLISHABLE_KEY=pk_test_fakeForChecks0123456789abcdef
MARKETPLACE_CREDENTIAL_KEYS=k1:FAKEfakeFAKEfakeFAKEfakeFAKEfakeFAKEfakeFAK=
E
cat > "$T/prod.env" <<'E'
POSTGRES_PASSWORD=fake-pg-password
APP_DB_PASSWORD=fake-app-db-password-0123456789ab
POSTGRES_DB=fake_prod_db
APP_URL=https://example.test
CLERK_SECRET_KEY=sk_test_fakeForChecks0123456789abcdef
VITE_CLERK_PUBLISHABLE_KEY=pk_test_fakeForChecks0123456789abcdef
MARKETPLACE_CREDENTIAL_KEYS=k1:FAKEfakeFAKEfakeFAKEfakeFAKEfakeFAKEfakeFAK=
E
cat > "$T/backup.env" <<'E'
POSTGRES_PASSWORD=fake-pg-password
BACKUP_REPO_DIR=/fake/restic-repo
BACKUP_PASSWORD_FILE=/fake/restic.password
MARKETPLACE_CREDENTIAL_KEYS=k1:FAKEfakeFAKEfakeFAKEfakeFAKEfakeFAKEfakeFAK=
E
# Run compose with ONLY the given env file and a clean environment, so nothing real leaks in.
dc() { local envf="$1"; shift; env -i PATH="$PATH" HOME="$HOME" docker compose --env-file "$envf" "$@"; }
fail=0
note() { echo "FAIL $*"; fail=1; }

dc "$T/dev.env" -f compose.yaml config --format json > "$T/base.json" 2>"$T/err" || { note "base does not render: $(head -3 "$T/err")"; }
dc "$T/dev.env" -f compose.yaml -f compose.dev.yaml config --format json > "$T/dev.json" 2>"$T/err" || note "base+dev does not render"
dc "$T/prod.env" -f compose.yaml -f compose.prod.yaml config --format json > "$T/prod.json" 2>"$T/err" || note "base+prod does not render"
dc "$T/backup.env" -f compose.yaml -f compose.backup.yaml --profile backup --profile restore --profile offsite --profile offsite-pull config --format json > "$T/backup.json" 2>"$T/err" || note "base+backup does not render"

# Required values: prod must refuse to render without each of them.
for key in POSTGRES_PASSWORD APP_DB_PASSWORD POSTGRES_DB APP_URL CLERK_SECRET_KEY VITE_CLERK_PUBLISHABLE_KEY MARKETPLACE_CREDENTIAL_KEYS; do
  grep -v "^$key=" "$T/prod.env" > "$T/prod-missing.env"
  if dc "$T/prod-missing.env" -f compose.yaml -f compose.prod.yaml config -q >/dev/null 2>&1; then note "prod renders without $key"; fi
done
for key in BACKUP_PASSWORD_FILE BACKUP_REPO_DIR; do
  grep -v "^$key=" "$T/backup.env" > "$T/backup-missing.env"
  if dc "$T/backup-missing.env" -f compose.yaml -f compose.backup.yaml --profile backup --profile restore --profile offsite --profile offsite-pull config -q >/dev/null 2>&1; then note "backup renders without $key"; fi
done
if dc "$T/dev.env" -f compose.yaml config -q >/dev/null 2>&1 && grep -v '^POSTGRES_PASSWORD=' "$T/dev.env" > "$T/nopw.env" \
   && dc "$T/nopw.env" -f compose.yaml config -q >/dev/null 2>&1; then note "base renders without POSTGRES_PASSWORD"; fi

[[ -s "$T/base.json" && -s "$T/dev.json" && -s "$T/prod.json" && -s "$T/backup.json" ]] || { echo "check:stack FAILED (render)"; exit 1; }

python3 -I - "$T" "$ROOT" <<'PY' || fail=1
import json, re, sys
t, root = sys.argv[1], sys.argv[2]
load = lambda n: json.load(open(f"{t}/{n}.json"))
base, dev, prod, backup = load("base"), load("dev"), load("prod"), load("backup")
bad = []
def chk(cond, msg):
    if not cond: bad.append(msg)

for name, cfg in (("base", base), ("dev", dev), ("prod", prod)):
    chk(cfg.get("name") == "marketplace-manager", f"{name}: project name changed")
    chk(set(cfg.get("volumes", {})) == {"marketplace_pgdata", "app_storage"}, f"{name}: volume keys changed")
    chk({"postgres", "migrate", "web", "worker", "proxy"} <= set(cfg["services"]), f"{name}: service missing")

def published(cfg):
    out = {}
    for s, v in cfg["services"].items():
        for p in v.get("ports", []) or []:
            out.setdefault(s, []).append(p)
    return out
for name, cfg in (("base", base), ("prod", prod)):
    pub = published(cfg)
    chk(set(pub) == {"proxy"}, f"{name}: published services are {sorted(pub)}, expected only proxy")
    for p in pub.get("proxy", []): chk(p.get("host_ip") == "127.0.0.1", f"{name}: proxy not bound to 127.0.0.1")
    chk("edge" not in cfg["services"]["postgres"]["networks"], f"{name}: postgres on edge")
    chk(not cfg["services"]["postgres"].get("ports"), f"{name}: postgres publishes a port")
pub = published(dev)
chk(set(pub) == {"proxy", "postgres"}, f"dev: published services are {sorted(pub)}")
for s, ps in pub.items():
    for p in ps: chk(p.get("host_ip") == "127.0.0.1", f"dev: {s} not bound to 127.0.0.1")
chk(not dev["networks"]["dev"].get("internal"), "dev: the dev network must not be internal")
chk("edge" not in dev["services"]["postgres"]["networks"], "dev: postgres on edge")
chk(dev["networks"]["internal"].get("internal") is True, "dev: internal network is not internal")

# The Clerk secret key (task H12/H13, decision #158) reaches web only.
secret = "sk_test_fakeForChecks0123456789abcdef"
for name, cfg in (("base", base), ("dev", dev), ("prod", prod)):
    for s, v in cfg["services"].items():
        has = secret in json.dumps(v)
        chk(has == (s == "web"), f"{name}: CLERK_SECRET_KEY {'present in' if has else 'missing from'} {s}")
# The credential encryption key (task M03, decision #114) reaches web (OAuth callback) and worker (refresh, adapter calls) ONLY: never the database, the
# migrator, the proxy or the backup services (the key is deliberately NOT in the backup, docs/backup.md). Present in both as a pass-through variable.
ckey = "k1:FAKEfakeFAKEfakeFAKEfakeFAKEfakeFAKEfakeFAK="
for name, cfg in (("base", base), ("dev", dev), ("prod", prod), ("backup", backup)):
    for s, v in cfg["services"].items():
        has = ckey in json.dumps(v)
        chk(has == (s in ("web", "worker")), f"{name}: MARKETPLACE_CREDENTIAL_KEYS {'present in' if has else 'missing from'} {s}")
        chk(("MARKETPLACE_CREDENTIAL_KEYS" in (v.get("environment") or {})) == (s in ("web", "worker")), f"{name}: MARKETPLACE_CREDENTIAL_KEYS variable {'set on' if 'MARKETPLACE_CREDENTIAL_KEYS' in (v.get('environment') or {}) else 'missing from'} {s}")
# The marketplace app keys (Etsy, task E04a; eBay, task E02) reach web (sign-in code exchange) and worker (API calls) ONLY, as pass-through variables with no default value: never the database, the
# migrator, the proxy or the backup services. The value is a secret, so only the names are checked.
for name, cfg in (("base", base), ("dev", dev), ("prod", prod), ("backup", backup)):
    for s, v in cfg["services"].items():
        env_vars = v.get("environment") or {}
        for var in ("ETSY_API_KEY", "ETSY_SHARED_SECRET", "EBAY_SANDBOX_CLIENT_ID", "EBAY_SANDBOX_CLIENT_SECRET", "EBAY_SANDBOX_RUNAME", "EBAY_PRODUCTION_CLIENT_ID", "EBAY_PRODUCTION_CLIENT_SECRET", "EBAY_PRODUCTION_RUNAME"):
            chk((var in env_vars) == (s in ("web", "worker")), f"{name}: {var} {'set on' if var in env_vars else 'missing from'} {s}")
            if var in env_vars:
                chk(env_vars[var] in ("", None), f"{name}: {var} must have no default value on {s}")
# Two database identities (task I01). The owner password reaches only postgres and migrate; the app role's password only
# migrate (which applies it), web and worker (which connect with it). web and worker never get the owner credentials.
owner_pw, app_pw = "fake-pg-password", "fake-app-db-password-0123456789ab"
for name, cfg in (("base", base), ("dev", dev), ("prod", prod)):
    for s, v in cfg["services"].items():
        chk((owner_pw in json.dumps(v)) == (s in ("postgres", "migrate")), f"{name}: owner password {'present in' if owner_pw in json.dumps(v) else 'missing from'} {s}")
        chk((app_pw in json.dumps(v)) == (s in ("migrate", "web", "worker")), f"{name}: APP_DB_PASSWORD {'present in' if app_pw in json.dumps(v) else 'missing from'} {s}")
    env = lambda svc: cfg["services"][svc]["environment"]
    chk(env("migrate")["DATABASE_URL"].startswith("postgres://marketplace:"), f"{name}: migrate must connect as the owner")
    chk(env("migrate").get("APP_DB_PASSWORD") == app_pw, f"{name}: migrate does not get APP_DB_PASSWORD")
    for svc in ("web", "worker"):
        chk(env(svc)["DATABASE_URL"].startswith("postgres://marketplace_app:" + app_pw + "@"), f"{name}: {svc} DATABASE_URL must use the marketplace_app role")
        chk("APP_DB_PASSWORD" not in env(svc), f"{name}: {svc} must not receive APP_DB_PASSWORD as a variable")
# Backup (task I06, decision #80): local Restic repository, nothing published, no network, read-only application volume, uid 1000
# (with cap_drop ALL a root container cannot read the 0600 files owned by uid 1000), no secrets of the app, no Docker socket.
chk("backup" not in base["services"] and "restic-restore" not in base["services"], "base: backup services must exist only in compose.backup.yaml")
# The Restic password is a read-only FILE mount (BACKUP_PASSWORD_FILE), never an environment variable of any service.
for name, cfg in (("base", base), ("dev", dev), ("prod", prod), ("backup", backup)):
    for s, v in cfg["services"].items():
        chk("RESTIC_PASSWORD" not in (v.get("environment") or {}), f"{name}: {s} has RESTIC_PASSWORD in its environment (use the password file)")
for svc, prof in (("backup", ["backup"]), ("restic-restore", ["restore"])):
    v = backup["services"].get(svc)
    chk(v is not None, f"backup: service {svc} missing")
    if v is None: continue
    chk(v.get("profiles") == prof, f"backup: {svc} must be only in profile {prof} (never started by default)")
    chk(re.fullmatch(r"restic/restic:\d+\.\d+\.\d+", v.get("image", "")), f"backup: {svc} image must be pinned to an exact restic version")
    chk(v.get("user") == "1000:1000", f"backup: {svc} must run as 1000:1000 (the owner of the 0600 files on app_storage)")
    chk(v.get("cap_drop") == ["ALL"] and not v.get("cap_add"), f"backup: {svc} cap_drop must be ALL with no cap_add")
    chk("no-new-privileges:true" in (v.get("security_opt") or []), f"backup: {svc} no-new-privileges missing")
    chk(v.get("read_only") is True, f"backup: {svc} root filesystem must be read-only")
    tmpfs = v.get("tmpfs") or []
    chk(tmpfs and all("noexec" in t and "nosuid" in t for t in tmpfs), f"backup: {svc} tmpfs mounts must be noexec,nosuid")
    chk(v.get("network_mode") == "none" and not v.get("networks"), f"backup: {svc} must have no network (local repository needs none)")
    chk(not v.get("ports"), f"backup: {svc} must not publish ports")
    chk(v.get("mem_limit") and v.get("pids_limit"), f"backup: {svc} limits missing")
    env = v.get("environment") or {}
    chk(env.get("RESTIC_REPOSITORY") == "/repo", f"backup: {svc} RESTIC_REPOSITORY must be the mounted /repo")
    chk(env.get("RESTIC_PASSWORD_FILE") == "/run/secrets/restic_password", f"backup: {svc} must read the password from /run/secrets/restic_password")
    env_text = json.dumps(env)
    chk(not any(x in env_text for x in ("fake-pg-password", "fake-app-db-password", "fake-auth-secret")), f"backup: {svc} must get no application secret")
    mounts = {m["target"]: m for m in v.get("volumes", []) or []}
    chk(set(mounts) == {"/repo", "/run/secrets/restic_password", "/data/storage"}, f"backup: {svc} mounts {sorted(mounts)}, expected exactly /repo, the password file and /data/storage")
    chk(not any("docker.sock" in (m.get("source") or "") for m in mounts.values()), f"backup: {svc} mounts the Docker socket")
    chk(mounts.get("/repo", {}).get("source") == "/fake/restic-repo" and mounts.get("/repo", {}).get("type") == "bind", f"backup: {svc} /repo must be the BACKUP_REPO_DIR bind")
    pw = mounts.get("/run/secrets/restic_password", {})
    chk(pw.get("source") == "/fake/restic.password" and pw.get("type") == "bind" and pw.get("read_only") is True, f"backup: {svc} the password file must be the BACKUP_PASSWORD_FILE bind, read-only")
    for t in ("/repo", "/run/secrets/restic_password"):
        chk(mounts.get(t, {}).get("bind", {}).get("create_host_path") is False, f"backup: {svc} must not let Compose create {t} on the host (as root)")
b = backup["services"].get("backup", {}); r = backup["services"].get("restic-restore", {})
bm = {m["target"]: m for m in b.get("volumes", []) or []}; rm = {m["target"]: m for m in r.get("volumes", []) or []}
chk(bm.get("/data/storage", {}).get("read_only") is True and bm.get("/data/storage", {}).get("source") == "app_storage", "backup: the application volume must be mounted READ-ONLY in the backup service")
chk(not bm.get("/repo", {}).get("read_only"), "backup: the repository must be writable in the backup service (it is the only writable mount)")
chk(rm.get("/repo", {}).get("read_only") is True, "backup: the repository must be READ-ONLY in the restore service")
chk(not rm.get("/data/storage", {}).get("read_only"), "backup: restic-restore writes the throwaway project's own app_storage (the scripts refuse the live project)")
for s, v in backup["services"].items():
    if s not in ("backup", "restic-restore", "offsite"):
        chk("/fake/restic.password" not in json.dumps(v), f"backup: the restic password file reached {s}")
chk(set(backup.get("volumes", {})) == {"marketplace_pgdata", "app_storage"}, "backup: volume keys changed")

# Off-site copy (task H02, decision #81): the only services with a network, hardened like the others, never the application volume,
# the database, the Docker socket or an application secret; the local repository is read-only in `offsite`; keys are read-only files.
for svc, prof in (("offsite", ["offsite"]), ("offsite-pull", ["offsite-pull"])):
    v = backup["services"].get(svc)
    chk(v is not None, f"offsite: service {svc} missing")
    if v is None:
        continue
    chk(v.get("profiles") == prof, f"offsite: {svc} must be only in profile {prof} (never started by default)")
    chk(re.fullmatch(r"restic/restic:\d+\.\d+\.\d+", v.get("image", "")), f"offsite: {svc} image must be pinned to an exact restic version")
    chk(v.get("user") == "1000:1000", f"offsite: {svc} must run as 1000:1000")
    chk(v.get("cap_drop") == ["ALL"] and not v.get("cap_add"), f"offsite: {svc} cap_drop must be ALL with no cap_add")
    chk("no-new-privileges:true" in (v.get("security_opt") or []), f"offsite: {svc} no-new-privileges missing")
    chk(v.get("read_only") is True, f"offsite: {svc} root filesystem must be read-only")
    chk(v.get("network_mode") == "bridge", f"offsite: {svc} is the only kind of backup service with a network and must say bridge")
    chk(not v.get("ports"), f"offsite: {svc} must not publish ports")
    chk(v.get("mem_limit") and v.get("pids_limit"), f"offsite: {svc} limits missing")
    om = {m["target"]: m for m in v.get("volumes", []) or []}
    chk("/data/storage" not in om and not any(m.get("type") == "volume" for m in om.values()), f"offsite: {svc} must not mount the application volume")
    chk(not any("docker.sock" in (m.get("source") or "") for m in om.values()), f"offsite: {svc} mounts the Docker socket")
    chk(all(om.get(t, {}).get("read_only") is True for t in ("/run/secrets/offsite_password", "/run/secrets/offsite_key", "/run/secrets/offsite_known_hosts", "/etc/passwd")), f"offsite: {svc} credentials, known_hosts and passwd must be read-only mounts")
    chk("RESTIC_PASSWORD" not in (v.get("environment") or {}), f"offsite: {svc} has RESTIC_PASSWORD in its environment")
    txt = json.dumps(v.get("environment") or {})
    chk(not any(x in txt for x in ("fake-pg-password", "fake-app-db-password", "fake-auth-secret")), f"offsite: {svc} must get no application secret")
chk(backup["services"].get("offsite", {}).get("environment", {}).get("RESTIC_FROM_REPOSITORY") == "/repo", "offsite: the source must be the local /repo")
om = {m["target"]: m for m in backup["services"].get("offsite", {}).get("volumes", []) or []}
chk(om.get("/repo", {}).get("read_only") is True, "offsite: the local repository must be READ-ONLY in the offsite service")
chk("/run/secrets/restic_password" not in {m["target"] for m in backup["services"].get("offsite-pull", {}).get("volumes", []) or []}, "offsite: offsite-pull must not see the local Restic password")

# Prod uses POSTGRES_DB in every DATABASE_URL; the dev database name is not hard-coded there.
for s in ("migrate", "web", "worker"):
    chk(prod["services"][s]["environment"]["DATABASE_URL"].endswith("/fake_prod_db"), f"prod: {s} DATABASE_URL does not use POSTGRES_DB")
chk(prod["services"]["postgres"]["environment"]["POSTGRES_DB"] == "fake_prod_db", "prod: postgres POSTGRES_DB")

# Hardening and limits.
for s in ("web", "worker", "migrate"):
    for name, cfg in (("base", base), ("prod", prod)):
        v = cfg["services"][s]
        chk(v.get("cap_drop") == ["ALL"], f"{name}: {s} cap_drop is not ALL")
        chk("no-new-privileges:true" in (v.get("security_opt") or []), f"{name}: {s} no-new-privileges missing")
        chk(v.get("read_only") is True, f"{name}: {s} not read_only")
        chk(v.get("mem_limit") and v.get("pids_limit"), f"{name}: {s} limits missing")
def to_bytes(value):
    text = str(value).strip().lower()
    for suffix, factor in (("g", 1 << 30), ("m", 1 << 20), ("k", 1 << 10), ("b", 1)):
        if text.endswith(suffix):
            return int(float(text[:-1]) * factor)
    return int(text)
for name, cfg in (("base", base), ("prod", prod)):
    # Task C03: the worker derives 12 to 24 MP images in a thread; below 768 MiB a 24 MP photo can be OOM-killed (docs/storage.md, Memory).
    chk(to_bytes(cfg["services"]["worker"]["mem_limit"]) >= 768 * (1 << 20), f"{name}: worker mem_limit is below 768m (media derivation)")
pg = base["services"]["postgres"]
chk("no-new-privileges:true" in (pg.get("security_opt") or []) and pg.get("mem_limit"), "postgres: no-new-privileges or memory limit missing")
px = base["services"]["proxy"]
chk(px.get("cap_drop") == ["ALL"] and px.get("read_only") is True and px.get("user") == "1000:1000", "proxy: not hardened non-root")
for s, v in base["services"].items():
    chk(v.get("logging", {}).get("options", {}).get("max-size"), f"base: {s} has no log rotation")

docker = open(f"{root}/infrastructure/docker/web.Dockerfile").read()
# The migrate target creates the app role; every package.json that pnpm needs is copied before the frozen install.
migrate_stage = docker.split("AS migrate", 1)[1].split("\nFROM ", 1)[0] if "AS migrate" in docker else ""
chk("--ensure-app-role" in migrate_stage, "Dockerfile: the migrate target must run `--ensure-app-role`")
install_at = docker.find("pnpm install --frozen-lockfile")
for pkg in ("apps/web/package.json", "apps/worker/package.json", "packages/db/package.json", "packages/domain/package.json", "packages/storage/package.json", "packages/integrations/package.json"):
    chk(0 <= docker.find(f"COPY {pkg} ") < install_at, f"Dockerfile: COPY {pkg} must precede pnpm install")

# Worker (task I04): runs the BUNDLED entry, never raw TypeScript from a deployed tree; one replica; no auth variables or code.
worker_stage = docker.split("AS worker\n", 1)[1].split("\nFROM ", 1)[0] if "AS worker\n" in docker else ""
chk('CMD ["node", "dist/index.js"]' in worker_stage, "Dockerfile: the worker target must run the bundle (node dist/index.js)")
chk("src/index.ts" not in worker_stage, "Dockerfile: the worker target must not run raw TypeScript (src/index.ts)")
chk("clerk" not in worker_stage.lower() and "apps/web" not in worker_stage, "Dockerfile: the worker target must not contain web or auth code")
chk("pnpm --filter @marketplace/worker build" in docker, "Dockerfile: the worker bundle must be built (pnpm --filter @marketplace/worker build)")
for name, cfg in (("base", base), ("dev", dev), ("prod", prod)):
    w = cfg["services"]["worker"]
    chk(not any(k.startswith("CLERK") or k.startswith("VITE_CLERK") or k == "TRUSTED_PROXY_CIDRS" for k in w["environment"]), f"{name}: worker must not get auth variables")
    chk("APP_URL" in w["environment"], f"{name}: the worker needs APP_URL (review link in notifications)")
    # Telegram ingress (task C01): worker only, value pass-through (an empty token by default), the worker has egress, the database does not.
    for var in ("TELEGRAM_BOT_TOKEN", "TELEGRAM_ALLOWED_USER_IDS", "TELEGRAM_MODE", "TELEGRAM_API_BASE"):
        chk(var in w["environment"], f"{name}: the worker needs {var}")
        for other in ("web", "migrate", "postgres", "proxy"):
            chk(var not in (cfg["services"][other].get("environment") or {}), f"{name}: {other} must not get {var}")
    # AI generation (task C04): worker only, pass-through with no default (AI off by default), and no provider key variable anywhere.
    for var in ("AI_PROVIDER", "AI_MONTHLY_BUDGET_MICROS", "AI_BUDGET_CURRENCY"):
        chk(var in w["environment"], f"{name}: the worker needs {var}")
        chk(w["environment"].get(var, "") == "", f"{name}: {var} must have no default value (AI is off until configured)")
        for other in ("web", "migrate", "postgres", "proxy"):
            chk(var not in (cfg["services"][other].get("environment") or {}), f"{name}: {other} must not get {var}")
    for svc, v in cfg["services"].items():
        chk(not any(re.search(r"(OPENAI|ANTHROPIC|GEMINI|GOOGLE_AI|AI_API|AI_KEY|PROVIDER_KEY)", k.upper()) for k in (v.get("environment") or {})), f"{name}: {svc} must not receive an AI provider key (none exists in task C04)")
    chk("TELEGRAM_ALLOW_TEST_API_BASE" not in w["environment"], f"{name}: the worker must not receive the test-only TELEGRAM_ALLOW_TEST_API_BASE")
    chk(w["environment"].get("TELEGRAM_BOT_TOKEN", "") == "", f"{name}: TELEGRAM_BOT_TOKEN must have no default value")
    chk(w["environment"].get("TELEGRAM_API_BASE", "") == "", f"{name}: TELEGRAM_API_BASE must have no default value")
    chk("edge" in w["networks"] and "internal" in w["networks"], f"{name}: the worker must be on internal and edge (egress to Telegram)")
    chk("edge" not in cfg["services"]["migrate"]["networks"], f"{name}: migrate must not be on edge")
    chk("edge" in cfg["services"]["web"]["networks"] and "internal" in cfg["services"]["web"]["networks"], f"{name}: web must be on internal and edge (the Etsy sign-in exchanges its code at api.etsy.com, task E04a)")
    chk("WORKER_ENABLE_TEST_TASKS" not in w["environment"] and "WORKER_ENABLE_TEST_TASKS" not in worker_stage, f"{name}: the worker must not enable the test-aid tasks")
    chk(not (w.get("deploy") or {}).get("replicas") or w["deploy"]["replicas"] == 1, f"{name}: worker must run exactly one replica")
    chk(not w.get("scale") or w["scale"] == 1, f"{name}: worker must run exactly one replica (scale)")
    chk(w.get("stop_grace_period") in ("30s", "30000000000"), f"{name}: worker stop_grace_period must exceed WORKER_SHUTDOWN_TIMEOUT_MS (30s)")
import os
for dirpath, _dirs, files in os.walk(f"{root}/apps/worker/src"):
    for f in files:
        text = open(os.path.join(dirpath, f)).read()
        chk("clerk" not in text.lower() and "apps/web" not in text, f"apps/worker/src/{f}: must not reference Clerk or apps/web")
# Storage (task I03): web and worker share the one app_storage volume at /data/storage; nothing else mounts it. The root
# filesystem stays read-only, so the volume is the only writable place besides /tmp.
worker_stage = docker.split("AS worker\n", 1)[1].split("\nFROM ", 1)[0] if "AS worker\n" in docker else ""
chk("/data/storage" in worker_stage and "chown node:node /data/storage" in worker_stage, "Dockerfile: worker target must create /data/storage owned by node")
for name, cfg in (("base", base), ("dev", dev), ("prod", prod)):
    for s, v in cfg["services"].items():
        mounts = [(m.get("source"), m.get("target")) for m in v.get("volumes", []) or []]
        has = ("app_storage", "/data/storage") in mounts
        chk(has == (s in ("web", "worker")), f"{name}: app_storage mount {'present on' if has else 'missing from'} {s}")
        if s in ("web", "worker"): chk(v["environment"].get("STORAGE_ROOT") == "/data/storage", f"{name}: {s} STORAGE_ROOT")
        chk(not any(m.get("source") == "app_storage" and m.get("read_only") for m in v.get("volumes", []) or []), f"{name}: {s} mounts app_storage read-only")

# Healthchecks: every long-running service has one in compose or in its Dockerfile target.
web_stage = docker.split("AS web", 1)[1] if "AS web" in docker else ""
for s, v in base["services"].items():
    if v.get("restart") == "no": continue
    ok = "healthcheck" in v and not v["healthcheck"].get("disable")
    if s == "web": ok = ok or "HEALTHCHECK" in web_stage
    chk(ok, f"base: {s} has no healthcheck")

# No package.json script deletes data directly.
scripts = json.load(open(f"{root}/package.json"))["scripts"]
for n, cmd in scripts.items():
    if re.search(r"down\s+(-v|--volumes)|--volumes|volume\s+rm|system\s+prune", cmd):
        bad.append(f"package.json script {n} can delete data")
chk(scripts.get("stack:down") == "bash scripts/stack-down.sh", "stack:down must go through scripts/stack-down.sh")
chk(scripts.get("db:down", "").rstrip().endswith("stop postgres"), "db:down must only stop postgres")
chk(scripts.get("db:up", "").startswith("bash scripts/stack-init.sh"), "db:up must run stack-init first")
for b in bad: print("FAIL", b)
sys.exit(1 if bad else 0)
PY

# Optional: validate the Caddyfile with the pinned image, only if it is already present locally (no pull).
img="$(grep -oE 'caddy:[0-9][^" ]*' compose.yaml | head -1)"
if [[ "${CHECK_COMPOSE_SKIP_CADDY:-}" == 1 ]]; then
  echo "note: caddy validate skipped (CHECK_COMPOSE_SKIP_CADDY=1)"
elif [[ -n "$img" ]] && docker image inspect "$img" >/dev/null 2>&1; then
  if ! docker run --rm --network none -v "$ROOT/infrastructure/proxy/Caddyfile:/etc/caddy/Caddyfile:ro" "$img" caddy validate --config /etc/caddy/Caddyfile >/dev/null 2>&1; then
    note "caddy validate failed for infrastructure/proxy/Caddyfile"
  fi
else
  echo "note: caddy validate skipped (pinned image not present locally)"
fi

# Task H08: Railway cannot choose a Docker build target, so worker.Dockerfile repeats the `build` stage of web.Dockerfile. They must not drift.
stage_of() { awk '/^FROM .* AS build$/{f=1} f&&/^# /{exit} f{print}' "$1"; }
base="$(stage_of infrastructure/docker/web.Dockerfile)"
[[ -n "$base" ]] || note "web.Dockerfile has no build stage"
for f in worker; do
  [[ -f "infrastructure/docker/$f.Dockerfile" ]] || { note "infrastructure/docker/$f.Dockerfile is missing"; continue; }
  [[ "$(stage_of "infrastructure/docker/$f.Dockerfile")" == "$base" ]] || note "$f.Dockerfile: the build stage differs from web.Dockerfile"
done

# Task H10: the worker image carries the migration runner (dist/migrate.js, built by apps/worker) and the SQL it reads (../drizzle): Railway runs it as the worker's pre-deploy command.
for f in web worker; do
  grep -qE '^COPY --from=worker-build /repo/packages/db/drizzle /app/drizzle$' "infrastructure/docker/$f.Dockerfile" || note "$f.Dockerfile: the worker stage must copy packages/db/drizzle to /app/drizzle"
done

if [[ $fail -eq 0 ]]; then echo "check:stack: all invariants hold"; else echo "check:stack FAILED"; exit 1; fi
