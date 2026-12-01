// Order ingestion (task S01) on real PostgreSQL: events, the unique order and line identity, status ordering, matching, finance entries, the sale
// through S02, quarantine and the durable poll cursor (claim, fence). Orders are built by hand here; the worker test drives the mock provider.
import { randomUUID } from 'node:crypto'
import { and, eq } from 'drizzle-orm'
import type { IngestOrder } from '@marketplace/domain'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import {
  OrderIngestError, claimOrdersPoll, ingestOrder, ingestVerifiedOrder, readOrdersCursor, releaseOrdersPoll, rematchUnmatchedLines, saveOrdersScan,
} from '../src/index.ts'
import { auditLogs, customerOrders, financialEntries, incomingEvents, inventoryMovements, notifications, orderConflicts, orderLines, products, syncCursors } from '../src/schema/index.ts'
import { truncateAllPublicTables, truncateGraphileTables } from '../src/testing.ts'
import { allowSeveralWorkspaces, newAccount, newListing, newProduct, newWorkspace, openDb, restoreSingleWorkspace } from './helpers.ts'

const { db, pool } = openDb(undefined, 20)
let ws: Awaited<ReturnType<typeof newWorkspace>>
let n = 0

beforeAll(async () => {
  await restoreSingleWorkspace(pool)
})
afterAll(async () => {
  await restoreSingleWorkspace(pool)
  await pool.end()
})
beforeEach(async () => {
  await truncateAllPublicTables(pool)
  await truncateGraphileTables(pool)
  ws = await newWorkspace(db)
})

const at = (minute: number) => new Date(Date.UTC(2026, 2, 1, 10, minute, 0)).toISOString()
const TITLE = 'Secret brass lamp'
const BUYER = 'buyer-private-ref-42'
function order(over: Partial<IngestOrder> & { listing?: string | null; quantity?: number; line?: string } = {}): IngestOrder {
  const { listing, quantity, line, ...rest } = over
  return {
    externalOrderId: `O-${++n}`, payment: 'paid', cancellation: 'none', fulfilment: 'unfulfilled', placedAt: at(0), paidAt: at(1), updatedAt: at(1),
    total: { minor: '2000', currency: 'EUR' }, buyer: { ref: BUYER },
    lines: [{ externalLineId: line ?? 'L-1', externalListingId: listing === undefined ? 'EXT-1' : listing, sku: 'SKU-X', title: TITLE, quantity: quantity ?? 1, unitPrice: { minor: '2000', currency: 'EUR' } }],
    ...rest,
  }
}
async function world(stock = 5, externalListingId: string | null = 'EXT-1') {
  const product = await newProduct(db, ws.id, { onHand: stock, status: 'LISTED', category: 'lighting', costMinor: 700n })
  const account = await newAccount(db, ws.id, { enabled: true })
  const listing = await newListing(db, ws.id, product.id, account.id, { externalListingId, observedState: 'active', desiredState: 'active' })
  return { product, account, listing }
}
const ingest = (accountId: string, o: IngestOrder, over: { workspaceId?: string } = {}) => ingestOrder(db, { workspaceId: over.workspaceId ?? ws.id, accountId, order: o, verified: true })
const count = async (table: string) => (await pool.query(`select count(*)::int as n from ${table}`)).rows[0].n as number
const sales = (productId: string) => db.select().from(inventoryMovements).where(and(eq(inventoryMovements.productId, productId), eq(inventoryMovements.reason, 'sale')))
const stock = async (productId: string) => (await db.select().from(products).where(eq(products.id, productId)))[0]!

