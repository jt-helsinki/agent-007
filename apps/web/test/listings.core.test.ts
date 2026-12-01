// Task M04, web layer on real PostgreSQL: matrix and flat reads as DTOs, channel overrides (version conflict, invalid values, stale approval),
// approval, and the command entry points (preview, request, batch results) with the manifest pre-check, workspace denial and error mapping.
import { randomUUID } from 'node:crypto'
import { eq } from 'drizzle-orm'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { END_REASONS, getDb, schema } from '@marketplace/db'
import { createProductCore, type Ctx } from '../src/server/products.core'
import { createProductInput } from '../src/server/product-schemas'
import {
  approveRevisionsCore, getBatchResultsCore, getListingChannelCore, getListingMatrixCore, getRevisionSnapshotCore, listListingsCore, prepareListingsCore, previewCommandsCore, requestCommandsCore,
  updateListingOverridesCore, validateListingsCore,
} from '../src/server/listings.core'
import {
  approveRevisionsInput, END_REASON_VALUES, flatListingsInput, listingMatrixInput, prepareListingsInput, previewCommandsInput, requestCommandsInput, updateOverridesInput,
} from '../src/server/listing-schemas'
import { toClientError } from '../src/server/fn-errors'
import { resetAll, restoreSingleWorkspace, secondWorkspace, seedOwner } from './product-test-helpers'

const db = getDb()
let ctx: Ctx
beforeEach(async () => {
  await resetAll()
  ctx = await seedOwner()
})
afterAll(restoreSingleWorkspace)

const manifest = (key: string, over: Record<string, unknown> = {}) => ({
  schemaVersion: 1, key, version: '2.0.0', displayName: `Provider ${key}`,
  operations: ['auth.health', 'listing.validate', 'listing.create', 'listing.update', 'listing.end', 'listing.relist', 'listing.get'],
  listing: { modes: ['fixed_price'], requiresCategory: true, requiresCondition: false, nativeIdempotency: true, inventoryUpdate: false },
  limits: { titleMaxLength: 80, descriptionMaxLength: 1000, quantityMin: 1, quantityMax: 10, currencies: ['EUR'], images: { max: 5, maxBytes: 1, mimeTypes: ['image/jpeg'] } },
  ...over,
})
const account = async (key: string, over: Partial<typeof schema.marketplaceAccounts.$inferInsert> = {}, c: Ctx = ctx) =>
  (await db.insert(schema.marketplaceAccounts).values({ workspaceId: c.workspace.id, providerKey: key, displayName: `${key} shop`, externalAccountId: `ext-${randomUUID()}`, enabled: true, capabilities: manifest(key), ...over }).returning())[0]!
const product = async (over: object = {}, c: Ctx = ctx) =>
  (await createProductCore(db, c, createProductInput.parse({ originalTitle: 'Brass lamp', title: 'Brass lamp', category: 'cat-lamps', condition: 'used', currency: 'EUR', defaultPrice: { minor: '1999', currency: 'EUR' }, initialStock: 3, ...over }))).product
const prepare = async (productId: string, accountId: string, c: Ctx = ctx) => {
  const { results } = await prepareListingsCore(db, c, prepareListingsInput.parse({ productId, accountIds: [accountId] }))
  return results[0]!.listingId!
}
const hashOf = async (listingId: string) => (await getListingChannelCore(db, ctx, listingId)).cell.approval.currentPayloadHash
const approve = async (listingId: string) => (await approveRevisionsCore(db, ctx, approveRevisionsInput.parse({ targets: [{ listingId, expectedPayloadHash: await hashOf(listingId) }] }))).results[0]!
const publish = (listingIds: string[], extra: object = {}) => requestCommandsCore(db, ctx, requestCommandsInput.parse({ command: 'publish', targets: listingIds.map((listingId) => ({ listingId })), ...extra }))
const code = async (p: Promise<unknown>) => (await p.then(() => null, (e) => toClientError('t', e))) as (Error & { status?: number }) | null

