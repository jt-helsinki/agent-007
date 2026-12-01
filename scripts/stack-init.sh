#!/usr/bin/env bash
# Prepares infrastructure/docker/stack.env for the Docker stack (task F03, I01): creates it from the example if missing and
# generates BETTER_AUTH_SECRET and APP_DB_PASSWORD (the least-privilege database role's password; URL-safe hex) when they
# are empty. Secrets are written straight into the git-ignored file and are never printed or placed in a process argument
# list. Safe to re-run: an existing value is left alone.
# Test seam: STACK_ENV_FILE and STACK_ENV_EXAMPLE override the paths; STACK_INIT_SKIP_GIT_CHECK=1 skips the
# git-ignore check (only for tests that run in a temp directory).
set -euo pipefail
umask 077
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
ENV_FILE="${STACK_ENV_FILE:-$ROOT/infrastructure/docker/stack.env}"
EXAMPLE="${STACK_ENV_EXAMPLE:-$ROOT/infrastructure/docker/stack.env.example}"

if [[ "${STACK_INIT_SKIP_GIT_CHECK:-}" != "1" ]]; then
  rc=0
  git -C "$ROOT" check-ignore -q "$ENV_FILE" || rc=$?
  case "$rc" in
    0) ;;
    1) echo "refusing: $ENV_FILE is not git-ignored" >&2; exit 1 ;;
    *) echo "refusing: cannot check git-ignore status (git exit $rc; is $ROOT a git repository?)" >&2; exit 1 ;;
  esac
fi
command -v openssl >/dev/null 2>&1 || { echo "openssl is required to generate secrets but was not found" >&2; exit 1; }
[[ -f "$EXAMPLE" ]] || { echo "example file not found: $EXAMPLE" >&2; exit 1; }

if [[ ! -f "$ENV_FILE" ]]; then
  cp "$EXAMPLE" "$ENV_FILE"
  echo "created stack.env from the example"
fi
chmod 600 "$ENV_FILE"

# Normalise CRLF line endings and make sure the file ends with a newline before appending.
if grep -q $'\r' "$ENV_FILE"; then
  tmp="$(mktemp "$ENV_FILE.XXXXXX")"
  tr -d '\r' < "$ENV_FILE" > "$tmp" && mv "$tmp" "$ENV_FILE"
fi
if [[ -s "$ENV_FILE" && -n "$(tail -c 1 "$ENV_FILE")" ]]; then printf '\n' >> "$ENV_FILE"; fi

# Keys added to the example after stack.env was created (values come from the example).
while IFS= read -r key; do
  grep -q "^$key=" "$ENV_FILE" || { grep "^$key=" "$EXAMPLE" >> "$ENV_FILE"; echo "added missing $key"; }
done < <(grep -oE '^[A-Z_]+=' "$EXAMPLE" | tr -d '=')

# fill_empty KEY NEW_VALUE: replaces an empty (or "") KEY line. The value travels through awk's environment only.
fill_empty() {
  local key="$1" value="$2" tmp
  tmp="$(mktemp "$ENV_FILE.XXXXXX")"
  FILL_VALUE="$value" FILL_KEY="$key" \
    awk 'BEGIN { k = ENVIRON["FILL_KEY"] } $0 == k "=" || $0 == k "=\"\"" { print k "=" ENVIRON["FILL_VALUE"]; next } { print }' "$ENV_FILE" > "$tmp"
  chmod 600 "$tmp"
  mv "$tmp" "$ENV_FILE"
  echo "generated $key in stack.env (not shown)"
}
if grep -Eq '^BETTER_AUTH_SECRET=("")?$' "$ENV_FILE"; then
  fill_empty BETTER_AUTH_SECRET "$(openssl rand -base64 48 | tr -d '\n')"
fi
# Hex is URL-safe (it is embedded in DATABASE_URL) and 48 characters long.
if grep -Eq '^APP_DB_PASSWORD=("")?$' "$ENV_FILE"; then
  fill_empty APP_DB_PASSWORD "$(openssl rand -hex 24)"
fi
# Marketplace credential encryption key (task M03, decision #114): `k1:` plus 32 random bytes as base64 (44 characters). Only when the variable is
# empty: an existing value (which may already seal stored credentials) is NEVER replaced. Written straight into the file, never printed.
if grep -Eq '^MARKETPLACE_CREDENTIAL_KEYS=("")?$' "$ENV_FILE"; then
  fill_empty MARKETPLACE_CREDENTIAL_KEYS "k1:$(openssl rand -base64 32 | tr -d '\n')"
fi
chmod 600 "$ENV_FILE"
