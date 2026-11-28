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
BETTER_AUTH_SECRET=smoke-fake-secret-0123456789abcdef0123456789
BETTER_AUTH_URL=http://127.0.0.1:$PORT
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
  if [[ "${SMOKE_NO_BUILD:-}" == "1" ]]; then for s in web worker migrate; do docker rmi "$PROJECT-$s:latest" >/dev/null 2>&1; done; fi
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
[[ "$(curl -s "$URL/api/auth/get-session")" == null ]] && ok "get-session null" || bad "get-session"
[[ "$(curl -s -o /dev/null -w '%{http_code}' -X POST -H 'Content-Type: application/json' -d '{}' "$URL/api/auth/sign-up/email")" == 404 ]] && ok "sign-up 404" || bad "sign-up"
[[ "$(curl -s -o /dev/null -w '%{http_code}' -X POST -H 'Origin: http://evil.example' -H 'Content-Type: application/json' -d '{"email":"a@b.co","password":"not-a-real-password-0000"}' "$URL/api/auth/sign-in/email")" == 403 ]] && ok "foreign Origin 403" || bad "foreign Origin"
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

t0=$SECONDS; "${BASE[@]}" stop -t 10 worker >/dev/null 2>&1
wc="$(docker inspect -f '{{.State.ExitCode}}' "$("${BASE[@]}" ps -a -q worker)")"
[[ "$wc" == 0 && $((SECONDS-t0)) -lt 8 ]] && ok "worker stops with exit 0 in $((SECONDS-t0))s" || bad "worker stop (exit $wc, $((SECONDS-t0))s)"

[[ $fails -eq 0 ]] && echo "stack-smoke: all passed" || { echo "stack-smoke: $fails failed"; exit 1; }