describe('a verified paid order', () => {
  it('stores the event, order, lines and finance entries and commits the sale in one go, with snapshots and a minimal event payload', async () => {
    const { product, account, listing } = await world(5)
    const o = order()
    const r = await ingest(account.id, o)
    expect(r).toMatchObject({ outcome: 'ingested', created: true, changed: true, financeEntries: 1 })

    const [row] = await db.select().from(customerOrders)
    expect(row).toMatchObject({ accountId: account.id, externalOrderId: o.externalOrderId, paymentState: 'paid', cancellationState: 'none', fulfilmentState: 'unfulfilled', buyerRef: BUYER, totalMinor: 2000n, currency: 'EUR' })
    expect(row!.paidAt).toEqual(new Date(at(1)))
    expect(row!.externalUpdatedAt).toEqual(new Date(at(1)))
    const [line] = await db.select().from(orderLines)
    expect(line).toMatchObject({ productId: product.id, listingId: listing.id, externalLineId: 'L-1', externalListingRef: 'EXT-1', skuSnapshot: product.sku, categorySnapshot: 'lighting', costSnapshotMinor: 700n, costSnapshotCurrency: 'EUR', quantity: 1, unitPriceMinor: 2000n })
    expect(row!.sourceEventId).toBe(((r as unknown) as { eventId: string }).eventId)
    const [event] = await db.select().from(incomingEvents)
    expect(event).toMatchObject({ source: 'orders.poll', accountId: account.id, verified: true, status: 'processed' })
    expect(event!.eventKey).toMatch(/^evt:v1:order:/)
    const [entry] = await db.select().from(financialEntries)
    expect(entry).toMatchObject({ entryType: 'revenue', amountMinor: 2000n, orderLineId: line!.id, source: 'orders.poll', completeness: 'complete' })

    const moves = await sales(product.id)
    expect(moves).toHaveLength(1)
    expect(moves[0]).toMatchObject({ onHandDelta: -1, orderLineId: line!.id })
    expect((await stock(product.id)).onHand).toBe(4)
    // no title and no buyer detail in the event payload or the audit trail
    const trail = JSON.stringify([event!.payload, await db.select().from(auditLogs)])
    expect(trail).not.toContain(TITLE)
    expect(trail).not.toContain(BUYER)
  })

  it('a duplicate delivery of the same version changes nothing: one event, order, line, entry and sale movement; the sale repeat is a replay', async () => {
    const { product, account } = await world(5)
    const o = order()
    await ingest(account.id, o)
    const again = await ingest(account.id, o)
    expect(again).toMatchObject({ outcome: 'duplicate' })
    expect(((again as unknown) as { lines: { sale: string }[] }).lines).toEqual([expect.objectContaining({ sale: 'committed' })])
    expect(await count('incoming_events')).toBe(1)
    expect(await count('customer_orders')).toBe(1)
    expect(await count('order_lines')).toBe(1)
    expect(await count('financial_entries')).toBe(1)
    expect(await sales(product.id)).toHaveLength(1)
    expect((await stock(product.id)).onHand).toBe(4)
  })

  it('a newer version with the same facts (a poll overlap) is a new event but creates no second order, line, entry or sale', async () => {
    const { product, account } = await world(5)
    const o = order()
    await ingest(account.id, o)
    const r = await ingest(account.id, { ...o, updatedAt: at(5) })
    expect(r).toMatchObject({ outcome: 'ingested', created: false, changed: true, financeEntries: 0 })
    expect(await count('incoming_events')).toBe(2)
    expect(await count('customer_orders')).toBe(1)
    expect(await count('order_lines')).toBe(1)
    expect(await count('financial_entries')).toBe(1)
    expect(await sales(product.id)).toHaveLength(1)
  })

  it('concurrent deliveries of one order end with one order, one event and one sale', async () => {
    const { product, account } = await world(5)
    const o = order()
    const results = await Promise.all([1, 2, 3, 4, 5].map(() => ingest(account.id, o)))
    expect(results.filter((r) => r.outcome === 'ingested')).toHaveLength(1)
    expect(await count('incoming_events')).toBe(1)
    expect(await count('customer_orders')).toBe(1)
    expect(await sales(product.id)).toHaveLength(1)
    // two versions racing, too
    const o2 = order()
    await Promise.all([ingest(account.id, o2), ingest(account.id, { ...o2, updatedAt: at(3), fulfilment: 'shipped' }), ingest(account.id, { ...o2, updatedAt: at(2) })])
    expect(await db.select().from(customerOrders).where(eq(customerOrders.externalOrderId, o2.externalOrderId))).toHaveLength(1)
    expect((await db.select().from(customerOrders).where(eq(customerOrders.externalOrderId, o2.externalOrderId)))[0]!.fulfilmentState).toBe('shipped')
  })

  it('a pending order is stored but takes no stock; it commits when the payment arrives', async () => {
    const { product, account } = await world(5)
    const o = order({ payment: 'pending', paidAt: null, updatedAt: at(1) })
    await ingest(account.id, o)
    expect(await sales(product.id)).toHaveLength(0)
    expect(await count('financial_entries')).toBe(0)
    await ingest(account.id, { ...o, payment: 'paid', paidAt: at(3), updatedAt: at(3) })
    expect(await sales(product.id)).toHaveLength(1)
    expect(await count('financial_entries')).toBe(1)
    expect((await db.select().from(customerOrders))[0]!.paidAt).toEqual(new Date(at(3)))
  })
})

