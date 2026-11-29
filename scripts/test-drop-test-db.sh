#!/usr/bin/env bash
# Offline tests for scripts/drop-test-db.sh argument validation (no Docker, no database). Run: pnpm test:drop-test-db
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
passes=0; fails=0
run() { DROP_TEST_DB_DRY=1 bash "$ROOT/scripts/drop-test-db.sh" "$@" 2>&1; }
accept() { local out; if out="$(run "$@")" && [[ "$out" == "would drop "* ]]; then passes=$((passes+1)); else echo "FAIL should accept: $*"; fails=$((fails+1)); fi; }
refuse() { if run "$@" >/dev/null; then echo "FAIL should refuse: $*"; fails=$((fails+1)); else passes=$((passes+1)); fi; }
accept marketplace_test_i07
accept marketplace_test_a1b2
accept marketplace_test --default
refuse marketplace_test
refuse marketplace_test_i07 --default
refuse marketplace_dev
refuse marketplace_dev --default
refuse postgres
refuse marketplace
refuse 'marketplace_test;drop'
refuse marketplace_test_A1
refuse marketplace_test_
refuse marketplace_test_a_b
refuse marketplace_test_aaaaaaaaaaaaaaaaaaaaaaaaa
refuse marketplace_test_empty
refuse marketplace_test_empty --default
refuse
refuse a b
refuse --bogus marketplace_test_x
[[ $fails -eq 0 ]] && { echo "drop-test-db: all $passes passed"; exit 0; }
echo "drop-test-db: $fails failed, $passes passed"; exit 1
