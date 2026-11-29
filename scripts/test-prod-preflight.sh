#!/usr/bin/env bash
# Offline test of the APP_URL checks in scripts/prod-preflight.sh (fake values only; the other preflight checks are exercised by the
# real run). The script exits 1 here anyway (the dev Caddyfile check), so only its APP_URL lines are asserted.
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
fails=0; ok() { echo "ok   $1"; }; bad() { echo "FAIL $1"; fails=$((fails+1)); }
base='POSTGRES_PASSWORD=fake-owner-password-1\nAPP_DB_PASSWORD=fake-app-password-0123456789\nPOSTGRES_DB=marketplace\nBETTER_AUTH_SECRET=fake-auth-secret-0123456789abcdef0123456789\nBETTER_AUTH_URL=https://shop.example.test\n'
out_for() { printf "$base$1" > "$T/e.env"; bash "$ROOT/scripts/prod-preflight.sh" "$T/e.env" 2>&1; }
o="$(out_for 'APP_URL=http://shop.example.test\n')"; [[ "$o" == *"FAIL APP_URL is not https"* ]] && ok "http APP_URL refused" || bad "http APP_URL"
o="$(out_for 'APP_URL=https://shop.example.test\n')"; [[ "$o" != *"APP_URL"* ]] && ok "https APP_URL accepted silently" || bad "https APP_URL"
o="$(out_for 'APP_URL=\n')"; [[ "$o" == *"WARN APP_URL is empty"* && "$o" != *"FAIL APP_URL"* ]] && ok "empty APP_URL warns (falls back to BETTER_AUTH_URL)" || bad "empty APP_URL"
o="$(out_for '')"; [[ "$o" == *"WARN APP_URL is empty"* ]] && ok "missing APP_URL warns" || bad "missing APP_URL"
[[ "$o" != *"shop.example.test"* ]] && ok "no value printed" || bad "a value was printed"
[[ $fails -eq 0 ]] && echo "prod-preflight: all passed" || { echo "prod-preflight: $fails failed"; exit 1; }
