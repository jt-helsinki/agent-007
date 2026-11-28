import { prepareTestDatabase } from '@marketplace/db/testing'
import { rmSync } from 'node:fs'
import { testEnv } from './test-env'

/** Applies the committed migrations to marketplace_test, creates the test app role and empties every public table. */
// marketplace_test is shared by every worktree: a "drifted" error here is a stale database from another branch's migrations, not a product bug.
export default async function setup() {
  const env = testEnv()
  await prepareTestDatabase(env.DATABASE_URL)
  return () => {
    // Teardown: the per-run storage directory (tests only ever write under it).
    if (env.STORAGE_ROOT?.includes('marketplace-web-test-')) rmSync(env.STORAGE_ROOT, { recursive: true, force: true })
  }
}
