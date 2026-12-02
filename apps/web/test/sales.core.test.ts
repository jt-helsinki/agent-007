// Task S05, web layer on real PostgreSQL: sales reads as JSON-safe DTOs, the manual sale, finance corrections, restock and conflict resolution through the
// core functions, input schemas, error mapping and workspace denial. The stateful rules are proven in packages/db/test/sales-ui.test.ts.
import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { MANUAL_SALE_SOURCES, getDb, schema } from '@marketplace/db'
import type { Ctx } from '../src/server/products.core'
import {
  confirmRestockCore, getConflictCore, getSaleDetailCore, listConflictsCore, listSalesCore, previewManualSaleCore, previewRestockCore, recordAdjustmentCore, recordManualSaleCore, resolveConflictCore,
} from '../src/server/sales.core'
import {
  confirmRestockInput, listConflictsInput, listSalesInput, MANUAL_SALE_SOURCE_VALUES, previewManualSaleInput, previewRestockInput, recordAdjustmentInput, recordManualSaleInput, resolveConflictInput,
} from '../src/server/sales-schemas'
import { toClientError } from '../src/server/fn-errors'
import { safeUrl } from '../src/server/sales-dto'
import { resetAll, restoreSingleWorkspace, secondWorkspace, seedOwner } from './product-test-helpers'

const db = getDb()
let ctx: Ctx
beforeEach(async () => {
  await resetAll()
  ctx = await seedOwner()
})
afterAll(restoreSingleWorkspace)

const key = () => randomUUID()
const NOTE = 'Sold at the Saturday market'
const when = '2026-05-01T10:00:00.000Z'
const product = async (over: Partial<typeof schema.products.$inferInsert> = {}, c: Ctx = ctx) =>
  (await db.insert(schema.products).values({ workspaceId: c.workspace.id, sku: `P-${randomUUID().slice(0, 6)}`, originalTitle: 'Brass lamp', title: 'Brass lamp', currency: 'EUR', onHand: 1, status: 'LISTED', ...over }).returning())[0]!
const account = async (c: Ctx = ctx) =>
  (await db.insert(schema.marketplaceAccounts).values({ workspaceId: c.workspace.id, providerKey: 'mock', displayName: 'Mock shop', externalAccountId: `ext-${randomUUID()}`, enabled: true }).returning())[0]!
const listing = async (productId: string, accountId: string, over: Partial<typeof schema.listings.$inferInsert> = {}) =>
  (await db.insert(schema.listings).values({ workspaceId: ctx.workspace.id, productId, accountId, observedState: 'active', desiredState: 'active', externalListingId: `E-${randomUUID().slice(0, 6)}`, ...over }).returning())[0]!
const saleBody = (productId: string, over: Record<string, unknown> = {}) => ({ productId, quantity: 1, unitPrice: { minor: '2500', currency: 'EUR' }, soldAt: when, source: 'in_person', reason: NOTE, ...over })
const record = (productId: string, over: Record<string, unknown> = {}, c: Ctx = ctx) => recordManualSaleCore(db, c, recordManualSaleInput.parse({ ...saleBody(productId, over), idempotencyKey: key(), ...over }))
const code = async (p: Promise<unknown>) => (await p.then(() => null, (e) => toClientError('t', e))) as (Error & { status?: number }) | null
const json = <T>(v: T): T => JSON.parse(JSON.stringify(v))

