// The sale transaction (task S02) on real PostgreSQL: one atomic, idempotent unit of lock, ledger row, SOLD, conflicts, notification and
// critical delist jobs. Real concurrency uses several pool connections. Order rows are inserted directly (S01 does not exist yet).
import { randomUUID } from 'node:crypto'
import { and, eq } from 'drizzle-orm'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import {
  SaleError, commitSale, inventoryLedgerSum, restockSale, runCommitSale, transitionProductStatus, type CommitSaleResult,
} from '../src/index.ts'
import { auditLogs, inventoryMovements, jobRecords, listings, notifications, operationIntents, orderConflicts, products } from '../src/schema/index.ts'
import { truncateAllPublicTables, truncateGraphileTables } from '../src/testing.ts'
import { allowSeveralWorkspaces, newAccount, newLine, newListing, newOrder, newProduct, newWorkspace, openDb, restoreSingleWorkspace, withStockWrite } from './helpers.ts'

const { db, pool } = openDb(undefined, 20)
let ws: Awaited<ReturnType<typeof newWorkspace>>

beforeAll(async () => {
  await restoreSingleWorkspace(pool)
})
afterAll(async () => {
  await pool.query('drop trigger if exists s02_fail_notifications on notifications')
  await pool.query('drop trigger if exists s02_fail_intents on operation_intents')
  await pool.query('drop function if exists s02_fail()')
  await restoreSingleWorkspace(pool)
  await pool.end()
})
beforeEach(async () => {
  await truncateAllPublicTables(pool)
  await truncateGraphileTables(pool)
  ws = await newWorkspace(db)
})
afterEach(async () => {
  await pool.query('drop trigger if exists s02_fail_notifications on notifications')
  await pool.query('drop trigger if exists s02_fail_intents on operation_intents')
})

const live = (n: number) => ({ observedState: 'active', desiredState: 'active', externalListingId: `EXT-${n}`, externalOfferId: `OFF-${n}`, remoteRevision: 'r1' }) as const

/** A product with `stock` units, LISTED, and one live listing per account (account 0 is where the order will come from). */
async function world(opts: { stock?: number; reserved?: number; accounts?: number; status?: 'LISTED' | 'UNLISTED' } = {}) {
  const stock = opts.stock ?? 1
  const product = await newProduct(db, ws.id, { title: 'Secret brass lamp', onHand: stock, status: opts.status ?? 'LISTED' })
  if (opts.reserved) await withStockWrite(db, (tx) => tx.update(products).set({ reserved: opts.reserved! }).where(eq(products.id, product.id)))
  const accts = []
  const lst = []
  for (let i = 0; i < (opts.accounts ?? 3); i++) {
    const account = await newAccount(db, ws.id, { enabled: true })
    accts.push(account)
    lst.push(await newListing(db, ws.id, product.id, account.id, live(i)))
  }
  return { product, accts, lst }
}
let n = 0
/** One order on `accountId` with one line of `quantity` for the product (buyer reference and title snapshot are present on purpose). */
async function order(accountId: string, productId: string | null, over: { quantity?: number; paymentState?: string; cancellationState?: string } = {}) {
  const o = await newOrder(db, ws.id, accountId, { buyerRef: 'buyer-private-ref-42', paymentState: over.paymentState ?? 'paid', cancellationState: over.cancellationState ?? 'none' })
  const line = await newLine(db, ws.id, o.id, productId, { quantity: over.quantity ?? 1, titleSnapshot: 'Secret brass lamp', externalLineId: `L${++n}` })
  return { order: o, line }
}
const prod = async (id: string) => (await db.select().from(products).where(eq(products.id, id)))[0]!
const movements = (productId: string) => db.select().from(inventoryMovements).where(and(eq(inventoryMovements.productId, productId), eq(inventoryMovements.reason, 'sale')))
const delistJobs = async () => (await pool.query(`select key, priority, queue_name from graphile_worker.jobs where task_identifier = 'listing.delist' order by queue_name`)).rows
const quantityJobs = async () => (await pool.query(`select key, priority, queue_name from graphile_worker.jobs where task_identifier = 'listing.sync_quantity' order by queue_name`)).rows
const count = async (table: string) => (await pool.query(`select count(*)::int as n from ${table}`)).rows[0].n as number
const commit = (lineId: string, extra: { fromReservation?: boolean; manual?: boolean } = {}) => runCommitSale(db, { workspaceId: ws.id, orderLineId: lineId, ...extra })
const asCommitted = (r: CommitSaleResult) => {
  expect(r.status).toBe('committed')
  return r as Extract<CommitSaleResult, { status: 'committed' }>
}
const asConflict = (r: CommitSaleResult) => {
  expect(r.status).toBe('conflict')
  return r as Extract<CommitSaleResult, { status: 'conflict' }>
}