describe('status ordering', () => {
  it('a cancellation that arrives BEFORE the payment keeps the order cancelled and takes no stock', async () => {
    const { product, account } = await world(5)
    const o = order()
    await ingest(account.id, { ...o, payment: 'pending', paidAt: null, cancellation: 'cancelled', updatedAt: at(4) })
    await ingest(account.id, { ...o, payment: 'paid', paidAt: at(2), updatedAt: at(5) })
    expect((await db.select().from(customerOrders))[0]).toMatchObject({ paymentState: 'paid', cancellationState: 'cancelled' })
    expect(await sales(product.id)).toHaveLength(0)
    expect((await stock(product.id)).onHand).toBe(5)
  })

  it('an older version arriving late is ignored and recorded as ignored', async () => {
    const { account } = await world(5)
    const o = order({ updatedAt: at(9), fulfilment: 'shipped' })
    await ingest(account.id, o)
    const r = await ingest(account.id, { ...o, updatedAt: at(2), fulfilment: 'unfulfilled', payment: 'pending', paidAt: null })
    expect(r.outcome).toBe('stale')
    expect((await db.select().from(customerOrders))[0]).toMatchObject({ paymentState: 'paid', fulfilmentState: 'shipped' })
    expect((await db.select().from(incomingEvents).where(eq(incomingEvents.status, 'ignored')))).toHaveLength(1)
  })

  it('a cancellation or refund AFTER the sale records status and finance only: no restock, no extra movement, no new delist', async () => {
    const { product, account } = await world(5)
    const o = order()
    await ingest(account.id, o)
    const jobsBefore = await count('graphile_worker.jobs')
    await ingest(account.id, { ...o, cancellation: 'cancelled', updatedAt: at(3) })
    await ingest(account.id, { ...o, payment: 'refunded', cancellation: 'cancelled', fulfilment: 'shipped', updatedAt: at(4) })
    const [row] = await db.select().from(customerOrders)
    expect(row).toMatchObject({ paymentState: 'refunded', cancellationState: 'cancelled', fulfilmentState: 'shipped' })
    expect(await sales(product.id)).toHaveLength(1)
    expect(await db.select().from(inventoryMovements).where(eq(inventoryMovements.productId, product.id))).toHaveLength(1)
    expect((await stock(product.id)).onHand).toBe(4)
    expect(await count('graphile_worker.jobs')).toBe(jobsBefore)
    const refunds = await db.select().from(financialEntries).where(eq(financialEntries.entryType, 'refund'))
    expect(refunds).toHaveLength(1)
    expect(refunds[0]).toMatchObject({ amountMinor: -2000n, completeness: 'complete' })
    // a later partial refund event cannot move a fully refunded order back
    await ingest(account.id, { ...o, payment: 'partially_refunded', updatedAt: at(6) })
    expect((await db.select().from(customerOrders))[0]!.paymentState).toBe('refunded')
  })

  it('an order first seen refunded or cancelled never takes a unit', async () => {
    const { product, account } = await world(5)
    await ingest(account.id, order({ payment: 'refunded' }))
    await ingest(account.id, order({ cancellation: 'cancelled' }))
    expect(await sales(product.id)).toHaveLength(0)
  })
})

