// Sales screen layer (task S05) on real PostgreSQL: reads (list, detail, conflicts), the manual sale (preview equals effect, idempotency, the last-unit race),
// append-only finance corrections, the explicit restock and conflict resolution. Several pool connections give real concurrency.
import { randomUUID } from 'node:crypto'
import { and, eq } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import {
  SalesError, confirmRestock, getConflictDetail, getSaleDetailRow, listConflictRows, listSaleRows, listAccountSummaries, previewManualSale, previewRestock, readRunStatuses, recordFinanceAdjustment,
  recordManualSale, resolveConflict, runCommitSale, type ManualSaleResult,
} from '../src/index.ts'
import { auditLogs, financialEntries, inventoryMovements, marketplaceAccounts, orderConflicts, orderLines, products } from '../src/schema/index.ts'
import { truncateAllPublicTables, truncateGraphileTables } from '../src/testing.ts'
import { allowSeveralWorkspaces, newAccount, newLine, newListing, newOrder, newProduct, newUser, newWorkspace, openDb, restoreSingleWorkspace } from './helpers.ts'

const { db, pool } = openDb(undefined, 20)
let ws: Awaited<ReturnType<typeof newWorkspace>>
let userId: string

beforeAll(async () => { await restoreSingleWorkspace(pool) })
afterAll(async () => {
  await truncateAllPublicTables(pool)
  await restoreSingleWorkspace(pool)
  await pool.end()
})
beforeEach(async () => {
  await truncateAllPublicTables(pool)
  await truncateGraphileTables(pool)
  await restoreSingleWorkspace(pool)
  ws = await newWorkspace(db)
  userId = (await newUser(db)).id
})

const live = (n: number) => ({ observedState: 'active', desiredState: 'active', externalListingId: `EXT-${n}`, externalOfferId: `OFF-${n}`, remoteRevision: 'r1' }) as const
const key = () => randomUUID()
const NOTE = 'Sold at the Saturday market'

async function world(opts: { stock?: number; accounts?: number } = {}) {
  const product = await newProduct(db, ws.id, { title: 'Secret brass lamp', onHand: opts.stock ?? 1, status: 'LISTED', sku: `P-${randomUUID().slice(0, 6)}` })
  const accts = []
  const lst = []
  for (let i = 0; i < (opts.accounts ?? 2); i++) {
    const account = await newAccount(db, ws.id, { enabled: true, displayName: `Shop ${i}` })
    accts.push(account)
    lst.push(await newListing(db, ws.id, product.id, account.id, live(i)))
  }
  return { product, accts, lst }
}
const manual = (productId: string, over: Partial<Parameters<typeof recordManualSale>[1]> = {}) =>
  recordManualSale(db, { workspaceId: ws.id, userId, productRef: { productId }, quantity: 1, unitPriceMinor: 2500n, currency: 'EUR', soldAt: new Date('2026-05-01T10:00:00Z'), source: 'in_person', reason: NOTE, clientKey: key(), ...over })
const count = async (table: string) => (await pool.query(`select count(*)::int as n from ${table}`)).rows[0].n as number
const prod = async (id: string) => (await db.select().from(products).where(eq(products.id, id)))[0]!
const code = async (p: Promise<unknown>) => (await p.then(() => null, (e: unknown) => (e instanceof SalesError ? e.code : `other:${String(e)}`)))
const committed = (r: ManualSaleResult) => { expect(r.sale.status).toBe('committed'); return r }