describe('the last unit sells', () => {
  it('writes one ledger row, SOLD, desired quantity 0 and a critical delist for every OTHER live listing, in one transaction', async () => {
    const { product, accts, lst } = await world({ stock: 1 })
    const { line } = await order(accts[0]!.id, product.id)
    const out = asCommitted(await commit(line.id))
    expect(out).toMatchObject({ replayed: false, becameSold: true, quantity: 1, quantitySynced: 3 })
    expect(out.product).toMatchObject({ onHand: 0, reserved: 0, available: 0, status: 'SOLD' })

    const rows = await movements(product.id)
    expect(rows).toHaveLength(1)
    expect(rows[0]).toMatchObject({ onHandDelta: -1, reservedDelta: 0, orderLineId: line.id, idempotencyKey: `mov:v1:line:${line.id}:sale` })
    expect(await inventoryLedgerSum(db, { workspaceId: ws.id, productId: product.id })).toMatchObject({ onHand: -1, reserved: 0 }) // no initial_stock row: the product was inserted with stock directly
    const p = await prod(product.id)
    expect(p).toMatchObject({ onHand: 0, status: 'SOLD', version: product.version }) // content version untouched

    // the delists: the two other accounts, not the one the order came from
    expect(out.delists.map((d) => [d.listingId, d.decision])).toEqual([[lst[1]!.id, 'queued'], [lst[2]!.id, 'queued']].sort())
    const jobs = await delistJobs()
    expect(jobs).toHaveLength(2)
    expect(jobs.map((j) => j.queue_name).sort()).toEqual([`acct:${accts[1]!.id}`, `acct:${accts[2]!.id}`].sort())
    expect(jobs.every((j) => j.priority === -10)).toBe(true)
    // S03: plus ONE quantity sync (quantity 0) for the source listing, which the delists leave alone
    expect(await count('operation_intents')).toBe(3)
    const intents = await db.select().from(operationIntents)
    const delistIntents = intents.filter((i) => i.operationType === 'listing.delist')
    expect(delistIntents).toHaveLength(2)
    expect(delistIntents.every((i) => i.priority === -10 && i.status === 'pending')).toBe(true)
    expect(intents.filter((i) => i.operationType === 'listing.sync_quantity').map((i) => [i.listingId, i.priority, i.status])).toEqual([[lst[0]!.id, -10, 'pending']])
    expect(await quantityJobs()).toHaveLength(1)
    const ledger = await db.select().from(jobRecords)
    expect(ledger.filter((r) => r.jobType === 'listing.delist' && r.correlationId === line.id)).toHaveLength(2)
    // the source listing is untouched, the others are desired inactive / delisting with quantity 0
    const [l0, l1, l2] = await Promise.all(lst.map(async (l) => (await db.select().from(listings).where(eq(listings.id, l.id)))[0]!))
    expect(l0).toMatchObject({ desiredState: 'active', operationState: 'idle', desiredQuantity: 0 })
    expect(l1).toMatchObject({ desiredState: 'inactive', operationState: 'delisting', desiredQuantity: 0 })
    expect(l2).toMatchObject({ desiredState: 'inactive', operationState: 'delisting', desiredQuantity: 0 })
    // no conflict, no notification
    expect(await count('order_conflicts')).toBe(0)
    expect(await count('notifications')).toBe(0)
  })

  it('audit rows hold ids and counts only: no buyer reference, title or SKU anywhere in what the sale wrote', async () => {
    const { product, accts } = await world({ stock: 1 })
    const { line } = await order(accts[0]!.id, product.id)
    await commit(line.id)
    const audit = await db.select().from(auditLogs)
    expect(audit.map((a) => a.action).sort()).toEqual(['listing.delist_requested', 'listing.delist_requested', 'listing.sync_quantity_requested', 'stock.sale_committed'])
    const written = JSON.stringify([audit, await db.select().from(inventoryMovements), await db.select().from(operationIntents), await delistJobs(), await db.select().from(jobRecords)])
    for (const secret of ['buyer-private-ref-42', 'Secret brass lamp', product.sku]) expect(written).not.toContain(secret)
    const sale = audit.find((a) => a.action === 'stock.sale_committed')!
    expect(sale).toMatchObject({ actorType: 'system', targetType: 'product', targetId: product.id })
    expect(sale.change).toMatchObject({ orderLineId: line.id, quantity: 1, onHandAfter: 0, status: 'SOLD', becameSold: true })
  })

  it('a manual sale also withdraws the listing of the order account', async () => {
    const { product, accts, lst } = await world({ stock: 1 })
    const { line } = await order(accts[0]!.id, product.id)
    const out = asCommitted(await commit(line.id, { manual: true }))
    expect(out.delists.map((d) => d.listingId).sort()).toEqual(lst.map((l) => l.id).sort())
    expect(await delistJobs()).toHaveLength(3)
  })
})