describe('input schemas (untrusted input)', () => {
  const bad = (schema: { safeParse: (v: unknown) => { success: boolean } }, v: unknown) => schema.safeParse(v).success
  it('are strict, take no workspace id, and bound every list and number', () => {
    expect(bad(listingMatrixInput, {})).toBe(true)
    expect(bad(listingMatrixInput, { workspaceId: randomUUID() })).toBe(false)
    expect(bad(listingMatrixInput, { accountIds: ['nope'] })).toBe(false)
    expect(bad(listingMatrixInput, { pageSize: 51 })).toBe(false)
    expect(bad(listingMatrixInput, { listingStates: ['inactive'] })).toBe(false) // not a cell state: `delisted`
    expect(bad(listingMatrixInput, { listingStates: ['delisted', 'not_listed'], drift: 'drifted', sort: 'sku' })).toBe(true)
    expect(bad(listingMatrixInput, { providerKeys: ['Bad Key'] })).toBe(false)
    expect(bad(flatListingsInput, { pageSize: 100, includeDisabledAccounts: true })).toBe(true)
    expect(bad(prepareListingsInput, { productId: randomUUID(), accountIds: [] })).toBe(false)
    expect(bad(updateOverridesInput, { listingId: randomUUID(), expectedVersion: 1, patch: {} })).toBe(false)
    expect(bad(updateOverridesInput, { listingId: randomUUID(), expectedVersion: 0, patch: { title: 'x' } })).toBe(false)
    expect(bad(updateOverridesInput, { listingId: randomUUID(), expectedVersion: 1, patch: { title: 'x' }, workspaceId: randomUUID() })).toBe(false)
    expect(bad(approveRevisionsInput, { targets: [{ listingId: randomUUID(), expectedPayloadHash: 'short' }] })).toBe(false)
    expect(bad(approveRevisionsInput, { targets: Array.from({ length: 201 }, () => ({ listingId: randomUUID(), expectedPayloadHash: 'a'.repeat(64) })) })).toBe(false)
    expect(bad(previewCommandsInput, { command: 'sell', targets: [{ listingId: randomUUID() }] })).toBe(false)
    expect(bad(previewCommandsInput, { command: 'publish', targets: [] })).toBe(false)
    expect(bad(requestCommandsInput, { command: 'delist', targets: [{ listingId: randomUUID() }], reason: 'because' })).toBe(false)
    expect(bad(requestCommandsInput, { command: 'delist', targets: [{ listingId: randomUUID(), revisionId: randomUUID() }], reason: 'out_of_stock', batchId: randomUUID() })).toBe(true)
  })
  it('keeps the end-reason list equal to the database layer', () => {
    expect([...END_REASON_VALUES]).toEqual([...END_REASONS])
  })
})

describe('matrix and flat DTOs', () => {
  it('serialises to JSON: money as strings, ISO dates, provider columns from the stored manifest, safe URLs, codes only', async () => {
    const a = await account('shop_a')
    const b = await account('shop_b', { capabilities: {} })
    const p1 = await product()
    const p2 = await product({ originalTitle: 'Second', title: 'Second' })
    const l1 = await prepare(p1.id, a.id)
    await db.update(schema.listings).set({ observedState: 'active', desiredState: 'active', externalListingId: 'L1', externalUrl: 'https://example.test/l/1', lastObservedAt: new Date('2026-01-02T03:04:05Z'), observedQuantity: 3, publishedAt: new Date('2026-01-01T00:00:00Z') }).where(eq(schema.listings.id, l1))
    const l2 = await prepare(p2.id, a.id)
    await db.update(schema.listings).set({ operationState: 'failed', lastError: 'Raw provider text: token=abc', externalUrl: 'javascript:alert(1)' }).where(eq(schema.listings.id, l2))
    const m = await getListingMatrixCore(db, ctx, listingMatrixInput.parse({}))
    const json = JSON.parse(JSON.stringify(m))
    expect(json.columns.map((c: { providerKey: string }) => c.providerKey)).toEqual(['shop_a', 'shop_b'])
    expect(json.columns[0]).toMatchObject({ provider: { known: true, name: 'Provider shop_a', version: '2.0.0', requiresCategory: true, limits: { titleMaxLength: 80 } }, requiredFields: ['category'], supports: { publish: true, update: true, delist: true } })
    expect(json.columns[1]).toMatchObject({ provider: { known: false, operations: [] }, supports: { publish: false, update: false, delist: false } })
    expect(json.total).toBe(2)
    const byTitle = new Map<string, { cells: Record<string, unknown>[] }>(json.rows.map((r: { product: { title: string }; cells: Record<string, unknown>[] }) => [r.product.title, r]))
    const first = byTitle.get('Brass lamp')!.cells
    expect(first[0]).toMatchObject({ state: 'active', price: { minor: '1999', currency: 'EUR' }, quantity: { offered: 3, observed: 3 }, externalUrl: 'https://example.test/l/1', lastObservedAt: '2026-01-02T03:04:05.000Z', publishedAt: '2026-01-01T00:00:00.000Z', listingId: l1 })
    expect(first[1]).toMatchObject({ state: 'not_listed', listingId: null })
    const failed = byTitle.get('Second')!.cells[0]!
    expect(failed).toMatchObject({ state: 'failed', lastError: 'unknown_error', externalUrl: null })
    expect(JSON.stringify(json)).not.toContain('token=abc')
    expect(first[1]!.actions as unknown[]).toContainEqual({ action: 'prepare', allowed: false, reasons: ['manifest_unavailable'] })

    const flat = JSON.parse(JSON.stringify(await listListingsCore(db, ctx, flatListingsInput.parse({ listingStates: ['active'] }))))
    expect(flat).toMatchObject({ total: 1, page: 1, pageCount: 1 })
    expect(flat.items[0]).toMatchObject({ product: { title: 'Brass lamp' }, account: { providerKey: 'shop_a' }, cell: { state: 'active' } })
  })

  it('does not show another workspace', async () => {
    const other = await secondWorkspace()
    const otherCtx: Ctx = { userId: ctx.userId, workspace: other }
    const a = await account('shop_a', {}, otherCtx)
    const p = await product({}, otherCtx)
    await prepare(p.id, a.id, otherCtx)
    expect((await getListingMatrixCore(db, ctx, listingMatrixInput.parse({}))).columns).toEqual([])
    expect((await listListingsCore(db, ctx, flatListingsInput.parse({}))).total).toBe(0)
    expect((await getListingMatrixCore(db, otherCtx, listingMatrixInput.parse({}))).total).toBe(1)
  })
})

