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
db = env.get("POSTGRES_DB", "")
if not db: problems.append("POSTGRES_DB is not set")
elif db == "marketplace_dev": problems.append("POSTGRES_DB is the development database name")
sec = env.get("BETTER_AUTH_SECRET", "")
if len(sec) < 32: problems.append("BETTER_AUTH_SECRET is shorter than 32 characters")
if "replace-with" in sec: problems.append("BETTER_AUTH_SECRET is a placeholder")
if not env.get("BETTER_AUTH_URL", "").startswith("https://"): problems.append("BETTER_AUTH_URL is not https")
# Proxy config: render the prod stack and look at what the proxy mounts.
r = subprocess.run(["docker", "compose", "--env-file", env_file, "-f", "compose.yaml", "-f", "compose.prod.yaml", "config", "--format", "json"],
                   cwd=root, capture_output=True, text=True)
if r.returncode != 0:
    problems.append("compose.yaml + compose.prod.yaml do not render with this env file")
else:
    vols = json.loads(r.stdout)["services"]["proxy"].get("volumes", [])
    if any(str(v.get("source", "")).endswith("infrastructure/proxy/Caddyfile") for v in vols):
        problems.append("proxy still uses the dev Caddyfile (production ingress is open decision #69)")
for p in problems: print("FAIL", p)
print("preflight:", "FAILED" if problems else "passed")
sys.exit(1 if problems else 0)
PY