describe('partial sale', () => {
  it('leaves the product LISTED, records the new quantity on every live listing and queues no delist', async () => {
    const { product, accts, lst } = await world({ stock: 3 })
    const { line } = await order(accts[0]!.id, product.id)
    const out = asCommitted(await commit(line.id))
    expect(out).toMatchObject({ becameSold: false, quantitySynced: 3, delists: [] })
    expect(out.product).toMatchObject({ onHand: 2, status: 'LISTED' })
    expect(await delistJobs()).toHaveLength(0)
    // S03: one quantity sync per live listing (all three observed active, observed quantity unknown so each is a critical reduction), no delist
    expect(await count('operation_intents')).toBe(3)
    expect((await db.select().from(operationIntents)).every((i) => i.operationType === 'listing.sync_quantity' && i.priority === -10)).toBe(true)
    expect(await quantityJobs()).toHaveLength(3)
    for (const l of lst) expect((await db.select().from(listings).where(eq(listings.id, l.id)))[0]).toMatchObject({ desiredQuantity: 2, desiredState: 'active', operationState: 'idle' })
    expect((await db.select().from(auditLogs)).map((a) => a.action).sort()).toEqual(['listing.sync_quantity_requested', 'listing.sync_quantity_requested', 'listing.sync_quantity_requested', 'stock.sale_committed'])
  })

  it('does not touch listings that are not live (ended or never published)', async () => {
    const { product, accts } = await world({ stock: 3, accounts: 1 })
    const dead = await newAccount(db, ws.id, { enabled: true })
    const ended = await newListing(db, ws.id, product.id, dead.id, { observedState: 'inactive', desiredState: 'inactive' })
    const { line } = await order(accts[0]!.id, product.id)
    expect(asCommitted(await commit(line.id)).quantitySynced).toBe(1)
    expect((await db.select().from(listings).where(eq(listings.id, ended.id)))[0]!.desiredQuantity).toBeNull()
  })
})

describe('decision A19: reserved stock', () => {
  it('units on hand that are all reserved are NOT sold: status stays, available 0, the other listings are withdrawn', async () => {
    const { product, accts } = await world({ stock: 3, reserved: 2, accounts: 2 })
    const { line } = await order(accts[0]!.id, product.id)
    const out = asCommitted(await commit(line.id))
    expect(out.becameSold).toBe(false)
    expect(out.product).toMatchObject({ onHand: 2, reserved: 2, available: 0, status: 'LISTED' })
    expect(await delistJobs()).toHaveLength(1)
    expect((await prod(product.id)).status).toBe('LISTED')
  })

  it('a reservation converted to a sale that leaves nothing on hand is SOLD, under its own key', async () => {
    const { product, accts } = await world({ stock: 1, reserved: 1, accounts: 2 })
    const { line } = await order(accts[0]!.id, product.id)
    const out = asCommitted(await commit(line.id, { fromReservation: true }))
    expect(out).toMatchObject({ becameSold: true })
    expect(out.product).toMatchObject({ onHand: 0, reserved: 0, status: 'SOLD' })
    expect((await movements(product.id))[0]).toMatchObject({ onHandDelta: -1, reservedDelta: -1, idempotencyKey: `mov:v1:line:${line.id}:reservation_to_sale` })
  })

  it('a sale larger than the AVAILABLE units (reserved ones are not for sale) is a conflict, never a negative or over-reserved state', async () => {
    const { product, accts } = await world({ stock: 2, reserved: 2, accounts: 1 })
    const { line } = await order(accts[0]!.id, product.id)
    const out = asConflict(await commit(line.id))
    expect(out).toMatchObject({ requested: 1, allocated: 0, unfulfilled: 1, movementId: null })
    expect(await prod(product.id)).toMatchObject({ onHand: 2, reserved: 2 })
  })
})

