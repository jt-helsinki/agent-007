#!/usr/bin/env bash
# Load and latency benchmarks (task H05, docs/performance.md). MANUAL, not part of scripts/check.sh and not in `pnpm test`.
#   pnpm perf            10k products / 30k listings fixture on the dedicated test database marketplace_test_perf (override: MARKETPLACE_PERF_DB)
#   PERF_SKIP=1          turn every perf suite into a no-op;  PERF_BUDGET_FACTOR=2  double every budget (slow machine)
# Results: temp/perf/db.ndjson and temp/perf/worker.ndjson. Needs `pnpm db:up`. Drop the database afterwards: scripts/drop-test-db.sh marketplace_test_perf
# Run it on a quiet machine: other test runs on the same PostgreSQL distort the figures.
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
export MARKETPLACE_TEST_DB="${MARKETPLACE_PERF_DB:-marketplace_test_perf}"
export CI="${CI:-1}"
echo "perf: database ${MARKETPLACE_TEST_DB} (every table is emptied and the fixture loaded)"
mkdir -p temp/perf
pnpm --filter @marketplace/db perf
rm -f temp/perf/worker.ndjson
pnpm --filter @marketplace/worker perf
echo "perf: done; figures in temp/perf/*.ndjson (docs/performance.md explains how to read them)"