describe('input schemas (untrusted input)', () => {
  const ok = (schema: { safeParse: (v: unknown) => { success: boolean } }, v: unknown) => schema.safeParse(v).success
  const pid = randomUUID()
  it('are strict, take no workspace id, bound every number, list and note, and keep the closed lists equal to the database layer', () => {
    expect(ok(listSalesInput, {})).toBe(true)
    expect(ok(listSalesInput, { workspaceId: pid })).toBe(false)
    expect(ok(listSalesInput, { pageSize: 101 })).toBe(false)
    expect(ok(listSalesInput, { paymentStates: ['bogus'] })).toBe(false)
    expect(ok(listSalesInput, { from: 'yesterday' })).toBe(false)
    expect(ok(listSalesInput, { conflict: 'open', match: 'unmatched', sort: 'order', direction: 'asc', search: 'EB-1' })).toBe(true)
    expect(ok(listConflictsInput, { status: 'closed' })).toBe(true)
    expect(ok(listConflictsInput, { status: 'weird' })).toBe(false)
    expect(ok(previewManualSaleInput, saleBody(pid))).toBe(true)
    expect(ok(previewManualSaleInput, { ...saleBody(pid), sku: 'P-1' })).toBe(false) // exactly one of product id and sku
    expect(ok(previewManualSaleInput, { ...saleBody(pid), productId: undefined })).toBe(false)
    expect(ok(previewManualSaleInput, { ...saleBody(pid), quantity: 0 })).toBe(false)
    expect(ok(previewManualSaleInput, { ...saleBody(pid), quantity: 1.5 })).toBe(false)
    expect(ok(previewManualSaleInput, { ...saleBody(pid), unitPrice: { minor: '-1', currency: 'EUR' } })).toBe(false)
    expect(ok(previewManualSaleInput, { ...saleBody(pid), unitPrice: { minor: 12, currency: 'EUR' } })).toBe(false)
    expect(ok(previewManualSaleInput, { ...saleBody(pid), unitPrice: { minor: '1', currency: 'ZZZ' } })).toBe(false)
    expect(ok(previewManualSaleInput, { ...saleBody(pid), soldAt: '2999-01-01T00:00:00Z' })).toBe(false)
    expect(ok(previewManualSaleInput, { ...saleBody(pid), reason: ' ' })).toBe(false)
    expect(ok(previewManualSaleInput, { ...saleBody(pid), source: 'telepathy' })).toBe(false)
    expect(ok(recordManualSaleInput, { ...saleBody(pid), idempotencyKey: 'short' })).toBe(false)
    expect(ok(recordManualSaleInput, { ...saleBody(pid), idempotencyKey: key(), workspaceId: pid })).toBe(false)
    expect(ok(recordAdjustmentInput, { orderLineId: pid, kind: 'fee', amount: { minor: '-120', currency: 'EUR' }, reason: NOTE, idempotencyKey: key() })).toBe(true)
    expect(ok(recordAdjustmentInput, { orderLineId: pid, kind: 'tax', amount: { minor: '-120', currency: 'EUR' }, reason: NOTE, idempotencyKey: key() })).toBe(false)
    expect(ok(recordAdjustmentInput, { orderLineId: pid, kind: 'fee', amount: { minor: '-1.5', currency: 'EUR' }, reason: NOTE, idempotencyKey: key() })).toBe(false)
    expect(ok(recordAdjustmentInput, { orderLineId: pid, kind: 'fee', amount: { minor: '-120', currency: 'EUR' }, idempotencyKey: key() })).toBe(false) // reason mandatory
    expect(ok(previewRestockInput, { orderLineId: pid, quantity: 1 })).toBe(true)
    expect(ok(confirmRestockInput, { orderLineId: pid, reason: 'cancellation', quantity: 1, restockApproved: true, note: NOTE, idempotencyKey: key() })).toBe(true)
    expect(ok(confirmRestockInput, { orderLineId: pid, reason: 'cancellation', quantity: 1, restockApproved: false, note: NOTE, idempotencyKey: key() })).toBe(false)
    expect(ok(confirmRestockInput, { orderLineId: pid, reason: 'cancellation', quantity: 1, note: NOTE, idempotencyKey: key() })).toBe(false)
    expect(ok(confirmRestockInput, { orderLineId: pid, reason: 'refund', quantity: 1, restockApproved: true, note: NOTE, idempotencyKey: key() })).toBe(false)
    expect(ok(resolveConflictInput, { conflictId: pid, expectedVersion: 1, kind: 'ignored', note: NOTE })).toBe(true)
    expect(ok(resolveConflictInput, { conflictId: pid, expectedVersion: 1, kind: 'cancel_buyer', note: NOTE })).toBe(false)
    expect(ok(resolveConflictInput, { conflictId: pid, expectedVersion: 0, kind: 'ignored', note: NOTE })).toBe(false)
    expect([...MANUAL_SALE_SOURCE_VALUES]).toEqual([...MANUAL_SALE_SOURCES])
  })
  it('only http(s) links pass', () => {
    expect(safeUrl('https://example.test/x')).toBe('https://example.test/x')
    expect(safeUrl('javascript:alert(1)')).toBeNull()
    expect(safeUrl('ftp://example.test')).toBeNull()
    expect(safeUrl(null)).toBeNull()
  })
})

