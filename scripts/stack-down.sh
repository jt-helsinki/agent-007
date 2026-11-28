#!/usr/bin/env bash
# Stops the dev Docker stack (task F03). Refuses arguments that delete data (-v, --volumes, --rmi) unless
# CONFIRM_DELETE_DATA=yes is set. Extra arguments are passed to `docker compose down`.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
for arg in "$@"; do
  case "$arg" in
    -v|--volumes|--rmi|--rmi=*)
      if [[ "${CONFIRM_DELETE_DATA:-}" != "yes" ]]; then
        echo "refusing: '$arg' deletes data or images. Set CONFIRM_DELETE_DATA=yes if you really mean it." >&2
        exit 1
      fi ;;
  esac
done
exec docker compose --env-file infrastructure/docker/stack.env -f compose.yaml -f compose.dev.yaml down "$@"
