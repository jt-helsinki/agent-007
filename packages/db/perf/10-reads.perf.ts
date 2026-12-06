// Read paths over the 10,000 product / 30,000 listing fixture (task H05, requirement N11: paginated inventory p95 under 500 ms on the agreed baseline).
// The app role, real PostgreSQL. The budget of every read is N11's 500 ms (a regression from single-digit or tens of milliseconds to that is a lost index or an N+1);
// the measured figures are in docs/performance.md. Shape checks make sure a case that returns nothing (a typo in a filter) cannot pass as "fast".
import { afterAll, describe, expect, inject, it } from 'vitest'
import { readCases } from './cases.ts'
import { openAppDb } from './harness.ts'
import { measure, perfSkipped } from './measure.ts'

const fixture = inject('fixture')
const { db, close } = openAppDb()
afterAll(() => close())

/** N11: the server side of a paginated inventory page stays under 500 ms at p95. */
const N11_MS = 500
const EMPTY_ON_PURPOSE = new Set(['products: search with no match', 'sales: unmatched lines'])

describe.skipIf(perfSkipped)(`read paths over ${fixture.counts.products} products, ${fixture.counts.listings} listings, ${fixture.counts.order_lines} order lines`, () => {
  for (const c of readCases(fixture.workspaceId, fixture.accountIds, fixture.sampleLineId)) {
    it(c.name, async () => {
      const result = (await c.run(db)) as Record<string, unknown>
      const size = Array.isArray(result?.items) ? result.items.length : Array.isArray(result?.rows) ? result.rows.length : Array.isArray(result?.categories) ? result.categories.length : result ? 1 : 0
      if (EMPTY_ON_PURPOSE.has(c.name)) expect(size).toBe(0)
      else expect(size, `${c.name} returned nothing`).toBeGreaterThan(0)
      await measure('db', c.name, () => c.run(db), { budgetMs: c.budgetMs ?? N11_MS })
    })
  }
})
