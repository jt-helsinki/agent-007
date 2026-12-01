// Task S04, web layer on real PostgreSQL: the reconciliation server-function cores (list, status, preview, resolve, request), their DTOs, input schemas,
// workspace denial, error mapping and the matrix drift link. The heavy rules (comparison, lease, resolutions) are tested in packages/db and apps/worker.
import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { applyReconcileFindings, getDb, schema, type Finding } from '@marketplace/db'
import { createProductCore, type Ctx } from '../src/server/products.core'
import { createProductInput } from '../src/server/product-schemas'
import { getListingMatrixCore, prepareListingsCore } from '../src/server/listings.core'
import { listingMatrixInput, prepareListingsInput } from '../src/server/listing-schemas'
import { getReconciliationStatusCore, listReconciliationCore, previewReconciliationCore, requestReconciliationCore, resolveReconciliationCore } from '../src/server/reconciliation.core'
import { listReconciliationInput, previewReconciliationInput, requestReconciliationInput, resolveReconciliationInput } from '../src/server/reconciliation-schemas'
import { toClientError } from '../src/server/fn-errors'
import { resetAll, restoreSingleWorkspace, secondWorkspace, seedOwner } from './product-test-helpers'

const db = getDb()
let ctx: Ctx
beforeEach(async () => {
  await resetAll()
  ctx = await seedOwner()
})
afterAll(restoreSingleWorkspace)

const manifest = (key: string) => ({
  schemaVersion: 1, key, version: '2.0.0', displayName: `Provider ${key}`,
  operations: ['auth.health', 'listing.validate', 'listing.create', 'listing.update', 'listing.end', 'listing.relist', 'listing.get', 'listing.list'],
  listing: { modes: ['fixed_price'], requiresCategory: true, requiresCondition: false, nativeIdempotency: true, inventoryUpdate: false },
  limits: { titleMaxLength: 80, descriptionMaxLength: 1000, quantityMin: 1, quantityMax: 10, currencies: ['EUR'], images: { max: 5, maxBytes: 1, mimeTypes: ['image/jpeg'] } },
})
const account = async (c: Ctx = ctx) =>
  (await db.insert(schema.marketplaceAccounts).values({ workspaceId: c.workspace.id, providerKey: 'shop_a', displayName: 'Shop A', externalAccountId: `ext-${randomUUID()}`, enabled: true, capabilities: manifest('shop_a') }).returning())[0]!
const product = async (c: Ctx = ctx) =>
  (await createProductCore(db, c, createProductInput.parse({ originalTitle: 'Brass lamp', title: 'Brass lamp', category: 'cat-lamps', condition: 'used', currency: 'EUR', defaultPrice: { minor: '1999', currency: 'EUR' }, initialStock: 2 }))).product
const liveListing = async (accountId: string, c: Ctx = ctx, ext = 'L1') => {
  const p = await product(c)
  const { results } = await prepareListingsCore(db, c, prepareListingsInput.parse({ productId: p.id, accountIds: [accountId] }))
  const listingId = results[0]!.listingId!
  await db.update(schema.listings).set({ externalListingId: ext, externalOfferId: `OF-${ext}`, remoteRevision: 'r1', observedState: 'active', desiredState: 'active', observedQuantity: 2 }).where(eq(schema.listings.id, listingId))
  const [listing] = await db.select().from(schema.listings).where(eq(schema.listings.id, listingId))
  return { product: p, listing: listing! }
}
const remote = { state: 'active' as const, revision: 'r2', quantity: 5, title: 'Edited', priceMinor: '2500', currency: 'EUR', offerId: 'OF1' }
const baseline = { state: 'active' as const, desiredState: 'active' as const, revision: 'r1', quantity: 2, title: 'Brass lamp', priceMinor: '1999', currency: 'EUR' }
async function record(accountId: string, findings: Finding[], c: Ctx = ctx) {
  await applyReconcileFindings(db, { workspaceId: c.workspace.id, accountId, findings, remoteIds: null })
}
const edit = (l: { id: string; version: number }): Finding => ({ type: 'difference', kind: 'external_edit', listingId: l.id, listingVersion: l.version, externalListingId: 'L1', fields: ['title', 'quantity', 'revision'], remote, baseline })
const errorOf = async (p: Promise<unknown>) => (await p.then(() => null, (e) => toClientError('t', e))) as (Error & { status?: number }) | null

