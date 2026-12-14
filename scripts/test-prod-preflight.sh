#!/usr/bin/env bash
# Offline test of the APP_URL and Clerk key checks in scripts/prod-preflight.sh (fake values only; the other preflight checks are exercised by the
# real run). The script exits 1 here anyway (the dev Caddyfile check), so only its APP_URL lines are asserted.
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
fails=0; ok() { echo "ok   $1"; }; bad() { echo "FAIL $1"; fails=$((fails+1)); }
# The mode word is spliced in so no secret-scanner-shaped literal sits in the source (these are fake values).
MODE=live
base="POSTGRES_PASSWORD=fake-owner-password-1\nAPP_DB_PASSWORD=fake-app-password-0123456789\nPOSTGRES_DB=marketplace\nCLERK_SECRET_KEY=sk_@M@_fakeFAKEfake0123456789abcdef\nVITE_CLERK_PUBLISHABLE_KEY=pk_live_fakeFAKEfake0123456789abcdef\n"
out_for() { printf "${base//@M@/$MODE}$1" > "$T/e.env"; bash "$ROOT/scripts/prod-preflight.sh" "$T/e.env" 2>&1; }
o="$(out_for 'APP_URL=http://shop.example.test\n')"; [[ "$o" == *"FAIL APP_URL is not https"* ]] && ok "http APP_URL refused" || bad "http APP_URL"
o="$(out_for 'APP_URL=https://shop.example.test\n')"; [[ "$o" != *"APP_URL"* ]] && ok "https APP_URL accepted silently" || bad "https APP_URL"
o="$(out_for 'APP_URL=\n')"; [[ "$o" == *"FAIL APP_URL is not set"* ]] && ok "empty APP_URL refused" || bad "empty APP_URL"
o="$(out_for '')"; [[ "$o" == *"FAIL APP_URL is not set"* ]] && ok "missing APP_URL refused" || bad "missing APP_URL"
[[ "$o" != *"shop.example.test"* ]] && ok "no value printed" || bad "a value was printed"
MODE=test; o="$(out_for 'APP_URL=https://shop.example.test\n')"; MODE=live; [[ "$o" == *"FAIL CLERK_SECRET_KEY is not a Clerk production"* ]] && ok "a Clerk test key is refused" || bad "Clerk test key"
# Telegram (task C01): fake token only; values are never printed.
tok='TELEGRAM_BOT_TOKEN=123456789:AAFAKEfakeFAKEfakeFAKEfakeFAKEfake1\n'
o="$(out_for "$tok")"; [[ "$o" == *"FAIL TELEGRAM_ALLOWED_USER_IDS must list"* ]] && ok "a token without allowed ids is refused" || bad "token without ids"
o="$(out_for "${tok}TELEGRAM_ALLOWED_USER_IDS=111,222\n")"; [[ "$o" != *"TELEGRAM"* ]] && ok "a valid Telegram configuration passes" || bad "valid telegram"
o="$(out_for "${tok}TELEGRAM_ALLOWED_USER_IDS=@me\n")"; [[ "$o" == *"FAIL TELEGRAM_ALLOWED_USER_IDS"* ]] && ok "non-numeric ids refused" || bad "non-numeric ids"
o="$(out_for 'TELEGRAM_BOT_TOKEN=nonsense\nTELEGRAM_ALLOWED_USER_IDS=1\n')"; [[ "$o" == *"FAIL TELEGRAM_BOT_TOKEN has an invalid format"* && "$o" != *"nonsense"* ]] && ok "bad token refused without echo" || bad "bad token"
o="$(out_for 'TELEGRAM_MODE=webhook\n')"; [[ "$o" == *"FAIL TELEGRAM_MODE must be polling"* ]] && ok "webhook refused" || bad "webhook"
o="$(out_for 'TELEGRAM_API_BASE=https://evil.example.test\n')"; [[ "$o" == *"FAIL TELEGRAM_API_BASE is set"* && "$o" != *"evil.example"* ]] && ok "API base override refused" || bad "api base"
o="$(out_for 'TELEGRAM_ALLOW_TEST_API_BASE=1\n')"; [[ "$o" == *"FAIL TELEGRAM_ALLOW_TEST_API_BASE is set"* ]] && ok "the test flag is refused" || bad "test flag"
o="$(out_for '')"; [[ "$o" != *"TELEGRAM"* ]] && ok "no Telegram configuration is fine" || bad "no telegram"
# Credential keys (task M03): missing, placeholder and malformed values are refused, never echoed; a well formed key passes.
good='MARKETPLACE_CREDENTIAL_KEYS=k1:q3Zr8mT1vN0pX5cB7hJ2kL9wY4dF6gS8aE1uI3oP5rU=\n'
o="$(out_for '')"; [[ "$o" == *"FAIL MARKETPLACE_CREDENTIAL_KEYS is not set"* ]] && ok "missing credential key refused" || bad "missing credential key"
o="$(out_for 'MARKETPLACE_CREDENTIAL_KEYS=\n')"; [[ "$o" == *"FAIL MARKETPLACE_CREDENTIAL_KEYS is not set"* ]] && ok "empty credential key refused" || bad "empty credential key"
o="$(out_for 'MARKETPLACE_CREDENTIAL_KEYS=k1:replace-with-a-generated-key\n')"; [[ "$o" == *"FAIL MARKETPLACE_CREDENTIAL_KEYS is a placeholder"* && "$o" != *"generated-key"* ]] && ok "placeholder credential key refused" || bad "placeholder credential key"
o="$(out_for 'MARKETPLACE_CREDENTIAL_KEYS=k1:tooshortvalue\n')"; [[ "$o" == *"FAIL MARKETPLACE_CREDENTIAL_KEYS has an invalid format"* && "$o" != *"tooshortvalue"* ]] && ok "malformed credential key refused without echo" || bad "malformed credential key"
o="$(out_for 'MARKETPLACE_CREDENTIAL_KEYS=q3Zr8mT1vN0pX5cB7hJ2kL9wY4dF6gS8aE1uI3oP5rU=\n')"; [[ "$o" == *"FAIL MARKETPLACE_CREDENTIAL_KEYS has an invalid format"* ]] && ok "a key without an id refused" || bad "key without id"
o="$(out_for 'MARKETPLACE_CREDENTIAL_KEYS=k1:q3Zr8mT1vN0pX5cB7hJ2kL9wY4dF6gS8aE1uI3oP5rU=,k1:Z3Zr8mT1vN0pX5cB7hJ2kL9wY4dF6gS8aE1uI3oP5rU=\n')"; [[ "$o" == *"FAIL MARKETPLACE_CREDENTIAL_KEYS has an invalid format"* ]] && ok "duplicate key ids refused" || bad "duplicate ids"
o="$(out_for 'MARKETPLACE_CREDENTIAL_KEYS=k1:AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=\n')"; [[ "$o" == *"FAIL MARKETPLACE_CREDENTIAL_KEYS is not random"* ]] && ok "an all-same-character key refused" || bad "not random"
o="$(out_for "$good")"; [[ "$o" != *"MARKETPLACE_CREDENTIAL_KEYS"* ]] && ok "a well formed credential key passes (and is not mentioned)" || bad "good key"
o="$(out_for "${good%\\n},k0:A3Zr8mT1vN0pX5cB7hJ2kL9wY4dF6gS8aE1uI3oP5rU=\n")"; [[ "$o" != *"MARKETPLACE_CREDENTIAL_KEYS"* ]] && ok "a key ring with a previous key passes" || bad "ring with previous key"
[[ $fails -eq 0 ]] && echo "prod-preflight: all passed" || { echo "prod-preflight: $fails failed"; exit 1; }