describe('idempotency', () => {
  it('the same line twice creates one movement, one set of jobs, and returns the stored result', async () => {
    const { product, accts } = await world({ stock: 1 })
    const { line } = await order(accts[0]!.id, product.id)
    const first = asCommitted(await commit(line.id))
    const again = asCommitted(await commit(line.id))
    expect(again).toMatchObject({ replayed: true, movementId: first.movementId, delists: [], quantitySynced: 0 })
    expect(await movements(product.id)).toHaveLength(1)
    expect(await delistJobs()).toHaveLength(2)
    expect(await quantityJobs()).toHaveLength(1) // a replay queues no second quantity sync
    expect(await count('operation_intents')).toBe(3)
    expect((await db.select().from(auditLogs)).filter((a) => a.action === 'stock.sale_committed')).toHaveLength(1)
    expect(await prod(product.id)).toMatchObject({ onHand: 0 })
  })

  it('a concurrent duplicate (two connections, same line) creates exactly one movement', async () => {
    const { product, accts } = await world({ stock: 3 })
    const { line } = await order(accts[0]!.id, product.id)
    const results = await Promise.all([commit(line.id), commit(line.id), commit(line.id)])
    expect(results.map((r) => (r as { replayed: boolean }).replayed).sort()).toEqual([false, true, true])
    expect(await movements(product.id)).toHaveLength(1)
    expect(await prod(product.id)).toMatchObject({ onHand: 2 })
  })

  it('a replayed sale after the stock was topped up does not sell again, and neither does a replayed zero-allocation conflict', async () => {
    const { product, accts } = await world({ stock: 1, accounts: 2 })
    const a = await order(accts[0]!.id, product.id)
    const b = await order(accts[1]!.id, product.id)
    await commit(a.line.id)
    const lost = asConflict(await commit(b.line.id))
    expect(lost.allocated).toBe(0)
    await withStockWrite(db, (tx) => tx.update(products).set({ onHand: 5 }).where(eq(products.id, product.id)))
    const replay = asConflict(await commit(b.line.id))
    expect(replay).toMatchObject({ replayed: true, conflictId: lost.conflictId, allocated: 0, unfulfilled: 1 })
    expect(await movements(product.id)).toHaveLength(1)
    expect(await prod(product.id)).toMatchObject({ onHand: 5 })
    expect(await count('order_conflicts')).toBe(1)
  })
})