describe('channel overrides', () => {
  it('reads provenance, writes with a version check, reports invalid values, and flags a stale approval', async () => {
    const a = await account('shop_a')
    const p = await product()
    const listingId = await prepare(p.id, a.id)
    const ch0 = await getListingChannelCore(db, ctx, listingId)
    expect(ch0.fields.find((f) => f.field === 'title')).toMatchObject({ inherited: 'Brass lamp', override: null, overridden: false, effective: 'Brass lamp' })
    expect(ch0.fields.find((f) => f.field === 'price')).toMatchObject({ inherited: { minor: '1999', currency: 'EUR' } })
    expect(ch0.account.providerKey).toBe('shop_a')
    expect(ch0.listing.version).toBe(1)

    expect((await approve(listingId)).decision).toBe('approved')
    const w = await updateListingOverridesCore(db, ctx, updateOverridesInput.parse({ listingId, expectedVersion: ch0.listing.version, patch: { title: 'Channel title', price: { minor: '2500', currency: 'EUR' } } }))
    if (!w.ok) throw new Error(w.code)
    expect(w).toMatchObject({ unchanged: false, changedFields: ['title', 'price'], approval: { before: 'valid', after: 'stale', invalidatesApproval: true } })
    expect(w.channel.fields.find((f) => f.field === 'title')).toMatchObject({ override: 'Channel title', overridden: true })
    expect(w.channel.cell).toMatchObject({ priceOverridden: true, price: { minor: '2500', currency: 'EUR' }, approval: { status: 'stale' } })
    expect(w.channel.revisions[0]).toMatchObject({ revisionNumber: 1, status: 'stale' })
    expect(w.channel.cell.actions.find((x) => x.action === 'publish')!.reasons).toContain('approval_stale')

    const stale = await updateListingOverridesCore(db, ctx, updateOverridesInput.parse({ listingId, expectedVersion: ch0.listing.version, patch: { title: 'Mine' } }))
    expect(stale).toMatchObject({ ok: false, code: 'version_conflict', latest: { listing: { version: w.channel.listing.version } } })
    const invalid = await updateListingOverridesCore(db, ctx, updateOverridesInput.parse({ listingId, expectedVersion: w.channel.listing.version, patch: { title: 'x'.repeat(300), bogus: 1 } }))
    expect(invalid).toEqual({ ok: false, code: 'invalid_override', issues: [{ field: 'title', code: 'too_long' }, { field: 'bogus', code: 'unknown_field' }] })
    const same = await updateListingOverridesCore(db, ctx, updateOverridesInput.parse({ listingId, expectedVersion: w.channel.listing.version, patch: { title: 'Channel title' } }))
    expect(same).toMatchObject({ ok: true, unchanged: true, approval: null })
    const audit = await db.select().from(schema.auditLogs).where(eq(schema.auditLogs.action, 'listing.overrides.update'))
    expect(audit).toHaveLength(1)
    expect(audit[0]!.actorUserId).toBe(ctx.userId)
  })

  it('denies another workspace and malformed ids with not_found (404)', async () => {
    const a = await account('shop_a')
    const p = await product()
    const listingId = await prepare(p.id, a.id)
    const other = await secondWorkspace()
    const otherCtx: Ctx = { userId: ctx.userId, workspace: other }
    for (const run of [
      () => getListingChannelCore(db, otherCtx, listingId),
      () => getListingChannelCore(db, ctx, randomUUID()),
      () => updateListingOverridesCore(db, otherCtx, { listingId, expectedVersion: 1, patch: { title: 'x' } }),
      () => prepareListingsCore(db, otherCtx, { productId: p.id, accountIds: [a.id] }),
    ]) expect(await code(run())).toMatchObject({ message: 'not_found', status: 404 })
    expect((await approveRevisionsCore(db, otherCtx, { targets: [{ listingId, expectedPayloadHash: 'a'.repeat(64) }] })).results[0]).toMatchObject({ decision: 'refused', code: 'listing_not_found' })
    expect((await validateListingsCore(db, otherCtx, [listingId])).items).toEqual([])
    expect(await db.select().from(schema.listingRevisions)).toHaveLength(0)
    expect(await code(getRevisionSnapshotCore(db, ctx, randomUUID()))).toMatchObject({ message: 'not_found' })
  })
})