describe('manual sale', () => {
  it('previews exactly what recording does: stock, status, the withdrawn listings and their decisions', async () => {
    const { product, lst } = await world({ stock: 1, accounts: 3 })
    const preview = await previewManualSale(db, { workspaceId: ws.id, productRef: { sku: product.sku }, quantity: 1, unitPriceMinor: 2500n, currency: 'EUR', soldAt: new Date('2026-05-01T10:00:00Z'), source: 'in_person', reason: NOTE })
    expect(preview.stock).toMatchObject({ outcome: 'committed', allocated: 1, unfulfilled: 0, becomesSold: true, after: { onHand: 0 } })
    expect(preview.totalMinor).toBe(2500n)
    expect(preview.delists.map((d) => [d.listingId, d.decision]).sort()).toEqual(lst.map((l) => [l.id, 'would_queue']).sort())
    expect(await count('inventory_movements')).toBe(0) // preview wrote nothing
    expect(await count('customer_orders')).toBe(0)
    expect(await count('marketplace_accounts')).toBe(3)

    const done = committed(await manual(product.id))
    const sale = done.sale as Extract<ManualSaleResult['sale'], { status: 'committed' }>
    expect(sale.becameSold).toBe(true)
    expect(sale.delists.map((d) => [d.listingId, d.decision]).sort()).toEqual(preview.delists.map((d) => [d.listingId, 'queued']).sort())
    expect((await prod(product.id)).status).toBe('SOLD')
  })

  it('previews a partial sale: nothing exhausted, quantity updates for the live listings, no delists', async () => {
    const { product, lst } = await world({ stock: 3, accounts: 2 })
    const preview = await previewManualSale(db, { workspaceId: ws.id, productRef: { productId: product.id }, quantity: 1, unitPriceMinor: 100n, currency: 'EUR', soldAt: new Date(), source: 'direct', reason: NOTE })
    expect(preview.delists).toEqual([])
    expect(preview.quantityUpdates.map((q) => [q.listingId, q.desiredQuantity]).sort()).toEqual(lst.map((l) => [l.id, 2]).sort())
    const r = committed(await manual(product.id, { unitPriceMinor: 100n }))
    expect((r.sale as { quantitySynced: number }).quantitySynced).toBe(2)
  })

  it('stores the order on the never-enabled manual account with revenue, an audit event with the reason, and hides the account from account and reconciliation lists', async () => {
    const { product } = await world({ stock: 2, accounts: 1 })
    const r = await manual(product.id, { quantity: 2, unitPriceMinor: 1999n })
    const [acct] = await db.select().from(marketplaceAccounts).where(and(eq(marketplaceAccounts.workspaceId, ws.id), eq(marketplaceAccounts.providerKey, 'manual')))
    expect(acct).toMatchObject({ enabled: false, credentialRef: null, displayName: 'Manual sales' })
    const [line] = await db.select().from(orderLines).where(eq(orderLines.id, r.orderLineId))
    expect(line).toMatchObject({ quantity: 2, unitPriceMinor: 1999n, currency: 'EUR', productId: product.id, skuSnapshot: product.sku })
    const entries = await db.select().from(financialEntries).where(eq(financialEntries.orderLineId, r.orderLineId))
    expect(entries.map((e) => [e.entryType, e.amountMinor, e.source, e.completeness])).toEqual([['revenue', 3998n, 'manual', 'complete']])
    const [audit] = await db.select().from(auditLogs).where(and(eq(auditLogs.action, 'sale.manual_recorded'), eq(auditLogs.targetId, r.orderLineId)))
    expect(audit).toMatchObject({ actorType: 'user', actorUserId: userId, correlationId: r.orderLineId })
    expect(JSON.stringify(audit!.change)).toContain(NOTE)
    expect((await listAccountSummaries(db, ws.id)).map((a) => a.providerKey)).toEqual(['mock'])
    expect((await readRunStatuses(db, ws.id)).map((a) => a.accountId)).not.toContain(acct!.id)
  })

  it('is idempotent by key: a repeat writes nothing; the same key with another request is a mismatch', async () => {
    const { product } = await world({ stock: 5, accounts: 2 })
    const k = key()
    const first = await manual(product.id, { clientKey: k })
    const movements = await count('inventory_movements')
    const audits = await count('audit_logs')
    const jobs = await count('operation_intents')
    const again = await manual(product.id, { clientKey: k })
    expect(again).toMatchObject({ replayed: true, orderId: first.orderId, orderLineId: first.orderLineId })
    expect([await count('inventory_movements'), await count('audit_logs'), await count('operation_intents'), await count('customer_orders')]).toEqual([movements, audits, jobs, 1])
    expect((await prod(product.id)).onHand).toBe(4)
    expect(await code(manual(product.id, { clientKey: k, quantity: 2 }))).toBe('idempotency_mismatch')
    expect(await code(manual(product.id, { clientKey: k, unitPriceMinor: 1n }))).toBe('idempotency_mismatch')
    expect((await prod(product.id)).onHand).toBe(4)
  })

  it('a concurrent double submit of one key records ONE sale', async () => {
    const { product } = await world({ stock: 5, accounts: 1 })
    const k = key()
    const results = await Promise.all([manual(product.id, { clientKey: k }), manual(product.id, { clientKey: k }), manual(product.id, { clientKey: k })])
    expect(results.filter((r) => !r.replayed)).toHaveLength(1)
    expect(new Set(results.map((r) => r.orderLineId)).size).toBe(1)
    expect((await prod(product.id)).onHand).toBe(4)
    expect(await count('customer_orders')).toBe(1)
  })

  it('two manual sales of the last unit: one sells, one becomes an open conflict, stock never negative, one critical notification', async () => {
    const { product } = await world({ stock: 1, accounts: 2 })
    const results = await Promise.all([manual(product.id), manual(product.id), manual(product.id)])
    expect(results.filter((r) => r.sale.status === 'committed')).toHaveLength(1)
    const conflicts = results.filter((r) => r.sale.status === 'conflict')
    expect(conflicts).toHaveLength(2)
    const p = await prod(product.id)
    expect(p).toMatchObject({ onHand: 0, status: 'SOLD' })
    expect(await count('order_conflicts')).toBe(2)
    expect((await pool.query(`select count(*)::int n from notifications where kind = 'order_conflict'`)).rows[0].n).toBe(2)
    const sold = await db.select().from(inventoryMovements).where(eq(inventoryMovements.reason, 'sale'))
    expect(sold).toHaveLength(1)
    // the conflict says what happened to the preview
    const preview = await previewManualSale(db, { workspaceId: ws.id, productRef: { productId: product.id }, quantity: 1, unitPriceMinor: 1n, currency: 'EUR', soldAt: new Date(), source: 'direct', reason: NOTE })
    expect(preview.stock).toMatchObject({ outcome: 'conflict', allocated: 0 })
  })

  it('refuses invalid input, an archived or unknown product and a product of another workspace', async () => {
    const { product } = await world({ stock: 1, accounts: 0 })
    expect(await code(manual(product.id, { quantity: 0 }))).toBe('invalid_input')
    expect(await code(manual(product.id, { currency: 'XXX' }))).toBe('invalid_input')
    expect(await code(manual(product.id, { reason: 'x' }))).toBe('invalid_input')
    expect(await code(manual(product.id, { clientKey: 'short' }))).toBe('invalid_input')
    expect(await code(manual(randomUUID()))).toBe('not_found')
    expect(await code(manual('nope'))).toBe('not_found')
    expect(await code(recordManualSale(db, { workspaceId: ws.id, userId, productRef: { sku: 'MISSING' }, quantity: 1, unitPriceMinor: 1n, currency: 'EUR', soldAt: new Date(), source: 'direct', reason: NOTE, clientKey: key() }))).toBe('not_found')
    await db.update(products).set({ archivedAt: new Date() }).where(eq(products.id, product.id))
    expect(await code(manual(product.id))).toBe('product_archived')
    expect(await count('customer_orders')).toBe(0)

    await allowSeveralWorkspaces(pool)
    const other = await newWorkspace(db)
    const foreign = await newProduct(db, other.id, { onHand: 1 })
    expect(await code(manual(foreign.id))).toBe('not_found')
    expect(await code(previewManualSale(db, { workspaceId: ws.id, productRef: { productId: foreign.id }, quantity: 1, unitPriceMinor: 1n, currency: 'EUR', soldAt: new Date(), source: 'direct', reason: NOTE }))).toBe('not_found')
    expect((await prod(foreign.id)).onHand).toBe(1)
  })
})