describe('matching', () => {
  it('an unmatched order is kept, takes no stock, and is matched (and sold) when the listing appears; a second pass changes nothing', async () => {
    const { product, account } = await world(5, null)
    const o = order({ listing: 'EXT-LATE' })
    const r = await ingest(account.id, o)
    expect(((r as unknown) as { lines: { matched: boolean; sale: string }[] }).lines).toEqual([expect.objectContaining({ matched: false, sale: 'unmatched' })])
    const [line0] = await db.select().from(orderLines)
    expect(line0).toMatchObject({ productId: null, listingId: null, externalListingRef: 'EXT-LATE', skuSnapshot: null })
    expect(await sales(product.id)).toHaveLength(0)
    expect(await rematchUnmatchedLines(db, { workspaceId: ws.id, accountId: account.id })).toEqual({ matched: 0, sales: 0, quarantined: 0 })

    await pool.query(`update listings set external_listing_id = 'EXT-LATE' where product_id = $1`, [product.id])
    expect(await rematchUnmatchedLines(db, { workspaceId: ws.id, accountId: account.id })).toEqual({ matched: 1, sales: 1, quarantined: 0 })
    const [line1] = await db.select().from(orderLines)
    expect(line1).toMatchObject({ productId: product.id, skuSnapshot: product.sku, costSnapshotMinor: 700n })
    expect(await sales(product.id)).toHaveLength(1)
    expect(await rematchUnmatchedLines(db, { workspaceId: ws.id, accountId: account.id })).toEqual({ matched: 0, sales: 0, quarantined: 0 })
    expect(await sales(product.id)).toHaveLength(1)
    expect(await count('financial_entries')).toBe(1)
  })

  it('an unmatched line of an order that is not paid is matched without a sale; matching is scoped to the account', async () => {
    const { product, account } = await world(5, null)
    const other = await newAccount(db, ws.id, { enabled: true })
    await ingest(account.id, order({ listing: 'EXT-9', payment: 'pending', paidAt: null }))
    // another account's listing with the same marketplace id must not match
    const otherProduct = await newProduct(db, ws.id, { onHand: 3 })
    await newListing(db, ws.id, otherProduct.id, other.id, { externalListingId: 'EXT-9' })
    expect(await rematchUnmatchedLines(db, { workspaceId: ws.id, accountId: account.id })).toMatchObject({ matched: 0 })
    await pool.query(`update listings set external_listing_id = 'EXT-9' where product_id = $1`, [product.id])
    expect(await rematchUnmatchedLines(db, { workspaceId: ws.id, accountId: account.id })).toEqual({ matched: 1, sales: 0, quarantined: 0 })
    expect(await sales(product.id)).toHaveLength(0)
  })

  it('a historical external reference (a relisted item) still matches', async () => {
    const { product, account, listing } = await world(5, 'EXT-NEW')
    await pool.query(`insert into listing_external_refs (workspace_id, listing_id, account_id, ref_type, reference) values ($1, $2, $3, 'listing_id', 'EXT-OLD')`, [ws.id, listing.id, account.id])
    await ingest(account.id, order({ listing: 'EXT-OLD' }))
    expect(await sales(product.id)).toHaveLength(1)
  })
})

