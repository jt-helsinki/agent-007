import { prepareTestDatabase } from '../src/testing.ts'
import { ownerTestUrl } from './test-env.ts'

export default async function setup() {
  await prepareTestDatabase(ownerTestUrl())
}
