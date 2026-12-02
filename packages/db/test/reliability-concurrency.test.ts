// Task S06: lock and concurrency tests on real PostgreSQL with several connections at once, each run repeatedly (RUNS iterations) to expose flakiness.
//  - the per-product stock lock under MIXED load: sales, quantity syncs, a delist request, a stock adjustment and a restock on ONE product;
//  - a forced deadlock between the sale lock order (listings, then product) and a writer that takes the locks the other way round: the retry wrapper heals it;
//  - the leases: the order poll claim and the reconciliation run claim have exactly one winner at a time.
import { randomUUID } from 'node:crypto'
import { and, eq, sql } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import {
  applyInventoryMovement, claimOrdersPoll, claimRefresh, claimReconcileRun, inventoryLedgerSum, requestListingCommands, requestQuantitySyncs, restockSale, runCommitSale, withDeadlockRetry,
} from '../src/index.ts'
import { customerOrders, inventoryMovements, listings, orderLines, products } from '../src/schema/index.ts'
import { truncateAllPublicTables, truncateGraphileTables } from '../src/testing.ts'
import { newAccount, newListing, newProduct, newWorkspace, openDb, restoreSingleWorkspace } from './helpers.ts'

const { db, pool } = openDb(undefined, 30)
const RUNS = 20
let ws: Awaited<ReturnType<typeof newWorkspace>>
const fullCaps = { operations: ['listing.create', 'listing.end', 'listing.set_quantity'], listing: { inventoryUpdate: true }, limits: { quantityMin: 0, quantityMax: 999 } }

beforeAll(async () => {
  await restoreSingleWorkspace(pool)
})
afterAll(async () => {
  await truncateAllPublicTables(pool)
  await pool.end()
})
beforeEach(async () => {
  await truncateAllPublicTables(pool)
  await truncateGraphileTables(pool)
  ws = await newWorkspace(db)
})

let seq = 0
async function orderLine(accountId: string, productId: string, quantity = 1) {
  const [o] = await db.insert(customerOrders).values({ workspaceId: ws.id, accountId, externalOrderId: `ord-${++seq}-${randomUUID().slice(0, 6)}`, orderedAt: new Date(), currency: 'EUR', paymentState: 'paid' }).returning()
  const [l] = await db.insert(orderLines).values({ workspaceId: ws.id, orderId: o!.id, productId, externalLineId: `line-${seq}`, quantity, unitPriceMinor: 1500n, currency: 'EUR' }).returning()
  return l!.id
}

