#!/usr/bin/env bash
# Manual smoke test of the S3 storage adapter (task H08, decision #145). Needs Docker; NOT part of scripts/check.sh.
#   bash scripts/storage-s3-smoke.sh
# Starts a throwaway local S3-compatible server (adobe/s3mock, pinned by digest; pulled if absent) on a free localhost port with a made-up
# bucket and made-up credentials, runs the adapter against it (put, conditional "never overwrite", a multipart upload, range read, checksum,
# list, delete) and REPORTS whether the server honours `If-None-Match: *`. Cleans up its container. It proves the adapter against ONE
# S3-compatible server; it says nothing about another provider (a Railway bucket is unverified), so run the same check against any real
# bucket before relying on it (S3_* variables, STORAGE_SMOKE_REAL=1).
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
IMG='adobe/s3mock@sha256:ab01a6946750f451ca215a47e91030695b260e4003b8a5a6201d25029b8fca92'
NAME="mm-s3smoke-$$"
cleanup() { docker rm -f "$NAME" >/dev/null 2>&1 || true; }
trap cleanup EXIT
command -v docker >/dev/null 2>&1 || { echo "docker CLI not found" >&2; exit 1; }
PORT="$(python3 -c 'import socket;s=socket.socket();s.bind(("127.0.0.1",0));print(s.getsockname()[1])')"
docker run -d --name "$NAME" -p "127.0.0.1:$PORT:9090" -e initialBuckets=smoke -e COM_ADOBE_TESTING_S3MOCK_STORE_INITIAL_BUCKETS=smoke "$IMG" >/dev/null || { echo "could not start the S3 server" >&2; exit 1; }
for _ in $(seq 1 60); do curl -s -o /dev/null "http://127.0.0.1:$PORT/" && break; sleep 1; done
export S3_SMOKE_ENDPOINT="http://127.0.0.1:$PORT" S3_SMOKE_BUCKET=smoke S3_SMOKE_KEY=smoke-key-id S3_SMOKE_SECRET=smoke-secret-value
cd packages/storage && node --experimental-strip-types scripts/s3-smoke.ts
