import { dropTestDatabase, prepareTestDatabase, testDatabaseName } from '@marketplace/db/testing'
import { rmSync } from 'node:fs'
import { testEnv } from './test-env'

/** Applies the committed migrations to the test database (marketplace_test or MARKETPLACE_TEST_DB), creates the test app role and empties every public table. */
// The default database is shared by every worktree (set MARKETPLACE_TEST_DB per checkout): a "drifted" error here is a stale database from another branch's migrations, not a product bug.
export default async function setup() {
  const env = testEnv()
  // Mutation runs (task C10): each Stryker runner has its own `<base>w<n>` database, disposable after a killed runner (see packages/db/test/global-setup.ts).
  if (env.DATABASE_URL && process.env.STRYKER_MUTATOR_WORKER !== undefined && /w[0-9]+$/.test(testDatabaseName())) await dropTestDatabase(env.DATABASE_URL, testDatabaseName())
  await prepareTestDatabase(env.DATABASE_URL)
  return () => {
    // Teardown: the per-run storage directory (tests only ever write under it).
    if (env.STORAGE_ROOT?.includes('marketplace-web-test-')) rmSync(env.STORAGE_ROOT, { recursive: true, force: true })
  }
}