describe('input schemas (untrusted input)', () => {
  const ok = (s: { safeParse: (v: unknown) => { success: boolean } }, v: unknown) => s.safeParse(v).success
  it('are strict, take no workspace id, bound every list and number, and know only the fixed vocabulary', () => {
    expect(ok(listReconciliationInput, {})).toBe(true)
    expect(ok(listReconciliationInput, { workspaceId: randomUUID() })).toBe(false)
    expect(ok(listReconciliationInput, { kind: 'orphan_remote', status: 'open', accountId: randomUUID(), pageSize: 100, page: 2 })).toBe(true)
    expect(ok(listReconciliationInput, { kind: 'anything' })).toBe(false)
    expect(ok(listReconciliationInput, { pageSize: 101 })).toBe(false)
    expect(ok(listReconciliationInput, { accountId: 'x' })).toBe(false)
    expect(ok(previewReconciliationInput, { differenceId: randomUUID(), choice: 'adopt' })).toBe(true)
    expect(ok(previewReconciliationInput, { differenceId: randomUUID(), choice: 'overwrite' })).toBe(false)
    expect(ok(previewReconciliationInput, { differenceId: randomUUID(), choice: 'adopt', productId: 'nope' })).toBe(false)
    const target = { differenceId: randomUUID(), expectedVersion: 1 }
    expect(ok(resolveReconciliationInput, { choice: 'ignore', ignoreReason: 'not_mine', targets: [target] })).toBe(true)
    expect(ok(resolveReconciliationInput, { choice: 'ignore', targets: [] })).toBe(false)
    expect(ok(resolveReconciliationInput, { choice: 'ignore', targets: [{ ...target, expectedVersion: 0 }] })).toBe(false)
    expect(ok(resolveReconciliationInput, { choice: 'ignore', targets: [target, target] })).toBe(false)
    expect(ok(resolveReconciliationInput, { choice: 'ignore', targets: Array.from({ length: 101 }, () => ({ differenceId: randomUUID(), expectedVersion: 1 })) })).toBe(false)
    expect(ok(resolveReconciliationInput, { choice: 'ignore', ignoreReason: 'free text', targets: [target] })).toBe(false)
    expect(ok(resolveReconciliationInput, { choice: 'adopt', all: true, targets: [target] })).toBe(false)
    expect(ok(requestReconciliationInput, { accountId: randomUUID() })).toBe(true)
    expect(ok(requestReconciliationInput, { accountId: randomUUID(), workspaceId: randomUUID() })).toBe(false)
  })
})

