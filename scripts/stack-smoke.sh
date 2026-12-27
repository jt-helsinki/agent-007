#!/usr/bin/env bash
# Manual end-to-end smoke test of the Docker stack (task F03). Needs Docker; NOT part of scripts/check.sh.
# Uses a throwaway compose project, a random proxy/postgres port and a temp env file with fake values, and always
# removes ITS OWN project (containers, networks, volumes) on exit. Never touches the marketplace-manager project.
# SMOKE_NO_CACHE=1 builds without cache (clean first run).
# SMOKE_NO_BUILD=1 builds and pulls NOTHING: it tags the already-built local images (marketplace-manager-web, -worker,
# -migrate) for the throwaway project and starts with --pull never. It tests the compose files on a clean volume
# (first-run migration, healthchecks, persistence, fail-closed) but NOT Dockerfile changes: the writable-storage check
# is skipped, because it needs an image built from the current Dockerfile.
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
PROJECT="mm-f03-smoke-$$"
PORT=$(python3 -c 'import socket;s=socket.socket();s.bind(("127.0.0.1",0));print(s.getsockname()[1]);s.close()')
T="$(mktemp -d)"
cat > "$T/env" <<E
POSTGRES_PASSWORD=smoke-fake-password
APP_DB_PASSWORD=smoke-fake-app-password-0123456789
APP_URL=http://127.0.0.1:$PORT
PROXY_PORT=$PORT
E
BASE=(docker compose -p "$PROJECT" --env-file "$T/env" -f compose.yaml)
DEV=("${BASE[@]}" -f compose.dev.yaml)
fails=0
ok() { echo "ok   $1"; }
bad() { echo "FAIL $1"; fails=$((fails+1)); }
cleanup() {
  # Only volumes of this throwaway project may be removed.
  [[ "$PROJECT" == mm-f03-smoke-* ]] || { echo "refusing cleanup: unexpected project name" >&2; return; }
  "${BASE[@]}" down -v --remove-orphans >/dev/null 2>&1
  # The project's own images (built, or tagged from the local ones) are removed in both modes: each run left about 1.1 GB behind.
  for s in web worker migrate; do docker rmi "$PROJECT-$s:latest" >/dev/null 2>&1; done
  rm -rf "$T"
}
trap cleanup EXIT
status() { docker inspect -f '{{.State.Health.Status}}' "$("${BASE[@]}" ps -q "$1")" 2>/dev/null; }
URL="http://127.0.0.1:$PORT"

if [[ "${SMOKE_NO_BUILD:-}" == "1" ]]; then
  # No build, no pull: reuse the images already built for the real project. Every image must exist locally.
  for s in web worker migrate; do
    docker tag "marketplace-manager-$s:latest" "$PROJECT-$s:latest" 2>/dev/null || { echo "SMOKE_NO_BUILD needs the local image marketplace-manager-$s:latest (run pnpm stack:up once)"; exit 1; }
  done
  UP_FLAGS=(--no-build --pull never)
  echo "note: SMOKE_NO_BUILD=1, testing the compose files with existing images; Dockerfile changes are NOT covered"
else
  UP_FLAGS=(--build)
  if [[ "${SMOKE_NO_CACHE:-}" == "1" ]]; then "${BASE[@]}" build --no-cache >"$T/build.log" 2>&1 || { echo "build failed"; tail -20 "$T/build.log"; exit 1; }; fi
fi
"${BASE[@]}" up -d "${UP_FLAGS[@]}" --wait >"$T/up.log" 2>&1 && ok "stack up and healthy (base, no dev override)" || { bad "stack up"; tail -20 "$T/up.log"; "${BASE[@]}" logs --tail 30 migrate web 2>&1 | tail -30; exit 1; }

[[ "$(curl -s -o /dev/null -w '%{http_code}' "$URL/api/health")" == 200 ]] && ok "/api/health 200 through Caddy" || bad "/api/health"
[[ "$(curl -s -o /dev/null -w '%{http_code}' "$URL/")" == 200 ]] && ok "/ 200" || bad "/"
[[ "$(curl -s -o /dev/null -w '%{http_code}' -H 'Host: evil.example' "$URL/api/health")" == 421 ]] && ok "foreign Host 421" || bad "foreign Host"
mig="$("${BASE[@]}" ps -a -q migrate)"; [[ "$(docker inspect -f '{{.State.ExitCode}}' "$mig")" == 0 ]] && ok "migrate exited 0" || bad "migrate exit code"
for s in web worker proxy postgres; do [[ "$(status $s)" == healthy ]] && ok "$s healthy" || bad "$s healthy"; done
# Better Auth was removed (task H13, Clerk is the sign-in): its routes must not exist. The foreign-Origin (CSRF) rule is covered by the web tests.
for p in get-session sign-up/email sign-in/email; do
  [[ "$(curl -s -o /dev/null -w '%{http_code}' "$URL/api/auth/$p")" == 404 ]] && ok "/api/auth/$p 404 (removed)" || bad "/api/auth/$p still answers"