describe(`mixed load on one product (${RUNS} runs)`, () => {
  it('sale + quantity sync + delist + adjustment + restock: no deadlock escapes, stock never negative, the ledger sums to on_hand, every sale and restock exactly once', async () => {
    let deadlocksSeen = 0
    for (let run = 0; run < RUNS; run++) {
      const product = await newProduct(db, ws.id, { title: 'Mixed load lamp', onHand: 6, status: 'LISTED' })
      const live = (i: number) => ({ observedState: 'active', desiredState: 'active', externalListingId: `E-${run}-${i}`, externalOfferId: `O-${run}-${i}`, remoteRevision: 'r1', observedQuantity: 6 }) as const
      const a1 = await newAccount(db, ws.id, { enabled: true, capabilities: fullCaps })
      const a2 = await newAccount(db, ws.id, { enabled: true, capabilities: fullCaps })
      const l1 = await newListing(db, ws.id, product.id, a1.id, live(1))
      const l2 = await newListing(db, ws.id, product.id, a2.id, live(2))
      // an earlier sale the owner will restock concurrently
      const earlier = await orderLine(a1.id, product.id)
      await runCommitSale(db, { workspaceId: ws.id, orderLineId: earlier })
      await db.update(listings).set({ observedQuantity: 5, desiredQuantity: 5 }).where(eq(listings.productId, product.id)) // in sync before the storm
      const sales = await Promise.all([a1, a2, a1].map(async (a) => orderLine(a.id, product.id)))

      const track = async <T>(fn: () => Promise<T>): Promise<T> => {
        try {
          return await fn()
        } catch (error) {
          if ((error as { cause?: { code?: string } }).cause?.code === '40P01' || (error as { code?: string }).code === '40P01') deadlocksSeen += 1
          throw error
        }
      }
      const results = await Promise.allSettled([
        ...sales.map((line) => track(() => runCommitSale(db, { workspaceId: ws.id, orderLineId: line }))),
        track(() => withDeadlockRetry(() => requestQuantitySyncs(db, { workspaceId: ws.id, listingIds: [l1.id, l2.id], actor: { type: 'system' } }))),
        track(() => withDeadlockRetry(() => requestListingCommands(db, { workspaceId: ws.id, command: 'delist', targets: [{ listingId: l2.id }], actor: { type: 'system' } }))),
        track(() => withDeadlockRetry(() => applyInventoryMovement(db, { workspaceId: ws.id, productId: product.id, idempotencyKey: `adj-${run}`, movement: { reason: 'manual_adjustment', delta: 2, note: 'found two in the shed' } }))),
        track(() => withDeadlockRetry(() => db.transaction((tx) => restockSale(tx, { workspaceId: ws.id, orderLineId: earlier, reason: 'cancellation', quantity: 1, restockApproved: true, discriminator: `cancel-${run}` })))),
      ])
      const failed = results.filter((r) => r.status === 'rejected')
      expect(failed.map((r) => String((r as PromiseRejectedResult).reason)), `run ${run}: nothing may fail once the retry wrappers are applied`).toEqual([])

      const [p] = await db.select().from(products).where(eq(products.id, product.id))
      const ledger = await inventoryLedgerSum(db, { workspaceId: ws.id, productId: product.id })
      expect(p!.onHand, `run ${run}: never negative`).toBeGreaterThanOrEqual(0)
      expect(p!.reserved).toBeGreaterThanOrEqual(0)
      expect(6 + ledger.onHand, `run ${run}: opening stock (6, seeded directly) plus the ledger equals on_hand`).toBe(p!.onHand)
      expect(ledger.reserved).toBe(p!.reserved)
      expect(ledger.movements).toBe(1 + 3 + 1 + 1) // the earlier sale, three sales, the adjustment, the restock
      // 6 on hand - 1 earlier sale - 3 sales + 1 restock + 2 adjustment = 5
      expect(p!.onHand).toBe(5)
      const saleRows = await db.select().from(inventoryMovements).where(and(eq(inventoryMovements.productId, product.id), eq(inventoryMovements.reason, 'sale')))
      expect(saleRows).toHaveLength(4)
      expect(new Set(saleRows.map((m) => m.orderLineId)).size, 'one movement per order line').toBe(4)
      const restocks = await db.select().from(inventoryMovements).where(and(eq(inventoryMovements.productId, product.id), eq(inventoryMovements.reason, 'cancellation')))
      expect(restocks).toHaveLength(1)
      // one open delist job per listing at most, however the requests interleaved
      const { rows: delists } = await pool.query(`select count(*)::int as n, count(distinct key)::int as keys from graphile_worker.jobs where task_identifier = 'listing.delist'`)
      expect(delists[0].n).toBe(delists[0].keys)
    }
    // Deadlocks MAY have happened (they are retried); the point is that none surfaced. Report, never assert a count.
    expect(deadlocksSeen).toBeGreaterThanOrEqual(0)
  }, 120_000)
})

