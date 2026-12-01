#!/usr/bin/env bash
# Production preflight (task F03): checks an env file BEFORE it is used with compose.yaml + compose.prod.yaml.
# Usage: bash scripts/prod-preflight.sh <env file>. Never prints values. Exit 0 only if every check passes.
# The prod override is not deployable yet (decisions #68, #69); this fails while the dev Caddyfile is the proxy config.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
[[ $# -eq 1 && -f "$1" ]] || { echo "usage: prod-preflight.sh <env file>" >&2; exit 2; }
ENV_FILE="$(cd "$(dirname "$1")" && pwd)/$(basename "$1")"
exec python3 -I - "$ENV_FILE" "$ROOT" <<'PY'
import json, re, subprocess, sys
env_file, root = sys.argv[1], sys.argv[2]
env = {}
for line in open(env_file, encoding="utf-8"):
    line = line.rstrip("\r\n")
    if not line.strip() or line.lstrip().startswith("#") or "=" not in line:
        continue
    k, v = line.split("=", 1)
    v = v.strip()
    if len(v) >= 2 and v[0] == v[-1] and v[0] in "\"'":
        v = v[1:-1]
    env[k.strip()] = v
problems = []
pw = env.get("POSTGRES_PASSWORD", "")
if not pw: problems.append("POSTGRES_PASSWORD is not set")
elif pw == "dev_only_password": problems.append("POSTGRES_PASSWORD is the development default")
elif not re.fullmatch(r"[A-Za-z0-9._~-]+", pw): problems.append("POSTGRES_PASSWORD is not URL-safe (allowed: A-Za-z0-9._~-)")
# The least-privilege role used by web and worker (task I01): its own URL-safe secret, never the owner's, never a dev default.
app = env.get("APP_DB_PASSWORD", "")
if not app: problems.append("APP_DB_PASSWORD is not set")
elif app == "dev_only_password" or app.startswith("dev_only"): problems.append("APP_DB_PASSWORD is a development default")
elif not re.fullmatch(r"[A-Za-z0-9._~-]+", app): problems.append("APP_DB_PASSWORD is not URL-safe (allowed: A-Za-z0-9._~-)")
elif len(app) < 16: problems.append("APP_DB_PASSWORD is shorter than 16 characters")
if app and app == pw: problems.append("APP_DB_PASSWORD is the same as POSTGRES_PASSWORD (the owner and the app role need different secrets)")
if app and app == env.get("BETTER_AUTH_SECRET", "") : problems.append("APP_DB_PASSWORD is the same as BETTER_AUTH_SECRET")
db = env.get("POSTGRES_DB", "")
if not db: problems.append("POSTGRES_DB is not set")
elif db == "marketplace_dev": problems.append("POSTGRES_DB is the development database name")
sec = env.get("BETTER_AUTH_SECRET", "")
if len(sec) < 32: problems.append("BETTER_AUTH_SECRET is shorter than 32 characters")
if "replace-with" in sec: problems.append("BETTER_AUTH_SECRET is a placeholder")
if not env.get("BETTER_AUTH_URL", "").startswith("https://"): problems.append("BETTER_AUTH_URL is not https")
# Credential encryption keys (task M03, decision #114; web and worker): `id:base64` entries, the first is current. Missing, a placeholder or anything that is
# not a 32-byte base64 key is refused: production would otherwise fail closed (no account can connect) or, worse, run on a guessable key. Never printed.
keys = env.get("MARKETPLACE_CREDENTIAL_KEYS", "").strip()
if not keys: problems.append("MARKETPLACE_CREDENTIAL_KEYS is not set (run pnpm stack:init, or generate id:base64 of 32 random bytes)")
elif "replace" in keys.lower() or "changeme" in keys.lower() or "example" in keys.lower(): problems.append("MARKETPLACE_CREDENTIAL_KEYS is a placeholder")
else:
    entries = [e.strip() for e in keys.split(",")]
    parsed = [e.split(":", 1) for e in entries]
    if len(entries) > 5 or any(len(p) != 2 or not re.fullmatch(r"[a-z][a-z0-9_-]{0,23}", p[0]) or not re.fullmatch(r"[A-Za-z0-9+/]{43}=", p[1]) or "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/".index(p[1][42]) % 4 != 0 for p in parsed) \
       or len({p[0] for p in parsed if len(p) == 2}) != len(parsed) or len({p[1] for p in parsed if len(p) == 2}) != len(parsed):
        problems.append("MARKETPLACE_CREDENTIAL_KEYS has an invalid format (comma-separated id:base64 entries of 32-byte keys, ids and keys unique, at most 5)")
    elif any(len(set(p[1])) <= 4 for p in parsed):
        problems.append("MARKETPLACE_CREDENTIAL_KEYS is not random (a key with almost no distinct characters)")
# APP_URL (worker only: the review link in Telegram notifications). Empty falls back to BETTER_AUTH_URL in compose.yaml (checked above),
# so empty is a warning; a value that is set must be https (a link to an http origin leaks the review path in clear text).
app_url = env.get("APP_URL", "")
warnings = []
if not app_url: warnings.append("APP_URL is empty: the notification review link falls back to BETTER_AUTH_URL")
elif not app_url.startswith("https://"): problems.append("APP_URL is not https")
# Telegram ingress (task C01, worker only). Optional: an empty token means no Telegram. When set it must be well formed, polling only, and
# TELEGRAM_API_BASE (a test aid that would redirect the token) must stay unset or the official host.
tg_token = env.get("TELEGRAM_BOT_TOKEN", "")
if tg_token:
    if not re.fullmatch(r"\d{6,12}:[A-Za-z0-9_-]{30,}", tg_token): problems.append("TELEGRAM_BOT_TOKEN has an invalid format")
    if not re.fullmatch(r"[1-9][0-9]{0,14}(,\s*[1-9][0-9]{0,14})*", env.get("TELEGRAM_ALLOWED_USER_IDS", "")): problems.append("TELEGRAM_ALLOWED_USER_IDS must list numeric user ids when TELEGRAM_BOT_TOKEN is set")
if env.get("TELEGRAM_MODE", "") not in ("", "polling"): problems.append("TELEGRAM_MODE must be polling (webhook is not built)")
if env.get("TELEGRAM_API_BASE", "") not in ("", "https://api.telegram.org", "https://api.telegram.org/"): problems.append("TELEGRAM_API_BASE is set: it is a test aid and must be unset in production")
if env.get("TELEGRAM_ALLOW_TEST_API_BASE", ""): problems.append("TELEGRAM_ALLOW_TEST_API_BASE is set: it is a test flag and must be unset in production")
# Proxy config: render the prod stack and look at what the proxy mounts.
r = subprocess.run(["docker", "compose", "--env-file", env_file, "-f", "compose.yaml", "-f", "compose.prod.yaml", "config", "--format", "json"],
                   cwd=root, capture_output=True, text=True)
if r.returncode != 0:
    problems.append("compose.yaml + compose.prod.yaml do not render with this env file")
else:
    vols = json.loads(r.stdout)["services"]["proxy"].get("volumes", [])
    if any(str(v.get("source", "")).endswith("infrastructure/proxy/Caddyfile") for v in vols):
        problems.append("proxy still uses the dev Caddyfile (production ingress is open decision #69)")
for w in warnings: print("WARN", w)
for p in problems: print("FAIL", p)
print("preflight:", "FAILED" if problems else "passed")
sys.exit(1 if problems else 0)
PY