describe('R19: two orders compete for the last unit', () => {
  it('real concurrency: one commits, the other is an open conflict, stock is 0 and never negative, both orders are kept, one notification, jobs once', async () => {
    const { product, accts, lst } = await world({ stock: 1, accounts: 3 })
    const a = await order(accts[0]!.id, product.id)
    const b = await order(accts[1]!.id, product.id)
    const results = await Promise.all([commit(a.line.id), commit(b.line.id)])
    const committed = results.filter((r) => r.status === 'committed')
    const conflicts = results.filter((r) => r.status === 'conflict')
    expect(committed).toHaveLength(1)
    expect(conflicts).toHaveLength(1)
    const lost = asConflict(conflicts[0]!)
    expect(lost).toMatchObject({ requested: 1, allocated: 0, unfulfilled: 1, movementId: null })

    expect(await prod(product.id)).toMatchObject({ onHand: 0, reserved: 0, status: 'SOLD' })
    expect(await movements(product.id)).toHaveLength(1)
    // both orders and both lines are preserved, nothing cancelled
    expect(await count('customer_orders')).toBe(2)
    expect(await count('order_lines')).toBe(2)
    expect((await pool.query(`select cancellation_state from customer_orders`)).rows.every((r) => r.cancellation_state === 'none')).toBe(true)
    const [conflictRow] = await db.select().from(orderConflicts)
    expect(conflictRow).toMatchObject({ status: 'open', requestedQuantity: 1, allocatedQuantity: 0, unfulfilledQuantity: 1, productId: product.id })
    expect([a.line.id, b.line.id]).toContain(conflictRow!.orderLineId)

    // ONE urgent notification, ids only, deduplicated per line
    const notes = await db.select().from(notifications)
    expect(notes).toHaveLength(1)
    expect(notes[0]).toMatchObject({ kind: 'order_conflict', severity: 'critical', dedupKey: `order_conflict:${conflictRow!.orderLineId}`, deliveryState: 'pending' })
    expect(notes[0]!.params).toEqual({ productId: product.id, orderLineId: conflictRow!.orderLineId })
    const sends = (await pool.query(`select priority from graphile_worker.jobs where task_identifier = 'notifications.send'`)).rows
    expect(sends).toEqual([{ priority: -10 }])
    expect(JSON.stringify(notes)).not.toContain('Secret brass lamp')
    expect(JSON.stringify(notes)).not.toContain('buyer-private-ref-42')

    // The winner's account is excluded from the first sale's fan-out and the loser's from the second's; the third account is withdrawn by
    // both but has ONE job (the second request finds the open intent). So: 3 listings, 3 jobs, one each.
    const jobs = await delistJobs()
    expect(jobs.map((j) => j.queue_name).sort()).toEqual(lst.map((l) => `acct:${l.accountId}`).sort())
    expect(new Set(jobs.map((j) => j.key)).size).toBe(jobs.length)
    expect((await db.select().from(operationIntents)).filter((i) => i.operationType === 'listing.delist').length).toBe(jobs.length)
  })

  it('many contenders for one unit: one sale, the rest are conflicts, stock stays 0, one notification each, one delist job per listing', async () => {
    const { product, accts, lst } = await world({ stock: 1, accounts: 4 })
    const contenders = await Promise.all(accts.map((acc) => order(acc.id, product.id)))
    const results = await Promise.all(contenders.map((c) => commit(c.line.id)))
    expect(results.filter((r) => r.status === 'committed')).toHaveLength(1)
    expect(results.filter((r) => r.status === 'conflict')).toHaveLength(3)
    expect(await prod(product.id)).toMatchObject({ onHand: 0, reserved: 0, status: 'SOLD' })
    expect(await movements(product.id)).toHaveLength(1)
    expect(await count('order_conflicts')).toBe(3)
    expect(await count('notifications')).toBe(3)
    const jobs = await delistJobs()
    expect(jobs).toHaveLength(4) // every listing is a "other" listing of at least one sale
    expect(new Set(jobs.map((j) => j.queue_name)).size).toBe(4)
    expect(lst).toHaveLength(4)
    const sum = await inventoryLedgerSum(db, { workspaceId: ws.id, productId: product.id })
    expect(sum.onHand).toBe(-1)
  })

  it('a partly honoured line (wants 3, 2 available) allocates 2, keeps 1 as a conflict and sells out', async () => {
    const { product, accts } = await world({ stock: 2, accounts: 2 })
    const { line } = await order(accts[0]!.id, product.id, { quantity: 3 })
    const out = asConflict(await commit(line.id))
    expect(out).toMatchObject({ requested: 3, allocated: 2, unfulfilled: 1, becameSold: true })
    expect(out.movementId).not.toBeNull()
    expect(out.product).toMatchObject({ onHand: 0, status: 'SOLD' })
    expect((await db.select().from(orderConflicts))[0]).toMatchObject({ requestedQuantity: 3, allocatedQuantity: 2, unfulfilledQuantity: 1 })
    expect((await movements(product.id))[0]).toMatchObject({ onHandDelta: -2 })
    expect(await delistJobs()).toHaveLength(1)
    // a replay changes nothing
    expect(asConflict(await commit(line.id))).toMatchObject({ replayed: true, allocated: 2 })
    expect(await count('notifications')).toBe(1)
  })
})