describe('reading', () => {
  it('lists differences as DTOs with filters, pagination and the allowed choices; status per account', async () => {
    const a = await account()
    const { listing, product: p } = await liveListing(a.id)
    await record(a.id, [edit(listing), { type: 'orphan', externalListingId: 'X1', remote: { ...remote, title: 'Orphan' } }])
    const all = await listReconciliationCore(db, ctx, listReconciliationInput.parse({}))
    expect(all).toMatchObject({ total: 2, page: 1, pageSize: 25, pageCount: 1 })
    const edited = all.items.find((i) => i.kind === 'external_edit')!
    expect(edited).toMatchObject({
      status: 'open', listingId: listing.id, productId: p.id, productTitle: 'Brass lamp', accountName: 'Shop A', fields: ['title', 'quantity', 'revision'], version: 1, choices: ['adopt', 'push_local', 'withdraw', 'ignore'],
      remote: { state: 'active', quantity: 5, title: 'Edited', price: { minor: '2500', currency: 'EUR' }, revision: 'r2' }, local: { state: 'active', desiredState: 'active', quantity: 2, title: 'Brass lamp', revision: 'r1' },
    })
    const orphan = all.items.find((i) => i.kind === 'orphan_remote')!
    expect(orphan).toMatchObject({ listingId: null, local: null, choices: ['adopt', 'withdraw', 'ignore'] })
    expect(JSON.stringify(all)).not.toMatch(/token|secret|credential|password/i)
    expect((await listReconciliationCore(db, ctx, listReconciliationInput.parse({ kind: 'orphan_remote' }))).total).toBe(1)
    expect((await listReconciliationCore(db, ctx, listReconciliationInput.parse({ listingId: listing.id }))).items.map((i) => i.id)).toEqual([edited.id])
    expect((await listReconciliationCore(db, ctx, listReconciliationInput.parse({ pageSize: 1, page: 2 }))).items).toHaveLength(1)
    expect((await listReconciliationCore(db, ctx, listReconciliationInput.parse({ status: 'resolved' }))).total).toBe(0)
    const status = await getReconciliationStatusCore(db, ctx)
    expect(status.accounts).toHaveLength(1)
    expect(status.accounts[0]).toMatchObject({ accountId: a.id, status: 'idle', lastCode: null, openDifferences: 2, running: false, requested: false })
  })

  it('does not show or reach another workspace', async () => {
    const other = await secondWorkspace()
    const otherCtx: Ctx = { userId: ctx.userId, workspace: other }
    const a = await account(otherCtx)
    const { listing } = await liveListing(a.id, otherCtx)
    await record(a.id, [edit(listing)], otherCtx)
    const [row] = await db.select().from(schema.reconciliationDifferences)
    expect((await listReconciliationCore(db, ctx, listReconciliationInput.parse({}))).total).toBe(0)
    expect((await getReconciliationStatusCore(db, ctx)).accounts).toEqual([])
    expect(await errorOf(previewReconciliationCore(db, ctx, previewReconciliationInput.parse({ differenceId: row!.id, choice: 'adopt' })))).toMatchObject({ message: 'not_found', status: 404 })
    expect(await errorOf(requestReconciliationCore(db, ctx, requestReconciliationInput.parse({ accountId: a.id })))).toMatchObject({ message: 'not_found', status: 404 })
    const r = await resolveReconciliationCore(db, ctx, resolveReconciliationInput.parse({ choice: 'ignore', ignoreReason: 'other', targets: [{ differenceId: row!.id, expectedVersion: 1 }] }))
    expect(r.results[0]).toMatchObject({ outcome: 'refused', code: 'not_found' })
    expect((await db.select().from(schema.reconciliationDifferences))[0]!.status).toBe('open')
  })
})