done
if [[ "${SMOKE_NO_BUILD:-}" == "1" ]]; then echo "skip web storage writable (needs an image built from the current Dockerfile)"
else "${BASE[@]}" exec -T web sh -c 'touch /data/storage/x && rm /data/storage/x' && ok "web storage writable" || bad "web storage writable"; fi

psql() { "${BASE[@]}" exec -T postgres psql -U marketplace -d marketplace_dev -tA -c "$1"; }
# Least-privilege database role (task I01): web and worker connect as marketplace_app, the owner is used only by migrate.
for s in web worker; do
  u="$("${BASE[@]}" exec -T "$s" node -e "console.log(new URL(process.env.DATABASE_URL).username)" 2>/dev/null)"
  [[ "$u" == marketplace_app ]] && ok "$s connects as marketplace_app" || bad "$s database user ($u)"
done
[[ "$(psql "select count(*) > 0 from pg_stat_activity where usename = 'marketplace_app'" 2>/dev/null)" == t ]] && ok "marketplace_app has live connections (web/health used it)" || bad "no marketplace_app connection"
app_psql() { "${BASE[@]}" exec -T -e PGPASSWORD=smoke-fake-app-password-0123456789 postgres psql -h 127.0.0.1 -U marketplace_app -d marketplace_dev -tA -c "$1" 2>&1; }
[[ "$(app_psql 'select count(*) from workspaces')" == 0 ]] && ok "app role can read the migrated schema" || bad "app role read"
out="$(app_psql 'create table app_role_ddl_probe (id int)')"; [[ "$out" == *"permission denied"* ]] && ok "app role cannot create tables" || bad "app role can create tables ($out)"
out="$(app_psql 'truncate workspaces')"; [[ "$out" == *"permission denied"* ]] && ok "app role cannot TRUNCATE" || bad "app role can truncate ($out)"
out="$(app_psql 'drop table workspaces')"; [[ "$out" == *"must be owner"* ]] && ok "app role cannot drop tables" || bad "app role can drop tables ($out)"
[[ "$(psql "select rolsuper from pg_roles where rolname = 'marketplace_app'")" == f ]] && ok "app role is not a superuser" || bad "app role superuser"
# Graphile Worker (task I04): the migrate service installed its schema as the owner; the app role works the queue but cannot change it.
[[ "$(psql "select count(*) > 10 from graphile_worker.migrations")" == t ]] && ok "graphile_worker schema installed by migrate" || bad "graphile_worker schema missing"
out="$(app_psql 'create table graphile_worker.app_role_ddl_probe (id int)')"; [[ "$out" == *"permission denied"* ]] && ok "app role cannot create tables in graphile_worker" || bad "app role can create in graphile_worker ($out)"
out="$(app_psql 'truncate graphile_worker._private_jobs')"; [[ "$out" == *"permission denied"* ]] && ok "app role cannot TRUNCATE the job tables" || bad "app role can truncate jobs ($out)"
out="$(app_psql 'drop table graphile_worker._private_jobs')"; [[ "$out" == *"must be owner"* ]] && ok "app role cannot drop the job tables" || bad "app role can drop job tables ($out)"
[[ "$(psql "select count(*) > 0 from pg_stat_activity where application_name = 'worker' and usename = 'marketplace_app'")" == t ]] && ok "worker connections: application_name worker, as marketplace_app" || bad "worker application_name or role"
"${BASE[@]}" exec -T worker sh -c 'test -f dist/index.js && ! test -e src && ! test -e node_modules/@clerk && ! test -e node_modules/@marketplace' && ok "worker image: bundle only, no TypeScript sources, no better-auth, no workspace packages" || bad "worker image layout"
# End to end: enqueue as the APP role in one transaction (add_job + job_records, what web does), the worker runs it.
psql "insert into workspaces (name) values ('smoke workspace')" >/dev/null 2>&1
jid="$(app_psql "with w as (select id from workspaces limit 1), j as (select id from graphile_worker.add_job('system.ping', '{}'::json, max_attempts => 3, priority => 10)), r as (insert into job_records (workspace_id, job_type, queue_job_id, status, priority, max_attempts) select w.id, 'system.ping', j.id::text, 'queued', 10, 3 from w, j returning queue_job_id) select queue_job_id from r" | head -1)"
[[ "$jid" =~ ^[0-9]+$ ]] && ok "app role enqueued a ping (add_job + ledger row in one statement)" || bad "enqueue as app role ($jid)"
st=""; for _ in $(seq 1 30); do st="$(psql "select status from job_records where queue_job_id = '$jid'" 2>/dev/null)"; [[ "$st" == succeeded ]] && break; sleep 1; done
[[ "$st" == succeeded ]] && ok "worker ran the ping job end to end (ledger: succeeded)" || bad "ping job status ($st)"
[[ "$(psql "select count(*) from graphile_worker.jobs")" == 0 ]] && ok "finished job removed from the queue; the ledger keeps the history" || bad "queue not empty"
hb=0; for _ in $(seq 1 50); do hb="$(psql "select count(*) from settings where key = 'worker.heartbeat'" 2>/dev/null)"; [[ "$hb" == 1 ]] && break; sleep 1; done
[[ "$hb" == 1 ]] && ok "worker wrote its database heartbeat (settings worker.heartbeat)" || bad "database heartbeat ($hb)"
"${BASE[@]}" logs worker 2>&1 | grep -qE 'postgres://|smoke-fake-app-password|smoke-fake-password' && bad "a credential appeared in the worker log" || ok "worker log has no connection string or password"
psql "delete from job_records; delete from settings; delete from workspaces" >/dev/null 2>&1