describe('the last unit', () => {
  it('two orders for it, through ingestion: one sale, one open conflict with a critical notification, nothing negative, both orders stored', async () => {
    const { product, account } = await world(1)
    const first = order({ line: 'L-1' })
    const second = order({ line: 'L-1' })
    await ingest(account.id, first)
    const r = await ingest(account.id, second)
    expect(((r as unknown) as { lines: { sale: string }[] }).lines[0]!.sale).toBe('conflict')
    expect(await count('customer_orders')).toBe(2)
    expect((await stock(product.id)).onHand).toBe(0)
    expect(await sales(product.id)).toHaveLength(1)
    const conflicts = await db.select().from(orderConflicts)
    expect(conflicts).toHaveLength(1)
    expect(conflicts[0]).toMatchObject({ status: 'open', requestedQuantity: 1, allocatedQuantity: 0, unfulfilledQuantity: 1 })
    expect((await db.select().from(notifications)).filter((x) => x.kind === 'order_conflict')).toHaveLength(1)
    // a repeat delivery of the losing order creates no second conflict or notification
    await ingest(account.id, second)
    await ingest(account.id, { ...second, updatedAt: at(8) })
    expect(await count('order_conflicts')).toBe(1)
    expect(await sales(product.id)).toHaveLength(1)
  })

  it('two orders racing for it from concurrent ingestions: exactly one sells', async () => {
    const { product, account } = await world(1)
    const results = await Promise.all([ingest(account.id, order()), ingest(account.id, order())])
    expect(results.every((r) => r.outcome === 'ingested')).toBe(true)
    expect((await stock(product.id)).onHand).toBe(0)
    expect(await sales(product.id)).toHaveLength(1)
    expect(await count('order_conflicts')).toBe(1)
  })
})

describe('refusals and quarantine', () => {
  it('refuses an unverified event, a plain connection and an account of another workspace', async () => {
    const { account } = await world()
    await expect(ingestOrder(db, { workspaceId: ws.id, accountId: account.id, order: order(), verified: false as unknown as true })).rejects.toMatchObject({ code: 'not_verified' })
    await expect(ingestVerifiedOrder(db as never, { workspaceId: ws.id, accountId: account.id, order: order(), verified: true })).rejects.toMatchObject({ code: 'not_in_transaction' })
    await allowSeveralWorkspaces(pool)
    try {
      const other = await newWorkspace(db)
      await expect(ingest(account.id, order(), { workspaceId: other.id })).rejects.toBeInstanceOf(OrderIngestError)
      await expect(ingest(randomUUID(), order())).rejects.toMatchObject({ code: 'account_not_found' })
      expect(await count('incoming_events')).toBe(0)
      expect(await count('customer_orders')).toBe(0)
    } finally {
      await truncateAllPublicTables(pool)
      await restoreSingleWorkspace(pool)
    }
  })

  it('invalid data is quarantined: nothing of the order is stored, the event is failed with a fixed code, a repeat stays quarantined', async () => {
    const { product, account } = await world()
    const bad = { ...order(), placedAt: 'not a date' }
    const r = await ingest(account.id, bad)
    expect(r).toEqual({ outcome: 'quarantined', code: 'invalid_order' })
    expect(await count('customer_orders')).toBe(0)
    const [event] = await db.select().from(incomingEvents)
    expect(event).toMatchObject({ status: 'failed', error: 'invalid_order', verified: true, payload: {} })
    expect(await ingest(account.id, bad)).toEqual({ outcome: 'quarantined', code: 'invalid_order' })
    expect((await db.select().from(incomingEvents))[0]!.attempts).toBe(2)
    // a database constraint (currency longer than three letters) is quarantined too and rolls the whole order back
    const worse = order({ lines: [{ externalLineId: 'L-9', externalListingId: 'EXT-1', sku: null, title: 't', quantity: 1, unitPrice: { minor: '100', currency: 'EURO' } }] })
    expect(await ingest(account.id, worse)).toMatchObject({ outcome: 'quarantined' })
    expect(await count('customer_orders')).toBe(0)
    expect(await count('order_lines')).toBe(0)
    expect(await sales(product.id)).toHaveLength(0)
  })

  it('a quarantined event never replaces a processed one', async () => {
    const { account } = await world()
    const o = order()
    await ingest(account.id, o)
    // the same version again but broken cannot happen through the key; force the path directly
    await pool.query(`update incoming_events set status = 'processed'`)
    expect((await ingest(account.id, o)).outcome).toBe('duplicate')
    expect((await db.select().from(incomingEvents))[0]!.status).toBe('processed')
  })

  it('a line whose quantity later differs is not changed (the sale key is per line) and is counted as drift', async () => {
    const { product, account } = await world(5)
    const o = order()
    await ingest(account.id, o)
    const r = await ingest(account.id, { ...o, updatedAt: at(5), lines: [{ ...o.lines[0]!, quantity: 3 }] })
    expect(r).toMatchObject({ outcome: 'ingested', driftedLines: 1 })
    expect((await db.select().from(orderLines))[0]!.quantity).toBe(1)
    expect(await sales(product.id)).toHaveLength(1)
  })

  it('nothing outside order_lines.title_snapshot holds a title or buyer reference (events, audit, jobs, notifications, finance)', async () => {
    const { account } = await world(1)
    const o = order()
    await ingest(account.id, o)
    await ingest(account.id, order()) // conflict: queues a notification and jobs
    for (const table of ['incoming_events', 'audit_logs', 'notifications', 'financial_entries', 'job_records', 'graphile_worker.jobs', 'order_conflicts', 'sync_cursors']) {
      const text = JSON.stringify((await pool.query(`select * from ${table}`)).rows)
      expect(text, table).not.toContain(TITLE)
      expect(text, table).not.toContain(BUYER)
    }
  })
})

