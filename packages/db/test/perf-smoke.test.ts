// Always-on subset of the load work (task H05, docs/performance.md): a SMALL fixture (500 products, 1,500 listings, 600 orders) proves the generator is
// deterministic and consistent, the drift index is usable (EXPLAIN), runReport switches JIT off, and the main reads stay far inside a generous budget.
// The full 10k/30k run is `pnpm perf`. Set PERF_SKIP=1 to skip the timing assertion only.
import { createHash } from 'node:crypto'
import { drizzle } from 'drizzle-orm/node-postgres'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { listProducts, listSaleRows, readFlatListings, readListingMatrix, runReport, schema } from '../src/index.ts'
import { FIXTURE_ORDER_RANGE, fixtureProductId, loadPerfFixture, type PerfFixture } from '../test-support/perf-fixture.ts'
import { truncateAllPublicTables, truncateGraphileTables } from '../src/testing.ts'
import { openDb } from './helpers.ts'

const { pool } = openDb(undefined, 4)
const SMALL = { products: 500, orders: 600, seed: 'smoke1' } as const
let fx: PerfFixture

const digest = async () => {
  const r = await pool.query(`select md5(string_agg(x, ',' order by x)) h from (
    select id::text || sku || coalesce(title, '') || on_hand || status as x from products
    union all select id::text || external_listing_id || observed_state || coalesce(observed_quantity, -1) from listings where external_listing_id is not null
    union all select id::text || ordered_at::text || payment_state from customer_orders) t`)
  return r.rows[0].h as string
}

beforeAll(async () => { fx = await loadPerfFixture(pool, SMALL) }, 60_000)
afterAll(async () => {
  await truncateAllPublicTables(pool)
  await truncateGraphileTables(pool)
  await pool.end()
})

describe('the perf fixture generator', () => {
  it('produces the requested sizes, 3 listings per product, and a consistent ledger', async () => {
    expect(fx.counts).toMatchObject({ products: 500, listings: 1500, customer_orders: 600 })
    expect(fx.productId(7)).toBe((await pool.query(`select id from products where sku = 'P-7'`)).rows[0].id)
    const bad = (await pool.query(`select count(*)::int n from products p left join (select product_id, sum(on_hand_delta) s from inventory_movements group by 1) m on m.product_id = p.id where p.on_hand <> coalesce(m.s, 0)`)).rows[0].n
    expect(bad).toBe(0)
    expect((await pool.query(`select count(*)::int n from financial_entries where order_id is null`)).rows[0].n).toBe(0)
  })
  it('is deterministic: the same seed loads identical rows, another seed differs', async () => {
    const first = await digest()
    await loadPerfFixture(pool, SMALL)
    expect(await digest()).toBe(first)
    await loadPerfFixture(pool, { ...SMALL, seed: 'smoke2' })
    expect(await digest()).not.toBe(first)
    expect(fixtureProductId('smoke1', 1)).toBe(createHash('md5').update('smoke1:product:1').digest('hex').replace(/^(.{8})(.{4}).(.{3}).(.{3})(.{12})$/, '$1-$2-4$3-8$4-$5'))
    fx = await loadPerfFixture(pool, SMALL)
  })
  it('refuses bad sizes and seeds loudly', async () => {
    await expect(loadPerfFixture(pool, { products: 0 })).rejects.toThrow(RangeError)
    await expect(loadPerfFixture(pool, { listingsPerProduct: 9 })).rejects.toThrow(/listingsPerProduct/)
    await expect(loadPerfFixture(pool, { seed: "x'; drop table products; --" })).rejects.toThrow(/seed/)
  })
  it('names the failing step when a statement fails', async () => {
    // the capabilities column must hold a JSON object: the database refuses an array and the error names the step
    await expect(loadPerfFixture(pool, { ...SMALL, capabilities: [] as unknown as Record<string, unknown> })).rejects.toThrow(/perf fixture step "accounts" failed/)
  })
})

describe('indexes and statements', () => {
  it('listings_drift_idx serves the drifted filter (EXPLAIN with sequential scans discouraged)', async () => {
    const client = await pool.connect()
    try {
      await client.query('begin')
      await client.query('set local enable_seqscan = off')
      const plan = JSON.stringify((await client.query(`explain (format json) select id from listings where workspace_id = $1 and drift`, [fx.workspaceId])).rows[0]['QUERY PLAN'])
      expect(plan).toContain('listings_drift_idx')
    } finally {
      await client.query('rollback')
      client.release()
    }
  })
  it('runReport turns the JIT compiler off for its transaction, before any other statement', async () => {
    const seen: string[] = []
    const db = drizzle(pool, { schema, logger: { logQuery: (q) => void seen.push(q) } })
    await runReport(db, fx.workspaceId, { ...FIXTURE_ORDER_RANGE })
    const first = seen.findIndex((q) => /^\s*set local jit = off/i.test(q))
    expect(first).toBeGreaterThanOrEqual(0)
    expect(seen.slice(0, first).filter((q) => !/begin/i.test(q))).toEqual([])
  })
})

describe.skipIf(process.env.PERF_SKIP === '1')('reads on the small fixture stay inside a generous budget', () => {
  it('each main read answers in under 1.5 s (real figures are single-digit ms; this only catches a disaster)', async () => {
    const db = drizzle(pool, { schema })
    const reads: [string, () => Promise<unknown>][] = [
      ['products', () => listProducts(db, fx.workspaceId, { search: 'brass' })],
      ['matrix', () => readListingMatrix(db, fx.workspaceId, {})],
      ['flat', () => readFlatListings(db, fx.workspaceId, { drift: 'drifted' })],
      ['sales', () => listSaleRows(db, fx.workspaceId, {})],
      ['report', () => runReport(db, fx.workspaceId, { ...FIXTURE_ORDER_RANGE })],
    ]
    for (const [name, run] of reads) {
      await run()
      const t = performance.now()
      await run()
      expect(performance.now() - t, name).toBeLessThan(1500)
    }
  })
})