describe('listings that are in flight', () => {
  it('a publish in flight is not given a second command: it settles by itself (needsImmediateDelist) and the result says so', async () => {
    const { product, accts, lst } = await world({ stock: 1, accounts: 2 })
    await db.update(listings).set({ operationState: 'publishing', desiredState: 'active', observedState: 'unknown' }).where(eq(listings.id, lst[1]!.id))
    await db.insert(operationIntents).values({ workspaceId: ws.id, operationKey: `op-open-${randomUUID()}`, operationType: 'listing.publish', listingId: lst[1]!.id, targetType: 'listing', targetId: lst[1]!.id, status: 'in_progress' })
    const { line } = await order(accts[0]!.id, product.id)
    const out = asCommitted(await commit(line.id))
    expect(out.delists).toEqual([expect.objectContaining({ listingId: lst[1]!.id, decision: 'refused', blocks: ['operation_in_progress'] })])
    expect(await delistJobs()).toHaveLength(0)
  })

  it('an open delist is not duplicated by a second exhausting sale', async () => {
    const { product, accts } = await world({ stock: 1, accounts: 3 })
    const a = await order(accts[0]!.id, product.id)
    const b = await order(accts[0]!.id, product.id)
    await commit(a.line.id)
    const second = asConflict(await commit(b.line.id))
    expect(second.delists.every((d) => d.decision === 'already_requested')).toBe(true)
    expect(await delistJobs()).toHaveLength(2)
  })
})

describe('atomicity: a failure after the movement leaves nothing', () => {
  const snapshot = async () => ({
    movements: await count('inventory_movements'), conflicts: await count('order_conflicts'), notifications: await count('notifications'), intents: await count('operation_intents'),
    audit: await count('audit_logs'), jobs: await count('job_records'), queue: await count('graphile_worker._private_jobs'),
  })
  const failer = (table: string, name: string) =>
    pool.query(`create or replace function s02_fail() returns trigger language plpgsql as $$ begin raise exception 's02 forced failure'; end $$;
      create trigger ${name} before insert on ${table} for each row execute function s02_fail()`)

  it('an error thrown by the caller after commitSale rolls everything back', async () => {
    const { product, accts } = await world({ stock: 1 })
    const { line } = await order(accts[0]!.id, product.id)
    const before = await snapshot()
    await expect(db.transaction(async (tx) => {
      const r = await commitSale(tx, { workspaceId: ws.id, orderLineId: line.id })
      expect(r.status).toBe('committed')
      throw new Error('boom')
    })).rejects.toThrow('boom')
    expect(await snapshot()).toEqual(before)
    expect(await prod(product.id)).toMatchObject({ onHand: 1, status: 'LISTED' })
    expect(await delistJobs()).toHaveLength(0)
  })

  it('a failing delist insert (after the ledger row) rolls the movement back', async () => {
    const { product, accts } = await world({ stock: 1 })
    const { line } = await order(accts[0]!.id, product.id)
    const before = await snapshot()
    await failer('operation_intents', 's02_fail_intents')
    await expect(commit(line.id)).rejects.toThrow()
    expect(await snapshot()).toEqual(before)
    expect(await prod(product.id)).toMatchObject({ onHand: 1, status: 'LISTED' })
  })

  it('a failing notification insert rolls back the partial sale, the conflict row and the jobs', async () => {
    const { product, accts } = await world({ stock: 1, accounts: 2 })
    const { line } = await order(accts[0]!.id, product.id, { quantity: 2 })
    const before = await snapshot()
    await failer('notifications', 's02_fail_notifications')
    await expect(commit(line.id)).rejects.toThrow()
    expect(await snapshot()).toEqual(before)
    expect(await prod(product.id)).toMatchObject({ onHand: 1 })
  })

  it('refuses to run outside a transaction', async () => {
    const { product, accts } = await world({ stock: 1 })
    const { line } = await order(accts[0]!.id, product.id)
    await expect(commitSale(db as never, { workspaceId: ws.id, orderLineId: line.id })).rejects.toMatchObject({ code: 'not_in_transaction' })
    expect(await prod(product.id)).toMatchObject({ onHand: 1 })
  })
})

