#!/usr/bin/env python3
"""Fails when a workspace package with a `test` script is missing from the root `test` chain (task I03). The root script runs
the workspaces one at a time in a fixed order (`pnpm --filter <name> test && ...`) instead of `pnpm -r`, so a new package
must be added there by hand; this check catches a forgotten one. Run: pnpm check:test-chain"""
import glob
import json
import os
import re
import sys

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
root_test = json.load(open(os.path.join(ROOT, "package.json")))["scripts"].get("test", "")
chained = re.findall(r"pnpm --filter (\S+) test\b", root_test)
missing = []
for manifest in sorted(glob.glob(os.path.join(ROOT, "apps", "*", "package.json")) + glob.glob(os.path.join(ROOT, "packages", "*", "package.json"))):
    pkg = json.load(open(manifest))
    if "test" in pkg.get("scripts", {}) and pkg["name"] not in chained:
        missing.append(pkg["name"])
dupes = sorted({n for n in chained if chained.count(n) > 1})
for name in missing:
    print(f"FAIL {name} has a test script but is not in the root test chain (package.json scripts.test)")
for name in dupes:
    print(f"FAIL {name} appears more than once in the root test chain")
if missing or dupes:
    sys.exit(1)
print(f"test chain: {len(chained)} workspaces, in order: {', '.join(chained)}")
