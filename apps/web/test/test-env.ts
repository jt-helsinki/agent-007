import { loadEnv } from 'vite'

/** Tests never touch the development database: they run in a database named marketplace_test. */
export const TEST_DATABASE_NAME = 'marketplace_test'

export function testEnv(mode = 'test'): Record<string, string> {
  const env = loadEnv(mode, process.cwd(), '')
  if (!env.DATABASE_URL) return env
  const url = new URL(env.DATABASE_URL)
  url.pathname = `/${TEST_DATABASE_NAME}`
  return { ...env, DATABASE_URL: url.toString() }
}
