import { drizzle } from 'drizzle-orm/node-postgres'
import { migrate } from 'drizzle-orm/node-postgres/migrator'
import { Pool } from 'pg'
import { TEST_DATABASE_NAME, testEnv } from './test-env'

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '::1', '[::1]'])

/** Creates the test database if needed, applies the committed migrations and empties the spike and auth tables. */
export default async function setup() {
  const testUrl = testEnv().DATABASE_URL
  if (!testUrl) throw new Error('DATABASE_URL is not set. Copy apps/web/.env.example to apps/web/.env.')
  const target = new URL(testUrl)
  // Safety guard: this setup truncates a table, so it only ever runs against a local database named for tests.
  if (!LOCAL_HOSTS.has(target.hostname) || target.pathname !== `/${TEST_DATABASE_NAME}`) {
    throw new Error(`Refusing to run tests against ${target.hostname}${target.pathname}: expected a local ${TEST_DATABASE_NAME} database.`)
  }
  try {
    const admin = new URL(testUrl)
    admin.pathname = '/postgres'
    const adminPool = new Pool({ connectionString: admin.toString() })
    try {
      const found = await adminPool.query('select 1 from pg_database where datname = $1', [TEST_DATABASE_NAME])
      if (found.rowCount === 0) await adminPool.query(`create database ${TEST_DATABASE_NAME}`)
    } finally {
      await adminPool.end()
    }
    const pool = new Pool({ connectionString: testUrl })
    try {
      await migrate(drizzle(pool), { migrationsFolder: './drizzle' })
      // Auth tables too: each run starts with no owner. (Better Auth keeps rate limits in memory, no table.)
      await pool.query('truncate table spike_draft, "user", session, account, verification cascade')
    } finally {
      await pool.end()
    }
  } catch (error) {
    throw new Error(`Cannot prepare the test database. Run \`pnpm db:up\` from the repo root. ${String(error)}`)
  }
}
