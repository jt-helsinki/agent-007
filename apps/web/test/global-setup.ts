import { prepareTestDatabase } from '@marketplace/db/testing'
import { testEnv } from './test-env'

/** Applies the committed migrations to marketplace_test, creates the test app role and empties every public table. */
export default async function setup() {
  await prepareTestDatabase(testEnv().DATABASE_URL)
}