describe('deadlock retry on the sale path', () => {
  it('a writer that locks product-then-listing against the sale order (listings, then product): the deadlock is detected and both end consistently', async () => {
    const before = (await pool.query(`select deadlocks from pg_stat_database where datname = current_database()`)).rows[0].deadlocks as number
    let healed = 0
    for (let i = 0; i < 3; i++) {
      const product = await newProduct(db, ws.id, { title: 'Deadlock lamp', onHand: 3, status: 'LISTED' })
      const account = await newAccount(db, ws.id, { enabled: true, capabilities: fullCaps })
      const listing = await newListing(db, ws.id, product.id, account.id, { observedState: 'active', desiredState: 'active', externalListingId: `D-${i}`, externalOfferId: `OD-${i}`, remoteRevision: 'r1', observedQuantity: 3 })
      const line = await orderLine(account.id, product.id)
      let firstTry = true
      // The "inverted" writer: product row first, listing second (the opposite of the sale), forced to overlap by waiting until the sale is blocked on the product.
      const inverted = withDeadlockRetry(async () => {
        await db.transaction(async (tx) => {
          await tx.execute(sql`select 1 from products where id = ${product.id} for update`)
          if (firstTry) {
            firstTry = false
            for (let wait = 0; wait < 100; wait++) {
              const { rows } = await pool.query(`select count(*)::int as n from pg_stat_activity where wait_event_type = 'Lock' and query like '%from "products"%' and datname = current_database()`)
              if (rows[0].n > 0) break
              await new Promise((r) => setTimeout(r, 25))
            }
          }
          await tx.execute(sql`select 1 from listings where id = ${listing.id} for update`)
        })
      })
      const sale = runCommitSale(db, { workspaceId: ws.id, orderLineId: line })
      const [a, b] = await Promise.allSettled([inverted, sale])
      expect(a.status, `iteration ${i}: the inverted writer ends`).toBe('fulfilled')
      expect(b.status, `iteration ${i}: the sale ends`).toBe('fulfilled')
      const [p] = await db.select().from(products).where(eq(products.id, product.id))
      expect(p!.onHand).toBe(2)
      const ledger = await inventoryLedgerSum(db, { workspaceId: ws.id, productId: product.id })
      expect(3 + ledger.onHand).toBe(2) // opening stock 3 plus the one sale
      healed += 1
    }
    const after = (await pool.query(`select deadlocks from pg_stat_database where datname = current_database()`)).rows[0].deadlocks as number
    expect(healed).toBe(3)
    expect(after - before, 'the deadlock really happened (and was retried), it was not avoided by luck of timing').toBeGreaterThanOrEqual(1)
  }, 60_000)

  it('withDeadlockRetry retries only deadlocks and serialisation failures, gives up after the attempts, and passes other errors through', async () => {
    let calls = 0
    expect(await withDeadlockRetry(async () => { calls += 1; if (calls < 3) throw Object.assign(new Error('deadlock detected'), { code: '40P01' }); return 'ok' })).toBe('ok')
    expect(calls).toBe(3)
    calls = 0
    await expect(withDeadlockRetry(async () => { calls += 1; throw Object.assign(new Error('x'), { cause: { code: '40001' } }) }, 2)).rejects.toThrow('x')
    expect(calls).toBe(2)
    calls = 0
    await expect(withDeadlockRetry(async () => { calls += 1; throw Object.assign(new Error('unique'), { code: '23505' }) })).rejects.toThrow('unique')
    expect(calls).toBe(1)
    await expect(withDeadlockRetry(async () => { throw 'a string' })).rejects.toBe('a string')
  })
})

describe(`leases have one winner (${RUNS} runs each)`, () => {
  it('the order poll claim: with eight concurrent claimers exactly one wins, every time, and a release lets the next one in', async () => {
    const account = await newAccount(db, ws.id)
    const now = new Date()
    for (let run = 0; run < RUNS; run++) {
      const claims = await Promise.all(Array.from({ length: 8 }, () => claimOrdersPoll(db, { workspaceId: ws.id, accountId: account.id, now })))
      expect(claims.filter((c) => c !== null), `run ${run}`).toHaveLength(1)
      await pool.query(`update sync_cursors set cursor_value = null where account_id = $1`, [account.id]) // free the lease for the next run
    }
  })

  it('the credential refresh claim: exactly one refresher at a time among concurrent ones, every time, and an expired lease is taken over by exactly one', async () => {
    const account = await newAccount(db, ws.id, { credentialRef: 'ref-1' })
    for (let run = 0; run < RUNS; run++) {
      const now = new Date()
      const claims = await Promise.all(Array.from({ length: 8 }, () => claimRefresh(db, { workspaceId: ws.id, accountId: account.id, now, leaseMs: 60_000 })))
      expect(claims.filter((c) => c !== null), `run ${run}`).toHaveLength(1)
      const later = new Date(now.getTime() + 61_000) // the holder crashed: the lease is over
      const takeover = await Promise.all(Array.from({ length: 8 }, () => claimRefresh(db, { workspaceId: ws.id, accountId: account.id, now: later, leaseMs: 60_000 })))
      expect(takeover.filter((c) => c !== null), `run ${run} takeover`).toHaveLength(1)
      await pool.query('update marketplace_accounts set refresh_claim = null, refresh_claimed_at = null where id = $1', [account.id])
    }
  })

  it('the reconciliation run claim: exactly one winner among concurrent claimers, every time', async () => {
    const account = await newAccount(db, ws.id)
    for (let run = 0; run < RUNS; run++) {
      const claims = await Promise.all(Array.from({ length: 8 }, () => claimReconcileRun(db, { workspaceId: ws.id, accountId: account.id })))
      expect(claims.filter((c) => c.kind === 'claimed'), `run ${run}`).toHaveLength(1)
      expect(claims.filter((c) => c.kind === 'busy')).toHaveLength(7)
      await pool.query(`update reconciliation_runs set claim = null, claimed_at = null where account_id = $1`, [account.id])
    }
  })
})
