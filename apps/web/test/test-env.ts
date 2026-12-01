import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadEnv } from 'vite'

import { applyPerWorkerTestDatabase, testDatabaseName } from '@marketplace/db/testing'

applyPerWorkerTestDatabase() // mutation runs only (task C10): one database per Stryker runner, before anything reads the name

// NOTE (shared cluster): by default every checkout uses the one database marketplace_test on the shared Docker Postgres. Parallel
// worktrees/agents should each `export MARKETPLACE_TEST_DB=marketplace_test_<suffix>` (see docs/agentic-kit.md). A "drifted: drop it
// and rerun" error after switching branches with different migrations is not a product bug: drop that database (scripts/drop-test-db.sh).
//
// Tests never touch the development database: the guard lives in packages/db/src/testing.ts and refuses any name that is not
// marketplace_test or marketplace_test_<suffix>.

export function testEnv(mode = 'test'): Record<string, string> {
  // Fixed, obviously fake auth settings: tests never depend on (or read) the real secret in apps/web/.env.
  const auth = {
    BETTER_AUTH_SECRET: 'test-only-secret-not-for-real-use-0123456789abcdef',
    BETTER_AUTH_URL: 'http://localhost:3000',
    // Obviously fake credential keys (task M03): `id:base64` of 32 bytes. Never a real key.
    MARKETPLACE_CREDENTIAL_KEYS: `k1:${'U'.repeat(43)}=`,
  }
  // Private image storage for the tests that go through the routes (task I05); a fixed directory outside the repository.
  // One fresh directory per test run (memoised in the environment so the config, global setup and workers share it).
  process.env.MM_TEST_STORAGE_ROOT ??= mkdtempSync(join(tmpdir(), 'marketplace-web-test-'))
  const storage = { STORAGE_ROOT: process.env.MM_TEST_STORAGE_ROOT }
  const env: Record<string, string> = { ...loadEnv(mode, process.cwd(), ''), ...auth, ...storage }
  if (!env.DATABASE_URL) return env
  const url = new URL(env.DATABASE_URL)
  url.pathname = `/${testDatabaseName()}`
  return { ...env, DATABASE_URL: url.toString() }
}