describe('sales flow as DTOs', () => {
  it('previews then records a manual sale: the DTOs are JSON-safe, money is a string, the preview matches the effect', async () => {
    const p = await product({ onHand: 1 })
    const a = await account()
    const l = await listing(p.id, a.id, { externalUrl: 'javascript:alert(1)' })
    const body = previewManualSaleInput.parse(saleBody(p.id))
    const preview = json(await previewManualSaleCore(db, ctx, body))
    expect(preview).toMatchObject({ total: { minor: '2500', currency: 'EUR' }, stock: { outcome: 'committed', becomesSold: true, exhausted: true, createsConflict: false, after: { onHand: 0, available: 0 } }, delists: [{ listingId: l.id, decision: 'would_queue', providerKey: 'mock' }] })

    const done = json(await recordManualSaleCore(db, ctx, recordManualSaleInput.parse({ ...saleBody(p.id), idempotencyKey: key() })))
    expect(done).toMatchObject({ replayed: false, outcome: 'committed', allocated: 1, unfulfilled: 0, conflictId: null, becameSold: true, product: { onHand: 0, status: 'SOLD' }, delists: [{ listingId: l.id, decision: 'queued' }] })
    expect(done.delists.map((d: { listingId: string }) => d.listingId)).toEqual(preview.delists.map((d: { listingId: string }) => d.listingId))

    const list = json(await listSalesCore(db, ctx, listSalesInput.parse({})))
    expect(list).toMatchObject({ total: 1, items: [{ orderLineId: done.orderLineId, manual: true, units: 1, unitPrice: { minor: '2500', currency: 'EUR' }, gross: { minor: '2500', currency: 'EUR' }, fees: { status: 'unknown', amount: null }, net: { status: 'unknown', amount: null }, refunds: { status: 'known', amount: { minor: '0' } }, match: 'matched', conflict: { status: 'none' }, actions: { canRestock: true, canAdjust: true, canResolveConflict: false } }] })

    const detail = json(await getSaleDetailCore(db, ctx, done.orderLineId))
    expect(detail.removals).toHaveLength(1)
    expect(detail.removals[0]).toMatchObject({ listingId: l.id, externalUrl: null, desiredState: 'inactive', operationState: 'delisting' })
    expect(detail.restock).toEqual({ sold: 1, restocked: 0, restockable: 1, republishRequiresApproval: true })
    expect(detail.order.buyerRef).toBeNull()
    expect(detail.audit.map((x: { action: string }) => x.action)).toContain('sale.manual_recorded')
    expect(detail.finance).toMatchObject([{ entryType: 'revenue', amount: { minor: '2500', currency: 'EUR' }, scope: 'line' }])
  })

  it('finance correction, then restock that never republishes, through the DTOs', async () => {
    const p = await product({ onHand: 2 })
    const done = await record(p.id, { quantity: 2 })
    const adj = json(await recordAdjustmentCore(db, ctx, recordAdjustmentInput.parse({ orderLineId: done.orderLineId, kind: 'refund', amount: { minor: '-1500', currency: 'EUR' }, reason: 'Buyer refunded one lamp', idempotencyKey: key() })))
    expect(adj).toMatchObject({ ok: true, replayed: false, stockChanged: false, orderStateChanged: false, entry: { entryType: 'refund', amount: { minor: '-1500' } } })
    const row = json((await listSalesCore(db, ctx, listSalesInput.parse({}))).items[0]!)
    expect(row.refunds).toMatchObject({ status: 'known', amount: { minor: '-1500', currency: 'EUR' } })
    expect(row.paymentState).toBe('paid')

    const prev = json(await previewRestockCore(db, ctx, previewRestockInput.parse({ orderLineId: done.orderLineId, quantity: 1 })))
    expect(prev).toMatchObject({ allowed: true, refusal: null, maxQuantity: 2, onHandAfter: 1, republishRequiresApproval: true })
    const refused = await confirmRestockCore(db, ctx, confirmRestockInput.parse({ orderLineId: done.orderLineId, reason: 'return_restock', quantity: 3, restockApproved: true, note: NOTE, idempotencyKey: key() }))
    expect(refused).toEqual({ ok: false, code: 'exceeds_restockable', maxQuantity: 2 })
    const k = key()
    const input = confirmRestockInput.parse({ orderLineId: done.orderLineId, reason: 'return_restock', quantity: 1, restockApproved: true, note: NOTE, idempotencyKey: k })
    const r = json(await confirmRestockCore(db, ctx, input))
    expect(r).toMatchObject({ ok: true, replayed: false, republishRequiresApproval: true, product: { onHand: 1 } })
    expect(await confirmRestockCore(db, ctx, input)).toMatchObject({ ok: true, replayed: true })
    expect((await db.select().from(schema.products).where(eq(schema.products.id, p.id)))[0]!.onHand).toBe(1)
  })

  it('conflicts: list, detail with the competing sale, resolve, version conflict and already_resolved as results', async () => {
    const p = await product({ onHand: 1 })
    const first = await record(p.id)
    const second = await record(p.id)
    expect(second).toMatchObject({ outcome: 'conflict', allocated: 0, unfulfilled: 1, product: { onHand: 0 } })
    const list = json(await listConflictsCore(db, ctx, listConflictsInput.parse({ status: 'open' })))
    expect(list.total).toBe(1)
    const id = list.items[0]!.id as string
    expect(id).toBe(second.conflictId)
    const detail = json(await getConflictCore(db, ctx, id))
    expect(detail).toMatchObject({ conflict: { status: 'open', version: 1, requestedQuantity: 1, allocatedQuantity: 0 }, resolutionKind: null, actions: { canResolve: true }, product: { onHand: 0, available: 0 } })
    expect(detail.competingSales.map((c: { orderLineId: string }) => c.orderLineId)).toEqual([first.orderLineId])
    expect((await listSalesCore(db, ctx, listSalesInput.parse({ conflict: 'open' }))).items[0]).toMatchObject({ orderLineId: second.orderLineId, actions: { canResolveConflict: true } })

    const stale = await resolveConflictCore(db, ctx, resolveConflictInput.parse({ conflictId: id, expectedVersion: 5, kind: 'refund_second', note: 'Refunded the second buyer in the shop' }))
    expect(stale).toMatchObject({ ok: false, code: 'version_conflict', latest: { conflict: { status: 'open' } } })
    const done = json(await resolveConflictCore(db, ctx, resolveConflictInput.parse({ conflictId: id, expectedVersion: 1, kind: 'refund_second', note: 'Refunded the second buyer in the shop' })))
    expect(done).toMatchObject({ ok: true, replayed: false, closedAs: 'resolved', detail: { resolutionKind: 'refund_second', conflict: { status: 'resolved', resolutionNote: 'Refunded the second buyer in the shop' }, actions: { canResolve: false } } })
    expect(await resolveConflictCore(db, ctx, resolveConflictInput.parse({ conflictId: id, expectedVersion: 1, kind: 'ignored', note: 'Changed my mind about it' }))).toMatchObject({ ok: false, code: 'already_resolved' })
    expect(await resolveConflictCore(db, ctx, resolveConflictInput.parse({ conflictId: id, expectedVersion: 1, kind: 'refund_second', note: 'Refunded the second buyer in the shop' }))).toMatchObject({ ok: true, replayed: true })
    expect((await listConflictsCore(db, ctx, listConflictsInput.parse({ status: 'closed' }))).total).toBe(1)
  })
})

