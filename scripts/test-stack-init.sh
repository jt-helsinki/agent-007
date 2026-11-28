#!/usr/bin/env bash
# Table-driven test for scripts/stack-init.sh. Uses a temp directory and fake values only; never touches the real stack.env.
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
T="$(mktemp -d)"; trap 'rm -rf "$T"' EXIT
EX="$T/example"
printf 'POSTGRES_PASSWORD=dev_only_password\nBETTER_AUTH_SECRET=\nBETTER_AUTH_URL=http://127.0.0.1:8088\n' > "$EX"
fails=0
ok() { echo "ok   $1"; }
bad() { echo "FAIL $1"; fails=$((fails+1)); }
mode() { stat -f %Lp "$1" 2>/dev/null || stat -c %a "$1"; }
run() { STACK_ENV_FILE="$F" STACK_ENV_EXAMPLE="$EX" STACK_INIT_SKIP_GIT_CHECK=1 bash "$ROOT/scripts/stack-init.sh" >"$T/out" 2>&1; }
secret_of() { grep -E '^BETTER_AUTH_SECRET=' "$1" | head -1 | cut -d= -f2-; }
leaked() { s="$(secret_of "$F")"; [[ -n "$s" ]] && grep -qF "$s" "$T/out"; }
check_generated() { # name
  s="$(secret_of "$F")"
  if [[ ${#s} -ge 32 && "$(mode "$F")" == "600" ]] && ! leaked && ! grep -q $'\r' "$F"; then ok "$1"; else bad "$1"; fi
}

F="$T/none.env"; run; check_generated "no file: created, secret generated, mode 600, not printed"
before="$(cat "$F")"; run; [[ "$(cat "$F")" == "$before" ]] && ok "idempotent: second run byte-identical" || bad "idempotent second run"

F="$T/real.env"; printf 'POSTGRES_PASSWORD=x\nBETTER_AUTH_SECRET=real-existing-secret-value\nBETTER_AUTH_URL=u\n' > "$F"; chmod 644 "$F"; run
[[ "$(secret_of "$F")" == "real-existing-secret-value" && "$(mode "$F")" == "600" ]] && ok "existing secret unchanged, mode fixed to 600" || bad "existing secret"

F="$T/empty.env"; printf 'POSTGRES_PASSWORD=x\nBETTER_AUTH_SECRET=\nBETTER_AUTH_URL=u\n' > "$F"; run; check_generated "empty secret replaced"
F="$T/quoted.env"; printf 'POSTGRES_PASSWORD=x\nBETTER_AUTH_SECRET=""\nBETTER_AUTH_URL=u\n' > "$F"; run; check_generated "quoted-empty secret replaced"
F="$T/nonl.env"; printf 'POSTGRES_PASSWORD=x\nBETTER_AUTH_URL=u' > "$F"; run; check_generated "no trailing newline: key appended on its own line"
grep -qx 'BETTER_AUTH_URL=u' "$F" && ok "last line kept intact" || bad "last line corrupted"
F="$T/crlf.env"; printf 'POSTGRES_PASSWORD=x\r\nBETTER_AUTH_SECRET=\r\nBETTER_AUTH_URL=u\r\n' > "$F"; run; check_generated "CRLF file handled"
F="$T/missing.env"; printf 'POSTGRES_PASSWORD=x\n' > "$F"; run
grep -q '^BETTER_AUTH_URL=' "$F" && grep -q '^BETTER_AUTH_SECRET=.' "$F" && ok "missing keys added, secret generated" || bad "missing keys"
F="$T/missing.env"; before="$(cat "$F")"; run; [[ "$(cat "$F")" == "$before" ]] && ok "idempotent after adding keys" || bad "idempotent after adding keys"

# Outside a git repository the script must refuse with an accurate message.
mkdir -p "$T/nogit/scripts"; cp "$ROOT/scripts/stack-init.sh" "$T/nogit/scripts/"
out="$(STACK_ENV_FILE="$T/nogit/x.env" STACK_ENV_EXAMPLE="$EX" GIT_CEILING_DIRECTORIES="$T" bash "$T/nogit/scripts/stack-init.sh" 2>&1)"; rc=$?
[[ $rc -eq 1 && "$out" == *"git repository"* && ! -f "$T/nogit/x.env" ]] && ok "not a git repo: refused" || bad "not a git repo (rc=$rc)"
# Inside a repo, a path that is not ignored must be refused.
out="$(STACK_ENV_FILE="$ROOT/scripts/not-ignored.env.tmp" STACK_ENV_EXAMPLE="$EX" bash "$ROOT/scripts/stack-init.sh" 2>&1)"; rc=$?
[[ $rc -eq 1 && "$out" == *"not git-ignored"* && ! -f "$ROOT/scripts/not-ignored.env.tmp" ]] && ok "not ignored: refused" || { bad "not ignored (rc=$rc)"; rm -f "$ROOT/scripts/not-ignored.env.tmp"; }

[[ $fails -eq 0 ]] && echo "stack-init: all passed" || { echo "stack-init: $fails failed"; exit 1; }