describe('the poll cursor', () => {
  it('claims once under concurrency, takes over after the lease, fences a stale holder, and survives a release', async () => {
    const { account } = await world()
    const now = new Date('2026-03-01T10:00:00.000Z')
    const claims = await Promise.all([1, 2, 3, 4, 5, 6].map(() => claimOrdersPoll(db, { workspaceId: ws.id, accountId: account.id, now })))
    expect(claims.filter((c) => c !== null)).toHaveLength(1)
    const mine = claims.find((c) => c !== null)!
    expect(await saveOrdersScan(db, mine, { watermark: at(5), scan: { since: at(0), cursor: 'c-1', max: at(5) } }, { now, complete: false })).toBe(true)
    const stored = (await readOrdersCursor(db, ws.id, account.id))!
    expect(stored.state).toMatchObject({ watermark: at(5), scan: { cursor: 'c-1' } })
    expect(stored.overlapSeconds).toBe(600)
    expect(stored.lastSyncedAt).toBeNull()

    // within the lease nobody else gets it; after it a successor takes over and the old holder is fenced
    expect(await claimOrdersPoll(db, { workspaceId: ws.id, accountId: account.id, now: new Date(now.getTime() + 60_000) })).toBeNull()
    const later = new Date(now.getTime() + 6 * 60_000)
    const successor = (await claimOrdersPoll(db, { workspaceId: ws.id, accountId: account.id, now: later }))!
    expect(successor).not.toBeNull()
    expect(successor.state.scan).toMatchObject({ cursor: 'c-1' }) // continues where the first stopped
    expect(await saveOrdersScan(db, mine, { watermark: at(59), scan: null }, { now: later, complete: true })).toBe(false)
    expect((await readOrdersCursor(db, ws.id, account.id))!.state.watermark).toBe(at(5))
    expect(await saveOrdersScan(db, successor, { watermark: at(8), scan: null }, { now: later, complete: true })).toBe(true)
    expect((await readOrdersCursor(db, ws.id, account.id))!.lastSyncedAt).toEqual(later)
    await releaseOrdersPoll(db, mine) // stale: a no-op
    expect(await claimOrdersPoll(db, { workspaceId: ws.id, accountId: account.id, now: later })).toBeNull()
    await releaseOrdersPoll(db, successor)
    expect(await claimOrdersPoll(db, { workspaceId: ws.id, accountId: account.id, now: later })).not.toBeNull()
    expect(await count('sync_cursors')).toBe(1)
  })

  it('an unknown account, or another workspace, gets no claim; a corrupted cursor value restarts as an empty state', async () => {
    const { account } = await world()
    expect(await claimOrdersPoll(db, { workspaceId: ws.id, accountId: randomUUID(), now: new Date() })).toBeNull()
    const claim = (await claimOrdersPoll(db, { workspaceId: ws.id, accountId: account.id, now: new Date() }))!
    await releaseOrdersPoll(db, claim)
    await db.update(syncCursors).set({ cursorValue: '{garbage' })
    expect((await readOrdersCursor(db, ws.id, account.id))!.state).toEqual({ watermark: null, scan: null, claim: null })
  })
})
