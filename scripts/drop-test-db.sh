#!/usr/bin/env bash
# Drops one per-checkout test database (and its <name>_empty scratch copy) on the local dev Postgres.
#   scripts/drop-test-db.sh marketplace_test_<suffix>     drop that database
#   scripts/drop-test-db.sh marketplace_test --default    the shared default needs the explicit flag
# Only names matching ^marketplace_test(_[a-z0-9]{1,24})?$ are accepted (never marketplace_dev); validation happens before any
# connection. DATABASE_URL comes from the environment or apps/web/.env (of this checkout, else the main checkout); never printed.
# DROP_TEST_DB_DRY=1 validates and prints what it would do (used by the offline test).
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
die() { echo "error: $*" >&2; exit 2; }

name=""; default=0
for a in "$@"; do
  case "$a" in
    --default) default=1 ;;
    -*) die "unknown option $a" ;;
    *) [[ -z "$name" ]] || die "exactly one database name expected"; name="$a" ;;
  esac
done
[[ -n "$name" ]] || die "usage: scripts/drop-test-db.sh <marketplace_test[_suffix]> [--default]"
[[ "$name" =~ ^marketplace_test(_[a-z0-9]{1,24})?$ ]] || die "refusing '$name': only marketplace_test or marketplace_test_<1-24 lowercase letters or digits>"
[[ "$name" != marketplace_test_empty ]] || die "refusing 'marketplace_test_empty': it is the default database's scratch copy (use --default on marketplace_test)"
if [[ "$name" == marketplace_test && $default -ne 1 ]]; then die "refusing the shared default marketplace_test without --default"; fi
[[ "$name" == marketplace_test || $default -eq 0 ]] || die "--default only applies to marketplace_test"

if [[ "${DROP_TEST_DB_DRY:-}" == 1 ]]; then echo "would drop $name and ${name}_empty"; exit 0; fi

if [[ -z "${DATABASE_URL:-}" ]]; then
  main="$(git -C "$ROOT" worktree list --porcelain 2>/dev/null | sed -n '1s/^worktree //p')"
  for f in "$ROOT/apps/web/.env" "${main:-/nonexistent}/apps/web/.env"; do
    if [[ -f "$f" ]]; then DATABASE_URL="$(sed -n 's/^DATABASE_URL=//p' "$f" | tail -1 | sed -E "s/^[\"']|[\"']$//g")"; break; fi
  done
fi
[[ -n "${DATABASE_URL:-}" ]] || die "DATABASE_URL is not set and no apps/web/.env found"
export DATABASE_URL
cd "$ROOT/packages/db" && exec node src/drop-test-db.ts "$name" $([[ $default -eq 1 ]] && echo --default)
