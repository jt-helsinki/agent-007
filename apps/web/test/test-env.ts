import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { loadEnv } from 'vite'

import { TEST_DATABASE_NAME } from '@marketplace/db/testing'

// NOTE (shared database): marketplace_test is ONE database on the shared Docker Postgres, used by every worktree and agent. Runs must not
// overlap, and a "marketplace_test drifted: drop it and rerun" error after switching between branches with different migrations is not
// a product bug: drop marketplace_test (it is recreated) and rerun.
//
// Tests never touch the development database: they run in a database named marketplace_test (the guard lives in
// packages/db/src/testing.ts and refuses anything else).

export function testEnv(mode = 'test'): Record<string, string> {
  // Fixed, obviously fake auth settings: tests never depend on (or read) the real secret in apps/web/.env.
  const auth = {
    BETTER_AUTH_SECRET: 'test-only-secret-not-for-real-use-0123456789abcdef',
    BETTER_AUTH_URL: 'http://localhost:3000',
  }
  // Private image storage for the tests that go through the routes (task I05); a fixed directory outside the repository.
  // One fresh directory per test run (memoised in the environment so the config, global setup and workers share it).
  process.env.MM_TEST_STORAGE_ROOT ??= mkdtempSync(join(tmpdir(), 'marketplace-web-test-'))
  const storage = { STORAGE_ROOT: process.env.MM_TEST_STORAGE_ROOT }
  const env: Record<string, string> = { ...loadEnv(mode, process.cwd(), ''), ...auth, ...storage }
  if (!env.DATABASE_URL) return env
  const url = new URL(env.DATABASE_URL)
  url.pathname = `/${TEST_DATABASE_NAME}`
  return { ...env, DATABASE_URL: url.toString() }
}
