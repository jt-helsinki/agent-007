import { loadEnv } from 'vite'

import { TEST_DATABASE_NAME } from '@marketplace/db/testing'

// Tests never touch the development database: they run in a database named marketplace_test (the guard lives in
// packages/db/src/testing.ts and refuses anything else).

export function testEnv(mode = 'test'): Record<string, string> {
  // Fixed, obviously fake auth settings: tests never depend on (or read) the real secret in apps/web/.env.
  const auth = {
    BETTER_AUTH_SECRET: 'test-only-secret-not-for-real-use-0123456789abcdef',
    BETTER_AUTH_URL: 'http://localhost:3000',
  }
  const env: Record<string, string> = { ...loadEnv(mode, process.cwd(), ''), ...auth }
  if (!env.DATABASE_URL) return env
  const url = new URL(env.DATABASE_URL)
  url.pathname = `/${TEST_DATABASE_NAME}`
  return { ...env, DATABASE_URL: url.toString() }
}