# Re-running migrate (a restart of the stack) must be idempotent, including the role step.
"${BASE[@]}" run --rm migrate >"$T/migrate2.log" 2>&1 && ok "migrate re-run is idempotent" || { bad "migrate re-run"; tail -5 "$T/migrate2.log"; }
grep -q smoke-fake-app-password "$T/migrate2.log" "$T/up.log" && bad "APP_DB_PASSWORD leaked into a log" || ok "APP_DB_PASSWORD not in migrate or compose logs"

# Postgres is not reachable from the host without the dev override: it must have no published port.
# (`compose port` prints ":0" for an unpublished port, so ask Docker for the container's real port bindings.)
[[ "$(docker inspect -f '{{json .NetworkSettings.Ports}}' "$("${BASE[@]}" ps -q postgres)")" == '{"5432/tcp":null}' ]] && ok "postgres has no published port in base" || bad "postgres published"

psql 'create table smoke_persist(v text); insert into smoke_persist values ($$kept$$)' >/dev/null 2>&1 && ok "row written" || bad "row write"
"${BASE[@]}" down >/dev/null 2>&1; "${BASE[@]}" up -d --wait >"$T/up2.log" 2>&1 || bad "second up"
[[ "$(psql 'select v from smoke_persist' 2>/dev/null)" == kept ]] && ok "data persisted across down/up" || bad "persistence"
psql 'drop table smoke_persist' >/dev/null 2>&1

# Fail closed: no database means unhealthy, not "ok".
"${BASE[@]}" stop postgres >/dev/null 2>&1
code=000; for _ in $(seq 1 20); do code="$(curl -s -o /dev/null -w '%{http_code}' "$URL/api/health")"; [[ "$code" == 503 ]] && break; sleep 1; done
[[ "$code" == 503 ]] && ok "postgres stopped: /api/health 503" || bad "fail-closed (got $code)"
w=starting; for _ in $(seq 1 40); do w="$(status web)"; [[ "$w" == unhealthy ]] && break; sleep 2; done
[[ "$w" == unhealthy ]] && ok "web unhealthy while postgres is down" || bad "web health while db down ($w)"
"${BASE[@]}" start postgres >/dev/null 2>&1
# Losing the database makes the worker stop and Docker restart it (by design); wait until it is healthy again, or the stop check below reads a restarting container.
w=starting; for _ in $(seq 1 60); do w="$(status worker)"; [[ "$w" == healthy ]] && break; sleep 2; done
[[ "$w" == healthy ]] && ok "worker healthy again after postgres returned" || bad "worker recovery ($w)"

t0=$SECONDS; "${BASE[@]}" stop -t 10 worker >/dev/null 2>&1
wc="$(docker inspect -f '{{.State.ExitCode}}' "$("${BASE[@]}" ps -a -q worker)")"
[[ "$wc" == 0 && $((SECONDS-t0)) -lt 8 ]] && ok "worker stops with exit 0 in $((SECONDS-t0))s" || bad "worker stop (exit $wc, $((SECONDS-t0))s)"

[[ $fails -eq 0 ]] && echo "stack-smoke: all passed" || { echo "stack-smoke: $fails failed"; exit 1; }
