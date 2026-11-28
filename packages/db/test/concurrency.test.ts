import { and, eq, sql } from 'drizzle-orm'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { schema as s } from '../src/index.ts'
import { newProduct, newWorkspace, openDb, resetTables, withStockWrite } from './helpers.ts'

// 12 concurrent callers: the pool is larger than the number of callers, so no caller waits for a connection held by a blocked one.
const { db, pool, close } = openDb(undefined, 20)
afterAll(close)
beforeEach(() => resetTables(pool))

/** The optimistic-concurrency pattern of the F01 spike, now on the real products table. */
const rename = (id: string, title: string, expectedVersion: number) =>
  db
    .update(s.products)
    .set({ title, version: sql`${s.products.version} + 1`, updatedAt: sql`now()` })
    .where(and(eq(s.products.id, id), eq(s.products.version, expectedVersion)))
    .returning()

describe('concurrent writers', () => {
  it('lets only one of two writers holding the same version win', async () => {
    const ws = await newWorkspace(db)
    const product = await newProduct(db, ws.id)
    const results = await Promise.all([rename(product.id, 'writer A', 1), rename(product.id, 'writer B', 1)])
    expect(results.map((r) => r.length).sort()).toEqual([0, 1])
    const [row] = await db.select().from(s.products).where(eq(s.products.id, product.id))
    expect(row!.version).toBe(2)
  })

  // The stock guard (migration 0007) is opened on purpose: these tests prove the CHECK constraints, not the guard.
  const decrement = (id: string) => withStockWrite(db, (tx) => tx.update(s.products).set({ onHand: sql`${s.products.onHand} - 1` }).where(eq(s.products.id, id)))
  const dbError = (r: PromiseRejectedResult) => (r.reason as { cause?: { code?: string; constraint?: string } }).cause ?? (r.reason as { code?: string; constraint?: string })

  it('never lets concurrent decrements take stock below zero (a CHECK decides, not the application)', async () => {
    const ws = await newWorkspace(db)
    const product = await newProduct(db, ws.id, { onHand: 5 })
    const attempts = await Promise.allSettled(Array.from({ length: 12 }, () => decrement(product.id)))
    expect(attempts.filter((a) => a.status === 'fulfilled')).toHaveLength(5)
    const rejected = attempts.filter((a): a is PromiseRejectedResult => a.status === 'rejected')
    expect(rejected).toHaveLength(7)
    // Both checks guard this path (on_hand >= 0 and reserved <= on_hand): every refusal is a CHECK violation by one of them.
    for (const r of rejected) {
      expect(dbError(r).code).toBe('23514')
      expect(['products_on_hand_nonnegative', 'products_reserved_within_on_hand']).toContain(dbError(r).constraint)
    }
    const [row] = await db.select().from(s.products).where(eq(s.products.id, product.id))
    expect(row!.onHand).toBe(0)
  })

  it('never lets concurrent decrements go below the reserved quantity (reserved <= on_hand is the deciding constraint)', async () => {
    const ws = await newWorkspace(db)
    const product = await newProduct(db, ws.id, { onHand: 5, reserved: 3 })
    const attempts = await Promise.allSettled(Array.from({ length: 12 }, () => decrement(product.id)))
    expect(attempts.filter((a) => a.status === 'fulfilled')).toHaveLength(2) // 5 -> 3, then every further decrement would drop below 3 reserved
    const rejected = attempts.filter((a): a is PromiseRejectedResult => a.status === 'rejected')
    expect(rejected).toHaveLength(10)
    for (const r of rejected) expect(dbError(r)).toMatchObject({ code: '23514', constraint: 'products_reserved_within_on_hand' })
    const [row] = await db.select().from(s.products).where(eq(s.products.id, product.id))
    expect(row).toMatchObject({ onHand: 3, reserved: 3 })
  })

  it('serialises a locked stock change: a second sale of the last unit is refused by the database', async () => {
    const ws = await newWorkspace(db)
    const product = await newProduct(db, ws.id, { onHand: 1 })
    const sell = () =>
      db.transaction(async (tx) => {
        await tx.execute(sql`select id from products where id = ${product.id} for update`)
        await tx.execute(sql`select set_config('app.stock_write', 'on', true)`)
        await tx.update(s.products).set({ onHand: sql`${s.products.onHand} - 1` }).where(eq(s.products.id, product.id))
      })
    const results = await Promise.allSettled([sell(), sell()])
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
    const rejected = results.filter((r): r is PromiseRejectedResult => r.status === 'rejected')
    expect(rejected).toHaveLength(1)
    expect(dbError(rejected[0]!)).toMatchObject({ code: '23514' })
  })
})