describe('validation and approval', () => {
  it('shows the missing channel fields before publish, and approval snapshots are readable', async () => {
    const a = await account('shop_a')
    const p = await product({ category: undefined })
    const listingId = await prepare(p.id, a.id)
    const v = (await validateListingsCore(db, ctx, [listingId])).items[0]!
    expect(v.validation).toMatchObject({ ok: false, approvable: false, requiredFields: ['category'] })
    expect(v.validation.issues).toContainEqual({ code: 'required_field_missing', field: 'category', severity: 'error', phase: 'content' })
    expect(v.actions.find((x) => x.action === 'publish')).toMatchObject({ allowed: false, reasons: expect.arrayContaining(['no_revision']) })
    expect((await approve(listingId))).toMatchObject({ decision: 'refused', code: 'validation_failed' })
    await updateListingOverridesCore(db, ctx, { listingId, expectedVersion: 1, patch: { category: 'ch-cat' } })
    const done = await approve(listingId)
    expect(done).toMatchObject({ decision: 'approved', revisionNumber: 1 })
    const snap = await getRevisionSnapshotCore(db, ctx, done.revisionId!)
    expect(snap).toMatchObject({ revisionNumber: 1, validationSnapshot: { ok: true, approvable: true }, payload: { overrides: { category: 'ch-cat' } } })
    expect(snap.payloadHash).toBe(done.currentPayloadHash)
    expect(await approve(listingId)).toMatchObject({ decision: 'unchanged' })
  })
})

