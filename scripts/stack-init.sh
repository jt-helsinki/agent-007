#!/usr/bin/env bash
# Prepares infrastructure/docker/stack.env for the Docker stack (task F03): creates it from the example if missing and
# generates BETTER_AUTH_SECRET when it is empty. The secret is written straight into the git-ignored file and is never
# printed or placed in a process argument list. Safe to re-run: an existing secret is left alone.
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
command -v openssl >/dev/null 2>&1 || { echo "openssl is required to generate BETTER_AUTH_SECRET but was not found" >&2; exit 1; }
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

if grep -Eq '^BETTER_AUTH_SECRET=("")?$' "$ENV_FILE"; then
  tmp="$(mktemp "$ENV_FILE.XXXXXX")"
  # The secret travels through the environment of awk only, not its argument list.
  BETTER_AUTH_SECRET_NEW="$(openssl rand -base64 48 | tr -d '\n')" \
    awk '/^BETTER_AUTH_SECRET=("")?$/ { print "BETTER_AUTH_SECRET=" ENVIRON["BETTER_AUTH_SECRET_NEW"]; next } { print }' "$ENV_FILE" > "$tmp"
  chmod 600 "$tmp"
  mv "$tmp" "$ENV_FILE"
  echo "generated BETTER_AUTH_SECRET in stack.env (not shown)"
fi
chmod 600 "$ENV_FILE"