describe('finance corrections', () => {
  async function sold() {
    const w = await world({ stock: 3, accounts: 1 })
    const r = await manual(w.product.id, { quantity: 2, unitPriceMinor: 1000n })
    return { ...w, ...r }
  }
  const adjust = (lineId: string, over: Partial<Parameters<typeof recordFinanceAdjustment>[1]> = {}) =>
    recordFinanceAdjustment(db, { workspaceId: ws.id, userId, orderLineId: lineId, kind: 'fee', amountMinor: -120n, currency: 'EUR', effectiveAt: new Date('2026-05-02T00:00:00Z'), reason: 'Platform fee from the statement', clientKey: key(), ...over })

  it('appends one entry with the reason in the audit event; stock, order and past entries do not change', async () => {
    const s = await sold()
    const before = { stock: (await prod(s.product.id)).onHand, movements: await count('inventory_movements'), entries: await db.select().from(financialEntries) }
    const r = await adjust(s.orderLineId)
    expect(r).toMatchObject({ replayed: false, entry: { entryType: 'fee', amountMinor: -120n, currency: 'EUR', source: 'manual', completeness: 'complete' } })
    const after = await db.select().from(financialEntries)
    expect(after).toHaveLength(before.entries.length + 1)
    for (const e of before.entries) expect(after.find((a) => a.id === e.id)).toEqual(e)
    expect([(await prod(s.product.id)).onHand, await count('inventory_movements')]).toEqual([before.stock, before.movements])
    const [audit] = await db.select().from(auditLogs).where(eq(auditLogs.action, 'finance.adjustment_recorded'))
    expect(audit).toMatchObject({ actorType: 'user', actorUserId: userId, targetType: 'order_line', targetId: s.orderLineId })
    expect(audit!.change).toMatchObject({ entryId: r.entry.id, reason: 'Platform fee from the statement' })
    const detail = await getSaleDetailRow(db, ws.id, s.orderLineId)
    expect(detail!.finance.find((f) => f.id === r.entry.id)).toMatchObject({ reason: 'Platform fee from the statement', scope: 'line' })
    expect(detail!.row.fees).toEqual({ status: 'known', amountMinor: -120n, currency: 'EUR' })
  })

  it('refuses zero, a positive fee or refund, a foreign currency, a blank reason and a line of another workspace; no row is written', async () => {
    const s = await sold()
    const entries = await count('financial_entries')
    expect(await code(adjust(s.orderLineId, { amountMinor: 0n }))).toBe('zero_amount')
    expect(await code(adjust(s.orderLineId, { amountMinor: 5n }))).toBe('sign_not_allowed')
    expect(await code(adjust(s.orderLineId, { kind: 'refund', amountMinor: 5n }))).toBe('sign_not_allowed')
    expect(await code(adjust(s.orderLineId, { currency: 'USD' }))).toBe('currency_mismatch')
    expect(await code(adjust(s.orderLineId, { reason: ' ' }))).toBe('invalid_input')
    expect(await code(adjust(randomUUID()))).toBe('not_found')
    await allowSeveralWorkspaces(pool)
    const other = await newWorkspace(db)
    expect(await code(recordFinanceAdjustment(db, { workspaceId: other.id, userId, orderLineId: s.orderLineId, kind: 'fee', amountMinor: -1n, currency: 'EUR', effectiveAt: new Date(), reason: NOTE, clientKey: key() }))).toBe('not_found')
    expect(await count('financial_entries')).toBe(entries)
    expect(await adjust(s.orderLineId, { kind: 'adjustment', amountMinor: 50n })).toMatchObject({ replayed: false }) // a positive correction is an adjustment
  })

  it('is idempotent by key and refuses the key for another request', async () => {
    const s = await sold()
    const k = key()
    const first = await adjust(s.orderLineId, { clientKey: k })
    const again = await adjust(s.orderLineId, { clientKey: k })
    expect(again).toMatchObject({ replayed: true, entry: { id: first.entry.id } })
    expect(await code(adjust(s.orderLineId, { clientKey: k, amountMinor: -1n }))).toBe('idempotency_mismatch')
    expect(await code(adjust(s.orderLineId, { clientKey: k, kind: 'shipping' }))).toBe('idempotency_mismatch')
    const entries = await db.select().from(financialEntries).where(eq(financialEntries.entryType, 'fee'))
    expect(entries).toHaveLength(1)
    const concurrent = key()
    const both = await Promise.all([adjust(s.orderLineId, { clientKey: concurrent }), adjust(s.orderLineId, { clientKey: concurrent })])
    expect(both.filter((b) => !b.replayed)).toHaveLength(1)
  })

  it('a refund correction is a finance event only: the order stays paid and nothing is restocked', async () => {
    const s = await sold()
    await adjust(s.orderLineId, { kind: 'refund', amountMinor: -2000n, reason: 'Buyer refunded in full' })
    const detail = await getSaleDetailRow(db, ws.id, s.orderLineId)
    expect(detail!.row).toMatchObject({ paymentState: 'paid', cancellationState: 'none', refunds: { status: 'known', amountMinor: -2000n }, units: { sold: 2, restocked: 0, restockable: 2 } })
    expect((await prod(s.product.id)).onHand).toBe(1)
  })
})

