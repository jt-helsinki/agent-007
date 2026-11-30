import { loadEnv } from 'vite'
import { applyPerWorkerTestDatabase, testDatabaseName } from '../src/testing.ts'

applyPerWorkerTestDatabase() // mutation runs only (task C10): one database per Stryker runner, before anything reads the name

/** The OWNER connection string pointed at the test database (marketplace_test or MARKETPLACE_TEST_DB; from the environment or apps/web/.env), or undefined. */
export function ownerTestUrl(mode = 'test'): string | undefined {
  const raw = process.env.DATABASE_URL ?? loadEnv(mode, '../../apps/web', 'DATABASE_URL').DATABASE_URL
  if (!raw) return undefined
  const url = new URL(raw)
  url.pathname = `/${testDatabaseName()}`
  return url.toString()
}