describe('refusals, scoping and input', () => {
  it('another workspace cannot see the line: no sale, no change', async () => {
    const { product, accts } = await world({ stock: 1 })
    const { line } = await order(accts[0]!.id, product.id)
    await allowSeveralWorkspaces(pool)
    try {
      const other = await newWorkspace(db)
      await expect(runCommitSale(db, { workspaceId: other.id, orderLineId: line.id })).rejects.toMatchObject({ code: 'order_line_not_found' })
      await expect(runCommitSale(db, { workspaceId: ws.id, orderLineId: randomUUID() })).rejects.toBeInstanceOf(SaleError)
      await expect(runCommitSale(db, { workspaceId: ws.id, orderLineId: 'not-a-uuid' })).rejects.toMatchObject({ code: 'order_line_not_found' })
    } finally {
      await pool.query('delete from workspaces where id <> $1', [ws.id])
      await restoreSingleWorkspace(pool)
    }
    expect(await movements(product.id)).toHaveLength(0)
    expect(await prod(product.id)).toMatchObject({ onHand: 1 })
  })

  it('an unmatched line commits nothing and is preserved', async () => {
    const { accts } = await world({ stock: 1, accounts: 1 })
    const { line } = await order(accts[0]!.id, null)
    expect(await commit(line.id)).toEqual({ status: 'unmatched', orderLineId: line.id })
    expect(await count('order_lines')).toBe(1)
    expect(await count('inventory_movements')).toBe(0)
  })

  it.each([
    [{ cancellationState: 'cancelled' }, 'order_cancelled'],
    [{ paymentState: 'failed' }, 'payment_failed'],
    [{ paymentState: 'refunded' }, 'order_refunded'],
  ])('a %j order takes no stock', async (over, code) => {
    const { product, accts } = await world({ stock: 1, accounts: 1 })
    const { line } = await order(accts[0]!.id, product.id, over)
    expect(await commit(line.id)).toEqual({ status: 'refused', code, orderLineId: line.id })
    expect(await movements(product.id)).toHaveLength(0)
    expect(await prod(product.id)).toMatchObject({ onHand: 1 })
  })

  it('stock never goes negative: the stock guard still refuses a direct write', async () => {
    const { product } = await world({ stock: 1, accounts: 1 })
    await expect(db.update(products).set({ onHand: 0 }).where(eq(products.id, product.id))).rejects.toThrow()
  })
})

describe('R20: restock is explicit and never republishes', () => {
  async function sold() {
    const w = await world({ stock: 2, accounts: 2 })
    const { line } = await order(w.accts[0]!.id, w.product.id, { quantity: 2 })
    await commit(line.id)
    expect((await prod(w.product.id)).status).toBe('SOLD')
    await pool.query(`delete from graphile_worker._private_jobs`)
    return { ...w, line }
  }
  const restock = (lineId: string, over: Partial<Parameters<typeof restockSale>[1]> = {}) =>
    db.transaction((tx) => restockSale(tx, { workspaceId: ws.id, orderLineId: lineId, reason: 'cancellation', quantity: 1, restockApproved: true, discriminator: 'cancel-1', ...over }))

  it('without approval nothing is written', async () => {
    const { product, line } = await sold()
    expect(await restock(line.id, { restockApproved: false })).toEqual({ status: 'refused', code: 'restock_not_approved' })
    expect(await prod(product.id)).toMatchObject({ onHand: 0 })
    expect(await movements(product.id)).toHaveLength(1)
  })

  it('with approval it puts units back, keeps SOLD, queues no job, and is idempotent per discriminator', async () => {
    const { product, line } = await sold()
    const first = await restock(line.id)
    expect(first).toMatchObject({ status: 'restocked', replayed: false })
    expect(await prod(product.id)).toMatchObject({ onHand: 1, status: 'SOLD' })
    expect(await restock(line.id)).toMatchObject({ status: 'restocked', replayed: true })
    expect(await prod(product.id)).toMatchObject({ onHand: 1 })
    expect(await restock(line.id, { discriminator: 'cancel-2' })).toMatchObject({ status: 'restocked', replayed: false })
    expect(await prod(product.id)).toMatchObject({ onHand: 2 })
    expect(await restock(line.id, { discriminator: 'cancel-3' })).toEqual({ status: 'refused', code: 'exceeds_sold' })
    expect(await prod(product.id)).toMatchObject({ onHand: 2, status: 'SOLD' })
    expect(await count('graphile_worker._private_jobs')).toBe(0)
    expect(await count('operation_intents')).toBe(2) // the delist and the quantity sync of the sale only: a restock queues nothing
    // the owner's explicit approval is what un-sells it
    const t = await transitionProductStatus(db, { workspaceId: ws.id, productId: product.id, event: { type: 'restock_approved', remoteStateVerified: true, availableAfter: 2 } })
    expect(t.ok).toBe(true)
  })

  it('an unmatched or unknown line is refused or errors', async () => {
    const { accts } = await world({ stock: 1, accounts: 1 })
    const { line } = await order(accts[0]!.id, null)
    expect(await restock(line.id)).toEqual({ status: 'refused', code: 'unmatched' })
    await expect(restock(randomUUID())).rejects.toBeInstanceOf(SaleError)
  })
})