describe('restock', () => {
  async function soldAndSettled(over: { liveListing?: boolean } = {}) {
    const w = await world({ stock: 3, accounts: 1 })
    const r = await manual(w.product.id, { quantity: 3 })
    // the delist settled: the other channel is inactive now (unless the test wants a live one)
    if (!over.liveListing) await pool.query(`update listings set observed_state = 'inactive', desired_state = 'inactive', operation_state = 'idle'`)
    return { ...w, ...r }
  }
  const restock = (lineId: string, over: Partial<Parameters<typeof confirmRestock>[1]> = {}) =>
    confirmRestock(db, { workspaceId: ws.id, userId, orderLineId: lineId, reason: 'cancellation', quantity: 1, restockApproved: true, note: 'Buyer cancelled, item is back', clientKey: key(), ...over })

  it('previews bounds and status, then restocks within sold minus restocked; SOLD becomes UNLISTED, never republished', async () => {
    const s = await soldAndSettled()
    expect((await prod(s.product.id)).status).toBe('SOLD')
    const preview = await previewRestock(db, { workspaceId: ws.id, orderLineId: s.orderLineId, quantity: 2 })
    expect(preview).toMatchObject({ sold: 3, restocked: 0, maxQuantity: 3, plan: { ok: true }, onHandAfter: 2, statusAfter: 'UNLISTED', statusHeldBack: null, liveListings: 0 })
    const intents = await count('operation_intents')
    const first = await restock(s.orderLineId, { quantity: 2 })
    expect(first).toMatchObject({ status: 'restocked', replayed: false, statusChanged: true, republishRequiresApproval: true, product: { onHand: 2, status: 'UNLISTED' } })
    expect(await count('operation_intents')).toBe(intents) // nothing queued: no republish, no delist
    expect((await pool.query(`select count(*)::int n from graphile_worker.jobs where task_identifier = 'listing.publish'`)).rows[0].n).toBe(0)
    const [l] = await pool.query(`select desired_state from listings`).then((r) => r.rows)
    expect(l.desired_state).toBe('inactive')
    // bounds: 1 left
    expect(await restock(s.orderLineId, { quantity: 2 })).toMatchObject({ status: 'refused', code: 'exceeds_restockable', maxQuantity: 1 })
    expect(await restock(s.orderLineId, { quantity: 1, reason: 'return_restock' })).toMatchObject({ status: 'restocked', product: { onHand: 3, status: 'UNLISTED' }, statusChanged: false })
    expect(await restock(s.orderLineId, { quantity: 1 })).toMatchObject({ status: 'refused', code: 'nothing_to_restock', maxQuantity: 0 })
    expect((await prod(s.product.id)).onHand).toBe(3)
  })

  it('needs explicit approval, a reason and a key; audits the user with the note; a repeat is a replay and a changed repeat a mismatch', async () => {
    const s = await soldAndSettled()
    const before = (await prod(s.product.id)).onHand
    expect(await restock(s.orderLineId, { restockApproved: false })).toMatchObject({ status: 'refused', code: 'restock_not_approved', maxQuantity: 3 })
    expect(await restock(s.orderLineId, { restockApproved: 'yes' as never })).toMatchObject({ status: 'refused', code: 'restock_not_approved' })
    expect(await code(restock(s.orderLineId, { note: '' }))).toBe('invalid_input')
    expect(await code(restock(s.orderLineId, { quantity: 0 }))).toBe('invalid_input')
    expect(await code(restock(s.orderLineId, { clientKey: 'x' }))).toBe('invalid_input')
    expect((await prod(s.product.id)).onHand).toBe(before)
    const k = key()
    const first = await restock(s.orderLineId, { clientKey: k })
    const audits = await count('audit_logs')
    expect(await restock(s.orderLineId, { clientKey: k })).toMatchObject({ status: 'restocked', replayed: true, movementId: (first as { movementId: string }).movementId })
    expect(await count('audit_logs')).toBe(audits)
    expect((await prod(s.product.id)).onHand).toBe(before + 1)
    expect(await code(restock(s.orderLineId, { clientKey: k, quantity: 2 }))).toBe('idempotency_mismatch')
    const [a] = await db.select().from(auditLogs).where(eq(auditLogs.action, 'stock.restocked'))
    expect(a).toMatchObject({ actorType: 'user', actorUserId: userId })
    expect(a!.change).toMatchObject({ note: 'Buyer cancelled, item is back', quantity: 1 })
  })

  it('keeps SOLD while a listing still looks live (remote state not verified) and says so', async () => {
    const s = await soldAndSettled({ liveListing: true })
    const preview = await previewRestock(db, { workspaceId: ws.id, orderLineId: s.orderLineId, quantity: 1 })
    expect(preview).toMatchObject({ statusAfter: 'SOLD', statusHeldBack: 'remote_state_not_verified' })
    const r = await restock(s.orderLineId)
    expect(r).toMatchObject({ status: 'restocked', statusChanged: false, statusHeldBack: 'remote_state_not_verified', product: { onHand: 1, status: 'SOLD' } })
  })

  it('refuses a line that sold nothing (a conflict with nothing allocated), an unmatched line and another workspace', async () => {
    const w = await world({ stock: 0, accounts: 0 })
    const r = await manual(w.product.id)
    expect(r.sale.status).toBe('conflict')
    expect(await restock(r.orderLineId)).toMatchObject({ status: 'refused', code: 'nothing_to_restock', maxQuantity: 0 })
    const account = await newAccount(db, ws.id)
    const order = await newOrder(db, ws.id, account.id)
    const line = await newLine(db, ws.id, order.id, null)
    expect(await restock(line.id)).toMatchObject({ status: 'refused', code: 'unmatched' })
    expect(await code(previewRestock(db, { workspaceId: ws.id, orderLineId: line.id, quantity: 1 }))).toBe('line_unmatched')
    await allowSeveralWorkspaces(pool)
    const other = await newWorkspace(db)
    expect(await code(confirmRestock(db, { workspaceId: other.id, userId, orderLineId: r.orderLineId, reason: 'cancellation', quantity: 1, restockApproved: true, note: NOTE, clientKey: key() }))).toBe('not_found')
    expect(await code(previewRestock(db, { workspaceId: other.id, orderLineId: r.orderLineId, quantity: 1 }))).toBe('not_found')
  })

  it('two concurrent restocks never exceed what was sold', async () => {
    const s = await soldAndSettled()
    const results = await Promise.all([2, 2, 2].map((q) => restock(s.orderLineId, { quantity: q })))
    expect(results.filter((r) => r.status === 'restocked')).toHaveLength(1)
    expect((await prod(s.product.id)).onHand).toBe(2)
  })
})

