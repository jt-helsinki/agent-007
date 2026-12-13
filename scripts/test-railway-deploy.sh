#!/usr/bin/env bash
# Offline tests for scripts/railway-deploy.sh (task H09). A fake `railway` CLI stands in for the real one: no network, no token, no Docker.
#   bash scripts/test-railway-deploy.sh      (also: pnpm test:railway-deploy, part of scripts/check.sh)
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
pass=0; fail=0
ok() { echo "ok   $1"; pass=$((pass+1)); }
bad() { echo "FAIL $1"; fail=$((fail+1)); }

# The shim. Per service the poll answers come from SHIM_STATUS_<service> (comma list, the last one repeats), the upload from SHIM_UP_<service>
# (ok, fail, noid). The CLI has no `logs` call in the shim: the script must not need one.
cat > "$T/railway" <<'SHIM'
#!/usr/bin/env bash
state="$SHIM_DIR"
svc=""; args=("$@")
for ((i=0;i<${#args[@]};i++)); do [[ "${args[$i]}" == "--service" ]] && svc="${args[$((i+1))]}"; done
echo "$1 $2 svc=$svc" >> "$state/calls"
bump() { local f="$state/$1"; local n=0; [[ -f "$f" ]] && n="$(cat "$f")"; n=$((n+1)); echo "$n" > "$f"; echo "$n"; }
case "$1" in
  up)
    mode="SHIM_UP_${svc//-/_}"; mode="${!mode:-ok}"
    [[ "$mode" == fail ]] && { echo "upload error with TOKEN-LEAK-CHECK"; exit 1; }
    [[ "$mode" == noid ]] && { echo '{"queued":true}'; exit 0; }
    echo "{\"deploymentId\":\"dep-$svc\",\"queued\":true}" ;;
  deployment)
    n="$(bump "polls-$svc")"
    v="SHIM_STATUS_${svc//-/_}"; list="${!v:-SUCCESS}"
    IFS=, read -r -a seq <<< "$list"
    idx=$((n-1)); (( idx >= ${#seq[@]} )) && idx=$((${#seq[@]}-1))
    s="${seq[$idx]}"
    # another, NEWER deployment of the same service is always listed and always SUCCESS: it must never be mistaken for ours
    other="{\"id\":\"dep-newer-$svc\",\"status\":\"SUCCESS\"}"
    if [[ "$s" == NOTLISTED ]]; then echo "[$other]"; else echo "[$other,{\"id\":\"dep-$svc\",\"status\":\"$s\"}]"; fi ;;
  *) echo "unexpected: $*" >&2; exit 9 ;;
esac
SHIM
chmod +x "$T/railway"

run() { # name, expected rc, then env assignments as args
  local name="$1" want="$2"; shift 2
  rm -rf "$T/s"; mkdir -p "$T/s"
  out="$(env SHIM_DIR="$T/s" RAILWAY_BIN="$T/railway" RAILWAY_TOKEN="TOKEN-LEAK-CHECK" RAILWAY_POLL_S=1 RAILWAY_DEPLOY_TIMEOUT_S=3 "$@" bash "$ROOT/scripts/railway-deploy.sh" 2>&1)"; rc=$?
  calls="$(cat "$T/s/calls" 2>/dev/null)"
  if [[ $rc -eq $want ]]; then ok "$name (rc $rc)"; else bad "$name: rc $rc, wanted $want"; echo "$out" | sed 's/^/     /'; fi
  if [[ "$out" == *TOKEN-LEAK-CHECK* ]]; then bad "$name: the token or a provider message leaked into the output"; fi
}
uploaded() { grep -c "^up " <<< "$calls" || true; }
order() { grep "^up " <<< "$calls" | sed 's/.*svc=//' | tr '\n' ' '; }

run "happy path: worker then web, in order, each waited for" 0 SHIM_STATUS_worker=BUILDING,DEPLOYING,SUCCESS SHIM_STATUS_web=BUILDING,SUCCESS RAILWAY_DEPLOY_TIMEOUT_S=30
[[ "$(order)" == "worker web " ]] && ok "services are uploaded in the order worker web" || bad "order was: $(order)"
[[ "$out" == *"all services deployed"* ]] && ok "the output says everything deployed" || bad "missing the success line"
! grep -q "^logs" <<< "$calls" && ok "no log scraping is needed any more" || bad "the script called logs"

run "a deployment that is not listed yet is waited for" 0 RAILWAY_DEPLOY_SERVICES=web SHIM_STATUS_web=NOTLISTED,QUEUED,SUCCESS RAILWAY_DEPLOY_TIMEOUT_S=30
run "a newer deployment's SUCCESS is not ours: ours failed" 1 RAILWAY_DEPLOY_SERVICES=web SHIM_STATUS_web=BUILDING,FAILED

run "a failed worker deployment (its pre-deploy migration failed) stops the run: web is never uploaded" 1 SHIM_STATUS_worker=BUILDING,FAILED RAILWAY_DEPLOY_TIMEOUT_S=30
[[ "$(order)" == "worker " ]] && ok "web was not uploaded after a failed migration" || bad "order was: $(order)"
run "a failed web deployment is a failure after the worker deployed" 1 SHIM_STATUS_worker=SUCCESS SHIM_STATUS_web=BUILDING,FAILED RAILWAY_DEPLOY_TIMEOUT_S=30
[[ "$(order)" == "worker web " ]] && ok "worker was deployed first" || bad "order was: $(order)"
for st in CRASHED SKIPPED REMOVED SLEEPING; do run "status $st is a failure" 1 RAILWAY_DEPLOY_SERVICES=web SHIM_STATUS_web="$st"; done
run "NEEDS_APPROVAL is reported, not polled forever" 1 RAILWAY_DEPLOY_SERVICES=web SHIM_STATUS_web=NEEDS_APPROVAL RAILWAY_DEPLOY_TIMEOUT_S=30
[[ "$out" == *"waiting for approval"* ]] && ok "the approval wait is named" || bad "no approval message"
run "still building at the timeout is a failure" 1 RAILWAY_DEPLOY_SERVICES=web SHIM_STATUS_web=BUILDING
[[ "$out" == *"no verdict after 3s"* ]] && ok "the timeout is named" || bad "no timeout message"

run "a failed upload stops at once and the provider text is not echoed" 1 SHIM_UP_worker=fail
[[ "$(uploaded)" == 1 ]] && ok "nothing after the failed upload" || bad "uploads: $(uploaded)"
run "an upload answer without a deployment id fails" 1 RAILWAY_DEPLOY_SERVICES=web SHIM_UP_web=noid

run "no token is a setup error" 2 RAILWAY_TOKEN=
run "a bad service name is a setup error" 2 "RAILWAY_DEPLOY_SERVICES=web;rm"
run "a non-numeric timeout is a setup error" 2 RAILWAY_DEPLOY_TIMEOUT_S=abc
run "a zero poll interval is a setup error" 2 RAILWAY_POLL_S=0
run "a missing CLI is a setup error" 2 RAILWAY_BIN=/nonexistent/railway

echo; if [[ $fail -eq 0 ]]; then echo "railway-deploy: all $pass passed"; else echo "railway-deploy: $fail failed, $pass passed"; exit 1; fi
