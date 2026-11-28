import { loadEnv } from 'vite'
import { TEST_DATABASE_NAME } from '../src/testing.ts'

/** The OWNER connection string pointed at marketplace_test (from the environment or apps/web/.env), or undefined. */
export function ownerTestUrl(mode = 'test'): string | undefined {
  const raw = process.env.DATABASE_URL ?? loadEnv(mode, '../../apps/web', 'DATABASE_URL').DATABASE_URL
  if (!raw) return undefined
  const url = new URL(raw)
  url.pathname = `/${TEST_DATABASE_NAME}`
  return url.toString()
}
