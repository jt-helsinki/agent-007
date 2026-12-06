import pg from 'pg'
import type { TestProject } from 'vitest/node'
import { prepareTestDatabase } from '../src/testing.ts'
import { loadPerfFixture, type PerfFixture } from '../test-support/perf-fixture.ts'
import { ownerTestUrl } from '../test/test-env.ts'
import { MANIFEST } from './harness.ts'
import { resetResults } from './record.ts'

declare module 'vitest' {
  export interface ProvidedContext {
    fixture: Pick<PerfFixture, 'workspaceId' | 'userId' | 'accountIds' | 'seed' | 'counts' | 'timingsMs'> & { sampleLineId: string }
  }
}

export default async function setup(project: TestProject) {
  const url = ownerTestUrl()
  await prepareTestDatabase(url)
  const pool = new pg.Pool({ connectionString: url, max: 2 })
  try {
    resetResults('db')
    const { productId: _unused, ...fixture } = await loadPerfFixture(pool, { capabilities: MANIFEST })
    const sampleLineId = (await pool.query('select id from order_lines order by id limit 1')).rows[0]?.id as string | undefined
    if (!sampleLineId) throw new Error('perf fixture has no order line')
    project.provide('fixture', { ...fixture, sampleLineId })
    console.log(`perf fixture: ${JSON.stringify(fixture.counts)}`)
  } finally {
    await pool.end()
  }
}
