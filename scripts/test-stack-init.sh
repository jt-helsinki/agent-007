#!/usr/bin/env bash
# Table-driven test for scripts/stack-init.sh. Uses a temp directory and fake values only; never touches the real stack.env.
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
EX="$T/example"
printf 'POSTGRES_PASSWORD=dev_only_password\nAPP_DB_PASSWORD=\nBETTER_AUTH_SECRET=\nMARKETPLACE_CREDENTIAL_KEYS=\nBETTER_AUTH_URL=http://127.0.0.1:8088\nAPP_URL=http://127.0.0.1:8088\n' > "$EX"
fails=0
ok() { echo "ok   $1"; }
bad() { echo "FAIL $1"; fails=$((fails+1)); }
mode() { stat -f %Lp "$1" 2>/dev/null || stat -c %a "$1"; }
run() { STACK_ENV_FILE="$F" STACK_ENV_EXAMPLE="$EX" STACK_INIT_SKIP_GIT_CHECK=1 bash "$ROOT/scripts/stack-init.sh" >"$T/out" 2>&1; }
secret_of() { grep -E '^BETTER_AUTH_SECRET=' "$1" | head -1 | cut -d= -f2-; }
app_of() { grep -E '^APP_DB_PASSWORD=' "$1" | head -1 | cut -d= -f2-; }
# APP_DB_PASSWORD must be generated: URL-safe (it is embedded in DATABASE_URL), long, not the auth secret, never printed.
check_app_generated() { # name
  a="$(app_of "$F")"
  if [[ "$a" =~ ^[A-Za-z0-9._~-]{16,}$ && "$a" != "$(secret_of "$F")" && $(grep -c '^APP_DB_PASSWORD=' "$F") -eq 1 ]] \
     && ! grep -qF "$a" "$T/out" && [[ "$(mode "$F")" == "600" ]]; then ok "$1"; else bad "$1"; fi
}
cred_of() { grep -E '^MARKETPLACE_CREDENTIAL_KEYS=' "$1" | head -1 | cut -d= -f2-; }
# MARKETPLACE_CREDENTIAL_KEYS (task M03, decision #114) must be generated as `k1:` + 32 random bytes in base64, exactly once, mode 600, and never printed.
check_cred_generated() { # name
  k="$(cred_of "$F")"
  if [[ "$k" =~ ^k1:[A-Za-z0-9+/]{43}=$ && $(grep -c '^MARKETPLACE_CREDENTIAL_KEYS=' "$F") -eq 1 && "$k" != "$(secret_of "$F")" ]] \
     && ! grep -qF "$k" "$T/out" && ! grep -qF "${k#k1:}" "$T/out" && [[ "$(mode "$F")" == "600" ]]; then ok "$1"; else bad "$1"; fi
}
leaked() { s="$(secret_of "$F")"; [[ -n "$s" ]] && grep -qF "$s" "$T/out"; }
check_generated() { # name
  s="$(secret_of "$F")"
  if [[ ${#s} -ge 32 && "$(mode "$F")" == "600" ]] && ! leaked && ! grep -q $'\r' "$F"; then ok "$1"; else bad "$1"; fi
}

F="$T/none.env"; run; check_generated "no file: created, secret generated, mode 600, not printed"
check_app_generated "no file: APP_DB_PASSWORD generated, URL-safe, distinct, not printed"
before="$(cat "$F")"; run; [[ "$(cat "$F")" == "$before" ]] && ok "idempotent: second run byte-identical" || bad "idempotent second run"

F="$T/real.env"; printf 'POSTGRES_PASSWORD=x\nBETTER_AUTH_SECRET=real-existing-secret-value\nBETTER_AUTH_URL=u\n' > "$F"; chmod 644 "$F"; run
[[ "$(secret_of "$F")" == "real-existing-secret-value" && "$(mode "$F")" == "600" ]] && ok "existing secret unchanged, mode fixed to 600" || bad "existing secret"

F="$T/appkeep.env"; printf 'POSTGRES_PASSWORD=x\nAPP_DB_PASSWORD=existing-app-password-value\nBETTER_AUTH_SECRET=s\nBETTER_AUTH_URL=u\n' > "$F"; run
[[ "$(app_of "$F")" == "existing-app-password-value" ]] && ok "existing APP_DB_PASSWORD unchanged" || bad "existing APP_DB_PASSWORD"
F="$T/appempty.env"; printf 'POSTGRES_PASSWORD=x\nAPP_DB_PASSWORD=\nBETTER_AUTH_SECRET=s\nBETTER_AUTH_URL=u\n' > "$F"; run; check_app_generated "empty APP_DB_PASSWORD replaced"
F="$T/appquoted.env"; printf 'POSTGRES_PASSWORD=x\nAPP_DB_PASSWORD=""\nBETTER_AUTH_SECRET=s\nBETTER_AUTH_URL=u\n' > "$F"; run; check_app_generated "quoted-empty APP_DB_PASSWORD replaced"
F="$T/appstale.env"; printf 'POSTGRES_PASSWORD=x\nBETTER_AUTH_SECRET=real-existing-secret-value\nBETTER_AUTH_URL=u\n' > "$F"; run
check_app_generated "stack.env from before I01 (no APP_DB_PASSWORD): key added and generated"
[[ "$(secret_of "$F")" == "real-existing-secret-value" ]] && ok "... and the existing auth secret is untouched" || bad "auth secret changed"
before="$(cat "$F")"; run; [[ "$(cat "$F")" == "$before" ]] && ok "idempotent: APP_DB_PASSWORD kept on re-run" || bad "idempotent app password"
F="$T/appcrlf.env"; printf 'POSTGRES_PASSWORD=x\r\nAPP_DB_PASSWORD=\r\nBETTER_AUTH_SECRET=\r\nBETTER_AUTH_URL=u\r\n' > "$F"; run; check_app_generated "CRLF file: APP_DB_PASSWORD generated"
F="$T/empty.env"; printf 'POSTGRES_PASSWORD=x\nBETTER_AUTH_SECRET=\nBETTER_AUTH_URL=u\n' > "$F"; run; check_generated "empty secret replaced"
F="$T/quoted.env"; printf 'POSTGRES_PASSWORD=x\nBETTER_AUTH_SECRET=""\nBETTER_AUTH_URL=u\n' > "$F"; run; check_generated "quoted-empty secret replaced"
F="$T/nonl.env"; printf 'POSTGRES_PASSWORD=x\nBETTER_AUTH_URL=u' > "$F"; run; check_generated "no trailing newline: key appended on its own line"
grep -qx 'BETTER_AUTH_URL=u' "$F" && ok "last line kept intact" || bad "last line corrupted"
F="$T/crlf.env"; printf 'POSTGRES_PASSWORD=x\r\nBETTER_AUTH_SECRET=\r\nBETTER_AUTH_URL=u\r\n' > "$F"; run; check_generated "CRLF file handled"
F="$T/missing.env"; printf 'POSTGRES_PASSWORD=x\n' > "$F"; run
grep -q '^BETTER_AUTH_URL=' "$F" && grep -q '^BETTER_AUTH_SECRET=.' "$F" && ok "missing keys added, secret generated" || bad "missing keys"
F="$T/missing.env"; before="$(cat "$F")"; run; [[ "$(cat "$F")" == "$before" ]] && ok "idempotent after adding keys" || bad "idempotent after adding keys"

# The credential key: generated once, never overwritten, never printed.
F="$T/cred-none.env"; run; check_cred_generated "no file: credential key generated, well formed, not printed"
a="$(cred_of "$F")"; b="$(cat "$F")"; run; [[ "$(cred_of "$F")" == "$a" && "$(cat "$F")" == "$b" ]] && ok "credential key kept on re-run (byte-identical file)" || bad "credential key changed on re-run"
F="$T/cred-keep.env"; printf 'POSTGRES_PASSWORD=x\nAPP_DB_PASSWORD=existing-app-password-value\nBETTER_AUTH_SECRET=s\nBETTER_AUTH_URL=u\nMARKETPLACE_CREDENTIAL_KEYS=k2:EXISTINGKEYEXISTINGKEYEXISTINGKEYEXISTING==,k1:OLDKEYOLDKEYOLDKEYOLDKEYOLDKEYOLDKEYOLDK=\n' > "$F"; before="$(cred_of "$F")"; run
[[ "$(cred_of "$F")" == "$before" && $(grep -c '^MARKETPLACE_CREDENTIAL_KEYS=' "$F") -eq 1 ]] && ! grep -q 'EXISTINGKEY' "$T/out" && ok "an existing credential key (several entries) is never overwritten or echoed" || bad "existing credential key changed or echoed"
F="$T/cred-quoted.env"; printf 'POSTGRES_PASSWORD=x\nAPP_DB_PASSWORD=p\nBETTER_AUTH_SECRET=s\nBETTER_AUTH_URL=u\nMARKETPLACE_CREDENTIAL_KEYS=""\n' > "$F"; run; check_cred_generated "quoted-empty credential key replaced"
F="$T/cred-stale.env"; printf 'POSTGRES_PASSWORD=x\nAPP_DB_PASSWORD=existing-app-password-value\nBETTER_AUTH_SECRET=real-existing-secret-value\nBETTER_AUTH_URL=u\n' > "$F"; run
check_cred_generated "stack.env from before M03 (no credential key): key added and generated"
[[ "$(secret_of "$F")" == "real-existing-secret-value" && "$(app_of "$F")" == "existing-app-password-value" ]] && ok "... and the other secrets are untouched" || bad "other secrets changed"
F="$T/cred-crlf.env"; printf 'POSTGRES_PASSWORD=x\r\nBETTER_AUTH_SECRET=s\r\nBETTER_AUTH_URL=u\r\nMARKETPLACE_CREDENTIAL_KEYS=\r\n' > "$F"; run; check_cred_generated "CRLF file: credential key generated"
F="$T/cred-two.env"; run; k1="$(cred_of "$F")"; rm "$F"; run; [[ "$(cred_of "$F")" != "$k1" ]] && ok "two fresh installs get different keys" || bad "keys are not random"

# Outside a git repository the script must refuse with an accurate message.
mkdir -p "$T/nogit/scripts"; cp "$ROOT/scripts/stack-init.sh" "$T/nogit/scripts/"
out="$(STACK_ENV_FILE="$T/nogit/x.env" STACK_ENV_EXAMPLE="$EX" GIT_CEILING_DIRECTORIES="$T" bash "$T/nogit/scripts/stack-init.sh" 2>&1)"; rc=$?
[[ $rc -eq 1 && "$out" == *"git repository"* && ! -f "$T/nogit/x.env" ]] && ok "not a git repo: refused" || bad "not a git repo (rc=$rc)"
# Inside a repo, a path that is not ignored must be refused.
out="$(STACK_ENV_FILE="$ROOT/scripts/not-ignored.env.tmp" STACK_ENV_EXAMPLE="$EX" bash "$ROOT/scripts/stack-init.sh" 2>&1)"; rc=$?
[[ $rc -eq 1 && "$out" == *"not git-ignored"* && ! -f "$ROOT/scripts/not-ignored.env.tmp" ]] && ok "not ignored: refused" || { bad "not ignored (rc=$rc)"; rm -f "$ROOT/scripts/not-ignored.env.tmp"; }

# APP_URL (worker review link) is backfilled into a stack.env created before it existed; an existing value, even empty, is never overwritten.
F="$T/appurl-missing.env"; printf 'POSTGRES_PASSWORD=x\nAPP_DB_PASSWORD=existing-app-password-value\nBETTER_AUTH_SECRET=s\nBETTER_AUTH_URL=u\n' > "$F"; run
grep -qx 'APP_URL=http://127.0.0.1:8088' "$F" && [[ $(grep -c '^APP_URL=' "$F") -eq 1 ]] && grep -q 'added missing APP_URL' "$T/out" && ok "APP_URL backfilled into an existing stack.env" || bad "APP_URL backfill"
F="$T/appurl-set.env"; printf 'POSTGRES_PASSWORD=x\nAPP_DB_PASSWORD=existing-app-password-value\nBETTER_AUTH_SECRET=s\nBETTER_AUTH_URL=u\nAPP_URL=https://shop.example.test\n' > "$F"; run
grep -qx 'APP_URL=https://shop.example.test' "$F" && [[ $(grep -c '^APP_URL=' "$F") -eq 1 ]] && ok "existing APP_URL kept" || bad "existing APP_URL changed"
F="$T/appurl-empty.env"; printf 'POSTGRES_PASSWORD=x\nAPP_DB_PASSWORD=existing-app-password-value\nBETTER_AUTH_SECRET=s\nBETTER_AUTH_URL=u\nAPP_URL=\n' > "$F"; run
grep -qx 'APP_URL=' "$F" && ok "an explicitly empty APP_URL is kept (no link wanted)" || bad "empty APP_URL overwritten"

[[ $fails -eq 0 ]] && echo "stack-init: all passed" || { echo "stack-init: $fails failed"; exit 1; }
