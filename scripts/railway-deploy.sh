#!/usr/bin/env bash
# Deploys the services to Railway in order and waits for each deployment to REPORT SUCCESS (task H09, decision #147). Run by the GitHub Actions
# workflow .github/workflows/deploy.yml after the full check passed; can also be run by hand with a project token.
#   RAILWAY_TOKEN=<project token> bash scripts/railway-deploy.sh
# Order: migrate first (and its migrations must have FINISHED), then web, then worker. Any failure stops the run: nothing later is deployed.
# "Uploaded" or "queued" is not success: each deployment's own status is polled until SUCCESS (or a failing or unknown state, or the timeout).
# Environment (names only; the token is never printed):
#   RAILWAY_TOKEN              required. A Railway PROJECT token (a GitHub secret in CI).
#   RAILWAY_ENVIRONMENT        default production.
#   RAILWAY_DEPLOY_SERVICES    default "migrate web worker" (deployed in this order).
#   RAILWAY_DEPLOY_TIMEOUT_S   per service, default 1200.   RAILWAY_POLL_S   default 10.
#   MIGRATE_DONE_MARKER        default "app role ready": the last line the migration runner prints; the migrate service counts as done only when its
#                              deployment logs contain it (a deployment can report SUCCESS before the migrations finished).
#   RAILWAY_BIN                the CLI to call (tests give a shim).
# Exit: 0 all deployed, 1 a deployment failed or timed out, 2 bad setup.
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
RW="${RAILWAY_BIN:-railway}"
ENVIRONMENT="${RAILWAY_ENVIRONMENT:-production}"
SERVICES="${RAILWAY_DEPLOY_SERVICES:-migrate web worker}"
TIMEOUT="${RAILWAY_DEPLOY_TIMEOUT_S:-1200}"
POLL="${RAILWAY_POLL_S:-10}"
MARKER="${MIGRATE_DONE_MARKER:-app role ready}"

[[ -n "${RAILWAY_TOKEN:-}" ]] || { echo "RAILWAY_TOKEN is not set" >&2; exit 2; }
[[ "$TIMEOUT" =~ ^[0-9]+$ && "$POLL" =~ ^[0-9]+$ && "$POLL" -gt 0 ]] || { echo "RAILWAY_DEPLOY_TIMEOUT_S and RAILWAY_POLL_S must be whole numbers (poll above 0)" >&2; exit 2; }
for s in $SERVICES; do [[ "$s" =~ ^[a-z][a-z0-9-]{0,40}$ ]] || { echo "bad service name in RAILWAY_DEPLOY_SERVICES" >&2; exit 2; }; done
command -v "$RW" >/dev/null 2>&1 || { echo "the Railway CLI ($RW) is not installed" >&2; exit 2; }
export RAILWAY_TOKEN

# Prints the value of the first string field `deploymentId` or `id` found in the JSON on stdin (the upload answer).
json_id() { python3 -I -c '
import json,sys
def walk(o):
    if isinstance(o,dict):
        for k in ("deploymentId","id"):
            v=o.get(k)
            if isinstance(v,str) and v: return v
        for v in o.values():
            r=walk(v)
            if r: return r
    elif isinstance(o,list):
        for v in o:
            r=walk(v)
            if r: return r
try: print(walk(json.load(sys.stdin)) or "")
except Exception: print("")'; }

# Prints the status of deployment $1 found in the deployment list JSON on stdin (empty when it is not listed).
json_status() { python3 -I -c '
import json,sys
want=sys.argv[1]
def walk(o):
    if isinstance(o,dict):
        if want in (o.get("id"),o.get("deploymentId")) and isinstance(o.get("status"),str): return o["status"]
        for v in o.values():
            r=walk(v)
            if r: return r
    elif isinstance(o,list):
        for v in o:
            r=walk(v)
            if r: return r
try: print(walk(json.load(sys.stdin)) or "")
except Exception: print("")' "$1"; }

deploy_one() {
  local svc="$1" out id status waited=0
  echo "deploy: $svc: uploading"
  if ! out="$("$RW" up --detach --json --service "$svc" --environment "$ENVIRONMENT" 2>&1)"; then
    echo "deploy: $svc: the upload failed" >&2; return 1
  fi
  id="$(printf '%s' "$out" | json_id)"
  [[ -n "$id" ]] || { echo "deploy: $svc: the upload did not return a deployment id" >&2; return 1; }
  echo "deploy: $svc: deployment $id"
  while :; do
    status="$("$RW" deployment list --service "$svc" --environment "$ENVIRONMENT" --limit 20 --json 2>/dev/null | json_status "$id")"
    case "$status" in
      SUCCESS) break ;;
      FAILED|CRASHED|SKIPPED|REMOVED|REMOVING|SLEEPING) echo "deploy: $svc: deployment $id ended as $status" >&2; return 1 ;;
      NEEDS_APPROVAL) echo "deploy: $svc: deployment $id is waiting for approval in Railway" >&2; return 1 ;;
      *) : ;; # QUEUED, INITIALIZING, WAITING, BUILDING, DEPLOYING, empty (not listed yet): keep waiting
    esac
    if (( waited >= TIMEOUT )); then echo "deploy: $svc: no verdict after ${TIMEOUT}s (last status: ${status:-unknown})" >&2; return 1; fi
    sleep "$POLL"; waited=$((waited + POLL))
  done
  echo "deploy: $svc: deployment $id reported SUCCESS"
  if [[ "$svc" == "migrate" ]]; then
    # SUCCESS can be reported when the container starts, before the migrations ran: wait for the runner's last line.
    while :; do
      if "$RW" logs "$id" --service "$svc" --environment "$ENVIRONMENT" --deployment --lines 200 2>/dev/null | grep -qF -- "$MARKER"; then break; fi
      if (( waited >= TIMEOUT )); then echo "deploy: migrate: the migration did not report completion within ${TIMEOUT}s" >&2; return 1; fi
      sleep "$POLL"; waited=$((waited + POLL))
    done
    echo "deploy: migrate: migrations finished"
  fi
  return 0
}

for svc in $SERVICES; do
  deploy_one "$svc" || { echo "deploy: stopped at $svc; nothing after it was deployed" >&2; exit 1; }
done
echo "deploy: all services deployed"
