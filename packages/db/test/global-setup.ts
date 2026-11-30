import { dropTestDatabase, prepareTestDatabase, testDatabaseName } from '../src/testing.ts'
import { ownerTestUrl } from './test-env.ts'

export default async function setup() {
  const url = ownerTestUrl()
  // Mutation runs (task C10, docs/mutation-testing.md): every Stryker runner has its own database (`<base>w<n>`). A runner that is
  // killed on a timeout can stop in the middle of a test that had dropped an index it restores in afterAll, leaving that database
  // drifted. Such a database is disposable: start each runner from scratch.
  if (url && process.env.STRYKER_MUTATOR_WORKER !== undefined && /w[0-9]+$/.test(testDatabaseName())) await dropTestDatabase(url, testDatabaseName())
  await prepareTestDatabase(url)
}