describe('errors and denial', () => {
  it('maps expected failures to fixed codes and statuses, never to raw messages', async () => {
    const p = await product({ onHand: 1 })
    const done = await record(p.id)
    expect(await code(getSaleDetailCore(db, ctx, randomUUID()))).toMatchObject({ message: 'not_found', status: 404 })
    expect(await code(getConflictCore(db, ctx, randomUUID()))).toMatchObject({ message: 'not_found', status: 404 })
    expect(await code(record(randomUUID()))).toMatchObject({ message: 'not_found', status: 404 })
    const k = key()
    await record(p.id, { idempotencyKey: k })
    expect(await code(record(p.id, { idempotencyKey: k, quantity: 2 }))).toMatchObject({ message: 'idempotency_mismatch', status: 409 })
    const adj = (over: object) => recordAdjustmentCore(db, ctx, recordAdjustmentInput.parse({ orderLineId: done.orderLineId, kind: 'fee', amount: { minor: '-10', currency: 'EUR' }, reason: NOTE, idempotencyKey: key(), ...over }))
    expect(await code(adj({ amount: { minor: '0', currency: 'EUR' } }))).toMatchObject({ message: 'zero_amount', status: 422 })
    expect(await code(adj({ amount: { minor: '10', currency: 'EUR' } }))).toMatchObject({ message: 'sign_not_allowed', status: 422 })
    expect(await code(adj({ amount: { minor: '-10', currency: 'USD' } }))).toMatchObject({ message: 'currency_mismatch', status: 422 })
    expect(await code(previewRestockCore(db, ctx, previewRestockInput.parse({ orderLineId: randomUUID(), quantity: 1 })))).toMatchObject({ message: 'not_found', status: 404 })
    await db.update(schema.products).set({ archivedAt: new Date() }).where(eq(schema.products.id, p.id))
    expect(await code(previewManualSaleCore(db, ctx, previewManualSaleInput.parse(saleBody(p.id))))).toMatchObject({ message: 'product_archived', status: 409 })
  })

  it('does not read or write another workspace', async () => {
    const p = await product({ onHand: 1 })
    const done = await record(p.id)
    const other = await secondWorkspace()
    const otherCtx: Ctx = { userId: ctx.userId, workspace: other }
    expect((await listSalesCore(db, otherCtx, listSalesInput.parse({}))).total).toBe(0)
    expect((await listConflictsCore(db, otherCtx, listConflictsInput.parse({}))).total).toBe(0)
    expect(await code(getSaleDetailCore(db, otherCtx, done.orderLineId))).toMatchObject({ status: 404 })
    expect(await code(record(p.id, {}, otherCtx))).toMatchObject({ status: 404 })
    expect(await code(recordAdjustmentCore(db, otherCtx, recordAdjustmentInput.parse({ orderLineId: done.orderLineId, kind: 'fee', amount: { minor: '-10', currency: 'EUR' }, reason: NOTE, idempotencyKey: key() })))).toMatchObject({ status: 404 })
    expect(await code(confirmRestockCore(db, otherCtx, confirmRestockInput.parse({ orderLineId: done.orderLineId, reason: 'cancellation', quantity: 1, restockApproved: true, note: NOTE, idempotencyKey: key() })))).toMatchObject({ status: 404 })
    expect((await db.select().from(schema.products).where(eq(schema.products.id, p.id)))[0]!.onHand).toBe(0)
  })
})