describe('listing commands', () => {
  it('previews then queues publish for selected listings: one refusal does not change another, per-target results and batch outcomes', async () => {
    const a = await account('shop_a')
    const b = await account('shop_b')
    const p = await product()
    const noStock = await product({ originalTitle: 'None', initialStock: 0 })
    const ready = await prepare(p.id, a.id)
    const readyB = await prepare(p.id, b.id)
    const empty = await prepare(noStock.id, a.id)
    await approve(ready)
    await approve(readyB)
    await approve(empty)
    const targets = [ready, readyB, empty, randomUUID()]
    const preview = await previewCommandsCore(db, ctx, previewCommandsInput.parse({ command: 'publish', targets: targets.map((listingId) => ({ listingId })) }))
    expect(preview.results.map((r) => r.decision)).toEqual(['would_queue', 'would_queue', 'refused', 'refused'])
    expect(preview.results[0]).toMatchObject({ action: 'create', productId: p.id, accountId: a.id })
    expect(preview.results[2]!.blocks).toEqual([{ code: 'no_stock_available' }])
    expect(preview.results[3]!.blocks).toEqual([{ code: 'listing_not_found' }])
    expect(await db.select().from(schema.operationIntents)).toHaveLength(0)

    const batchId = randomUUID()
    const { batchId: got, results } = await publish(targets, { batchId })
    expect(got).toBe(batchId)
    expect(results.map((r) => r.decision)).toEqual(['queued', 'queued', 'refused', 'refused'])
    expect(await db.select().from(schema.operationIntents)).toHaveLength(2)
    const again = await publish([ready, readyB], { batchId })
    expect(again.results.map((r) => r.decision)).toEqual(['already_requested', 'already_requested'])
    expect(await db.select().from(schema.operationIntents)).toHaveLength(2)
    const outcomes = await getBatchResultsCore(db, ctx, batchId)
    expect(outcomes).toMatchObject({ batchId, done: false, counts: { pending: 2 } })
    expect(outcomes.items.map((i) => [i.command, i.status, i.code])).toEqual([['publish', 'pending', null], ['publish', 'pending', null]])
    const matrix = await getListingMatrixCore(db, ctx, listingMatrixInput.parse({ search: 'Brass' }))
    expect(matrix.rows[0]!.cells.map((c) => [c.state, c.desiredState])).toEqual([['publishing', 'active'], ['publishing', 'active']])
    // unknown or malformed batch ids list nothing
    expect((await getBatchResultsCore(db, ctx, randomUUID())).items).toEqual([])
  })

  it('refuses targets whose adapter does not declare the operation or has no stored manifest, before anything is queued', async () => {
    const noCreate = await account('shop_a', { capabilities: manifest('shop_a', { operations: ['auth.health', 'listing.end'] }) })
    const noManifest = await account('shop_b', { capabilities: {} })
    const ok = await account('shop_c')
    const p = await product()
    const l1 = await prepare(p.id, noCreate.id)
    const l3 = await prepare(p.id, ok.id)
    const [l2] = await db.insert(schema.listings).values({ workspaceId: ctx.workspace.id, productId: p.id, accountId: noManifest.id }).returning()
    for (const l of [l1, l2!.id, l3]) await approve(l)
    const { results } = await publish([l1, l2!.id, l3])
    expect(results.map((r) => [r.decision, r.blocks.map((b) => b.code)])).toEqual([['refused', ['operation_unsupported']], ['refused', ['manifest_unavailable']], ['queued', []]])
    expect(await db.select().from(schema.operationIntents)).toHaveLength(1)
    const preview = await previewCommandsCore(db, ctx, previewCommandsInput.parse({ command: 'publish', targets: [{ listingId: l1 }] }))
    expect(preview.results[0]).toMatchObject({ decision: 'refused', action: null })
  })

  it('update and delist follow the plan: not active is refused; an active listing is delisted with a reason', async () => {
    const a = await account('shop_a')
    const p = await product()
    const listingId = await prepare(p.id, a.id)
    await approve(listingId)
    const none = await requestCommandsCore(db, ctx, requestCommandsInput.parse({ command: 'delist', targets: [{ listingId }] }))
    expect(none.results[0]).toMatchObject({ decision: 'refused', blocks: [{ code: 'not_active' }] })
    await db.update(schema.listings).set({ observedState: 'active', desiredState: 'active', externalListingId: 'L1', remoteRevision: 'r1' }).where(eq(schema.listings.id, listingId))
    const out = await requestCommandsCore(db, ctx, requestCommandsInput.parse({ command: 'delist', targets: [{ listingId }], reason: 'sold_elsewhere' }))
    expect(out.results[0]).toMatchObject({ decision: 'queued', action: 'end' })
    const [intent] = await db.select().from(schema.operationIntents)
    expect(intent).toMatchObject({ operationType: 'listing.delist', status: 'pending' })
    expect((intent!.result as { request: { reason: string } }).request.reason).toBe('sold_elsewhere')
    const jobs = await db.select().from(schema.jobRecords)
    expect(jobs.some((j) => j.jobType === 'listing.delist')).toBe(true)
    const upd = await previewCommandsCore(db, ctx, previewCommandsInput.parse({ command: 'update', targets: [{ listingId }] }))
    expect(upd.results[0]!.decision).toBe('refused')
  })

  it('maps expected errors to stable codes and statuses; an oversized or empty batch is invalid_input (422)', async () => {
    expect(await code(requestCommandsCore(db, ctx, { command: 'publish', targets: [] }))).toMatchObject({ message: 'invalid_input', status: 422 })
    expect(await code(previewCommandsCore(db, ctx, { command: 'publish', targets: Array.from({ length: 201 }, () => ({ listingId: randomUUID() })) }))).toMatchObject({ message: 'invalid_input', status: 422 })
    expect(await code(prepareListingsCore(db, ctx, { productId: randomUUID(), accountIds: [randomUUID()] }))).toMatchObject({ message: 'not_found', status: 404 })
  })
})

describe('prepare', () => {
  it('creates the listing once and reports per-account refusals', async () => {
    const a = await account('shop_a')
    const off = await account('shop_off', { enabled: false })
    const p = await product()
    const first = await prepareListingsCore(db, ctx, { productId: p.id, accountIds: [a.id, off.id] })
    expect(first.results.map((r) => [r.decision, r.code])).toEqual([['created', null], ['refused', 'account_disabled']])
    const again = await prepareListingsCore(db, ctx, { productId: p.id, accountIds: [a.id] })
    expect(again.results[0]).toMatchObject({ decision: 'exists', listingId: first.results[0]!.listingId })
  })
})