describe('preview then resolve', () => {
  it('preview describes the effect and writes nothing; unknown ids are 404', async () => {
    const a = await account()
    const { listing } = await liveListing(a.id)
    await record(a.id, [edit(listing)])
    const [row] = await db.select().from(schema.reconciliationDifferences)
    const p = await previewReconciliationCore(db, ctx, previewReconciliationInput.parse({ differenceId: row!.id, choice: 'adopt' }))
    expect(p).toMatchObject({ differenceId: row!.id, version: 1, kind: 'external_edit', allowed: true, refusal: null, effect: 'local_takes_remote_values', remoteWrite: false, touchesStock: false, risk: 'low', warnings: [], blocks: [] })
    expect(p.after).toMatchObject({ state: 'active', quantity: 5, title: 'Edited' })
    expect('found' in p).toBe(false)
    const push = await previewReconciliationCore(db, ctx, previewReconciliationInput.parse({ differenceId: row!.id, choice: 'push_local' }))
    expect(push).toMatchObject({ refusal: 'nothing_to_push', warnings: ['overwrites_remote_edit'], remoteWrite: true, risk: 'high' })
    expect((await db.select().from(schema.operationIntents))).toHaveLength(0)
    expect((await db.select().from(schema.reconciliationDifferences))[0]!.status).toBe('open')
    expect(await errorOf(previewReconciliationCore(db, ctx, previewReconciliationInput.parse({ differenceId: randomUUID(), choice: 'adopt' })))).toMatchObject({ message: 'not_found', status: 404 })
  })

  it('a bulk resolution answers each target on its own: resolved, stale, not found and refused, and audits each one; the listing and stock follow only the explicit choice', async () => {
    const a = await account()
    const one = await liveListing(a.id)
    await record(a.id, [edit(one.listing), { type: 'orphan', externalListingId: 'X1', remote }])
    const rows = await db.select().from(schema.reconciliationDifferences)
    const edited = rows.find((r) => r.kind === 'external_edit')!
    const orphan = rows.find((r) => r.kind === 'orphan_remote')!
    const out = await resolveReconciliationCore(db, ctx, resolveReconciliationInput.parse({
      choice: 'adopt', targets: [{ differenceId: edited.id, expectedVersion: 1 }, { differenceId: orphan.id, expectedVersion: 1 }, { differenceId: randomUUID(), expectedVersion: 1 }, { differenceId: edited.id === orphan.id ? randomUUID() : randomUUID(), expectedVersion: 9 }],
    }))
    expect(out.results.map((r) => [r.outcome, r.code])).toEqual([['resolved', null], ['refused', 'product_required'], ['refused', 'not_found'], ['refused', 'not_found']])
    const [stale] = (await resolveReconciliationCore(db, ctx, resolveReconciliationInput.parse({ choice: 'ignore', ignoreReason: 'not_mine', targets: [{ differenceId: orphan.id, expectedVersion: 7 }] }))).results
    expect(stale).toMatchObject({ outcome: 'refused', code: 'stale_difference' })
    const [ignored] = (await resolveReconciliationCore(db, ctx, resolveReconciliationInput.parse({ choice: 'ignore', ignoreReason: 'not_mine', targets: [{ differenceId: orphan.id, expectedVersion: 1 }] }))).results
    expect(ignored).toMatchObject({ outcome: 'resolved' })
    const [listing] = await db.select().from(schema.listings).where(eq(schema.listings.id, one.listing.id))
    expect(listing).toMatchObject({ remoteRevision: 'r2', observedQuantity: 5, drift: false })
    expect((await db.select().from(schema.products).where(eq(schema.products.id, one.product.id)))[0]).toMatchObject({ onHand: 2, reserved: 0 })
    expect(await db.select().from(schema.inventoryMovements).where(eq(schema.inventoryMovements.productId, one.product.id))).toHaveLength(1) // the initial stock only
    const audits = await db.select().from(schema.auditLogs)
    expect(audits.filter((x) => x.action.startsWith('reconciliation.')).map((x) => x.action).sort()).toEqual(['reconciliation.adopt', 'reconciliation.detected', 'reconciliation.detected', 'reconciliation.ignore'])
    const repeat = await resolveReconciliationCore(db, ctx, resolveReconciliationInput.parse({ choice: 'adopt', targets: [{ differenceId: edited.id, expectedVersion: 1 }] }))
    expect(repeat.results[0]).toMatchObject({ outcome: 'already_resolved' })
  })

  it('request: queues one deduplicated job, reports a run in progress, 404 for an unknown account', async () => {
    const a = await account()
    expect(await requestReconciliationCore(db, ctx, requestReconciliationInput.parse({ accountId: a.id }))).toEqual({ queued: true, alreadyRunning: false })
    await requestReconciliationCore(db, ctx, requestReconciliationInput.parse({ accountId: a.id }))
    expect((await db.select().from(schema.jobRecords).where(eq(schema.jobRecords.jobType, 'listing.reconcile_account'))).length).toBeGreaterThanOrEqual(1)
    const pending = await getReconciliationStatusCore(db, ctx)
    expect(pending.accounts[0]).toMatchObject({ requested: true, running: false })
    expect(await errorOf(requestReconciliationCore(db, ctx, requestReconciliationInput.parse({ accountId: randomUUID() })))).toMatchObject({ message: 'not_found', status: 404 })
  })
})

describe('the matrix drift link', () => {
  it('a drifted cell carries the id of its open difference; a drift flag without a record carries null', async () => {
    const a = await account()
    const one = await liveListing(a.id)
    const two = await liveListing(a.id, ctx, 'L2')
    await db.update(schema.listings).set({ drift: true }).where(eq(schema.listings.id, two.listing.id))
    await record(a.id, [edit(one.listing)])
    const [row] = await db.select().from(schema.reconciliationDifferences)
    const matrix = await getListingMatrixCore(db, ctx, listingMatrixInput.parse({}))
    const cells = matrix.rows.flatMap((r) => r.cells)
    expect(cells.find((c) => c.listingId === one.listing.id)).toMatchObject({ drift: true, driftDifferenceId: row!.id })
    expect(cells.find((c) => c.listingId === two.listing.id)).toMatchObject({ drift: true, driftDifferenceId: null })
  })
})