describe('conflict resolution', () => {
  async function conflict() {
    const w = await world({ stock: 1, accounts: 1 })
    await manual(w.product.id)
    const second = await manual(w.product.id)
    expect(second.sale.status).toBe('conflict')
    const [c] = await db.select().from(orderConflicts)
    return { ...w, conflict: c!, second }
  }
  const resolve = (id: string, over: Partial<Parameters<typeof resolveConflict>[1]> = {}) =>
    resolveConflict(db, { workspaceId: ws.id, userId, conflictId: id, expectedVersion: 1, kind: 'fulfilled_first', note: 'Sent the first order, apologised to the second buyer', ...over })

  it('closes open -> resolved with the kind and note, audited; stock, orders and finance are untouched', async () => {
    const c = await conflict()
    const before = { stock: await prod(c.product.id), movements: await count('inventory_movements'), orders: await count('customer_orders'), entries: await count('financial_entries'), jobs: await count('operation_intents') }
    expect(await resolve(c.conflict.id)).toEqual({ status: 'resolved', replayed: false, conflictId: c.conflict.id, closedAs: 'resolved' })
    const [row] = await db.select().from(orderConflicts)
    expect(row).toMatchObject({ status: 'resolved', resolutionNote: 'Sent the first order, apologised to the second buyer', version: 2 })
    expect(row!.resolvedAt).not.toBeNull()
    expect({ stock: await prod(c.product.id), movements: await count('inventory_movements'), orders: await count('customer_orders'), entries: await count('financial_entries'), jobs: await count('operation_intents') }).toEqual(before)
    const [a] = await db.select().from(auditLogs).where(eq(auditLogs.action, 'conflict.resolved'))
    expect(a).toMatchObject({ actorType: 'user', actorUserId: userId, targetId: c.conflict.id })
    expect(a!.change).toMatchObject({ kind: 'fulfilled_first', closedAs: 'resolved' })
    expect((await getConflictDetail(db, ws.id, c.conflict.id))).toMatchObject({ kind: 'fulfilled_first', row: { status: 'resolved' } })
  })

  it('maps ignored to dismissed, resolving twice is a replay or already_resolved, a stale version is reported, bad input and other workspaces are refused', async () => {
    const c = await conflict()
    expect(await resolve(c.conflict.id, { expectedVersion: 7 })).toEqual({ status: 'version_conflict', conflictId: c.conflict.id })
    expect(await code(resolve(c.conflict.id, { kind: 'cancel_buyer' as never }))).toBe('invalid_input')
    expect(await code(resolve(c.conflict.id, { note: 'no' }))).toBe('invalid_input')
    expect(await code(resolve(randomUUID()))).toBe('not_found')
    const [still] = await db.select().from(orderConflicts)
    expect(still!.status).toBe('open')
    expect(await resolve(c.conflict.id, { kind: 'ignored' })).toMatchObject({ status: 'resolved', closedAs: 'dismissed', replayed: false })
    expect(await resolve(c.conflict.id, { kind: 'ignored', expectedVersion: 99 })).toMatchObject({ status: 'resolved', replayed: true })
    expect(await resolve(c.conflict.id, { kind: 'restocked' })).toEqual({ status: 'already_resolved', conflictId: c.conflict.id })
    expect(await count('audit_logs where action = \'conflict.resolved\'')).toBe(1)
    await allowSeveralWorkspaces(pool)
    const other = await newWorkspace(db)
    expect(await code(resolveConflict(db, { workspaceId: other.id, userId, conflictId: c.conflict.id, expectedVersion: 2, kind: 'ignored', note: NOTE }))).toBe('not_found')
  })

  it('two concurrent resolutions: one wins, the other sees it closed', async () => {
    const c = await conflict()
    const r = await Promise.all([resolve(c.conflict.id), resolve(c.conflict.id, { kind: 'refund_second' })])
    expect(r.filter((x) => x.status === 'resolved' && !x.replayed)).toHaveLength(1)
    expect(await count('audit_logs where action = \'conflict.resolved\'')).toBe(1)
  })
})

describe('reads', () => {
  it('lists one row per line with exact money, unknown fees (never zero), refunds known zero, and filters', async () => {
    const w = await world({ stock: 10, accounts: 1 })
    const acct = w.accts[0]!
    const mkOrder = async (over: { payment?: string; ext: string; qty: number; price: bigint; cur?: string; productId?: string | null; orderedAt?: Date }) => {
      const o = await newOrder(db, ws.id, acct.id, { externalOrderId: over.ext, paymentState: over.payment ?? 'paid', currency: over.cur ?? 'EUR', orderedAt: over.orderedAt ?? new Date('2026-04-10T10:00:00Z') })
      const l = await newLine(db, ws.id, o.id, over.productId === undefined ? w.product.id : over.productId, { quantity: over.qty, unitPriceMinor: over.price, currency: over.cur ?? 'EUR', skuSnapshot: over.productId === null ? null : w.product.sku, externalSku: 'EXT-SKU-9' })
      return { o, l }
    }
    const a = await mkOrder({ ext: 'EB-1001', qty: 2, price: 1999n })
    const b = await mkOrder({ ext: 'EB-1002', qty: 1, price: 500n, cur: 'USD', orderedAt: new Date('2026-04-11T10:00:00Z') })
    const c = await mkOrder({ ext: 'EB-1003', qty: 1, price: 100n, payment: 'partially_refunded', productId: null, orderedAt: new Date('2026-04-12T10:00:00Z') })
    await db.insert(financialEntries).values([
      { workspaceId: ws.id, accountId: acct.id, orderId: a.o.id, orderLineId: a.l.id, entryType: 'fee', currency: 'EUR', amountMinor: -300n, effectiveAt: new Date(), source: 'orders.poll', sourceRef: 'f1' },
      // a partial refund with no amount (S01): incomplete, order level, single-line order
      { workspaceId: ws.id, accountId: acct.id, orderId: c.o.id, entryType: 'refund', currency: 'EUR', amountMinor: 0n, effectiveAt: new Date(), source: 'orders.poll', sourceRef: 'refund:EB-1003:partial', completeness: 'incomplete' },
    ])
    const all = await listSaleRows(db, ws.id)
    expect(all.total).toBe(3)
    expect(all.items.map((r) => r.externalOrderId)).toEqual(['EB-1003', 'EB-1002', 'EB-1001'])
    const rowA = all.items.find((r) => r.externalOrderId === 'EB-1001')!
    expect(rowA).toMatchObject({ quantity: 2, unitPriceMinor: 1999n, gross: 3998n, currency: 'EUR', match: 'matched', manual: false, fees: { status: 'known', amountMinor: -300n }, refunds: { status: 'known', amountMinor: 0n }, shipping: { status: 'unknown', amountMinor: null }, net: { status: 'known', amountMinor: 3698n } })
    const rowB = all.items.find((r) => r.externalOrderId === 'EB-1002')!
    expect(rowB).toMatchObject({ currency: 'USD', gross: 500n, fees: { status: 'unknown', amountMinor: null }, net: { status: 'unknown', amountMinor: null } })
    const rowC = all.items.find((r) => r.externalOrderId === 'EB-1003')!
    expect(rowC).toMatchObject({ match: 'unmatched', refunds: { status: 'incomplete' }, fees: { status: 'unknown' }, sku: 'EXT-SKU-9' })

    const only = async (q: Parameters<typeof listSaleRows>[2]) => (await listSaleRows(db, ws.id, q)).items.map((r) => r.externalOrderId).sort()
    expect(await only({ match: 'unmatched' })).toEqual(['EB-1003'])
    expect(await only({ match: 'matched' })).toEqual(['EB-1001', 'EB-1002'])
    expect(await only({ paymentStates: ['partially_refunded'] })).toEqual(['EB-1003'])
    expect(await only({ from: new Date('2026-04-11T00:00:00Z'), to: new Date('2026-04-12T00:00:00Z') })).toEqual(['EB-1002'])
    expect(await only({ search: 'eb-1001' })).toEqual(['EB-1001'])
    expect(await only({ search: w.product.sku })).toEqual(['EB-1001', 'EB-1002'])
    expect(await only({ search: '%' })).toEqual([])
    expect(await only({ providerKeys: ['mock'] })).toHaveLength(3)
    expect(await only({ providerKeys: ['manual'] })).toEqual([])
    expect(await only({ accountIds: ['not-a-uuid'] })).toEqual([])
    expect(await only({ accountIds: [acct.id], fulfilmentStates: ['unfulfilled'] })).toHaveLength(3)
    expect(await only({ conflict: 'none' })).toHaveLength(3)
    expect(await only({ conflict: 'open' })).toEqual([])
    const page = await listSaleRows(db, ws.id, { pageSize: 2, page: 2, sort: 'order', direction: 'asc' })
    expect(page).toMatchObject({ total: 3, page: 2, pageSize: 2 })
    expect(page.items.map((r) => r.externalOrderId)).toEqual(['EB-1003'])
    expect((await listSaleRows(db, ws.id, { pageSize: 1000 })).pageSize).toBe(100)
  })

  it('shows the conflict status, manual rows, units sold and restocked, and the other-channel removal progress in the detail', async () => {
    const w = await world({ stock: 1, accounts: 3 })
    const first = await manual(w.product.id)
    const second = await manual(w.product.id)
    await pool.query(`update operation_intents set status = 'succeeded', completed_at = now() where status = 'pending' and operation_type like '%delist%'`)
    const open = await listSaleRows(db, ws.id, { conflict: 'open' })
    expect(open.items.map((r) => r.lineId)).toEqual([second.orderLineId])
    expect(open.items[0]).toMatchObject({ manual: true, conflict: { status: 'open' }, units: { sold: 0 }, account: { providerKey: 'manual' }, match: 'matched' })
    const sold = (await listSaleRows(db, ws.id, { providerKeys: ['manual'] })).items.find((r) => r.lineId === first.orderLineId)!
    expect(sold).toMatchObject({ units: { sold: 1, restocked: 0, restockable: 1 }, syncState: 'complete', conflict: { status: 'none' }, fees: { status: 'unknown' }, net: { status: 'unknown' } })

    const detail = await getSaleDetailRow(db, ws.id, first.orderLineId)
    expect(detail!.removals).toHaveLength(3)
    expect(detail!.removals.every((r) => r.intents.some((i) => i.operationType.includes('delist')))).toBe(true)
    expect(detail!.movements.map((m) => [m.reason, m.onHandDelta])).toEqual([['sale', -1]])
    expect(detail!.finance.map((f) => [f.entryType, f.amountMinor])).toEqual([['revenue', 2500n]])
    expect(detail!.audit.map((a) => a.action)).toEqual(expect.arrayContaining(['sale.manual_recorded', 'stock.sale_committed']))
    expect(detail!.order.buyerRef).toBeNull()
    expect(detail!.product).toMatchObject({ sku: w.product.sku, status: 'SOLD', onHand: 0 })
    const conflictDetail = await getConflictDetail(db, ws.id, detail!.row.conflict.id ?? (await db.select().from(orderConflicts))[0]!.id)
    expect(conflictDetail!.competing.map((c) => c.orderLineId)).toEqual([first.orderLineId])
    expect(conflictDetail).toMatchObject({ kind: null, row: { status: 'open', requestedQuantity: 1, allocatedQuantity: 0, unfulfilledQuantity: 1 }, product: { onHand: 0, available: 0 } })
    expect((await listConflictRows(db, ws.id, { status: 'open' })).total).toBe(1)
    expect((await listConflictRows(db, ws.id, { status: 'closed' })).total).toBe(0)
  })

  it('scopes every read to the workspace', async () => {
    const w = await world({ stock: 1, accounts: 1 })
    const first = await manual(w.product.id)
    const second = await manual(w.product.id)
    const [c] = await db.select().from(orderConflicts)
    await allowSeveralWorkspaces(pool)
    const other = await newWorkspace(db)
    expect((await listSaleRows(db, other.id)).total).toBe(0)
    expect(await getSaleDetailRow(db, other.id, first.orderLineId)).toBeNull()
    expect(await getSaleDetailRow(db, ws.id, 'not-a-uuid')).toBeNull()
    expect(await getSaleDetailRow(db, ws.id, randomUUID())).toBeNull()
    expect((await listConflictRows(db, other.id)).total).toBe(0)
    expect(await getConflictDetail(db, other.id, c!.id)).toBeNull()
    expect(second.sale.status).toBe('conflict')
  })

  it('reads an S02 sale made without this layer the same way (replay through runCommitSale changes nothing)', async () => {
    const w = await world({ stock: 2, accounts: 1 })
    const r = await manual(w.product.id)
    const again = await runCommitSale(db, { workspaceId: ws.id, orderLineId: r.orderLineId, manual: true })
    expect(again).toMatchObject({ status: 'committed', replayed: true })
    expect((await listSaleRows(db, ws.id)).total).toBe(1)
    expect(await count('notifications')).toBe(0)
  })
})
