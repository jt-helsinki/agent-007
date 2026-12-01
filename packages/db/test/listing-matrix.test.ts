// Task M04, database side, on real PostgreSQL: the matrix and flat reads, filters and pagination, the SQL cell-state rule against the pure
// one, prepare, channel overrides (version check, audit, stale approval), approval with validation snapshot, and that an approval made here
// is current for M05's `previewListingCommand`.
import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { eq } from 'drizzle-orm'
import {
  CELL_STATES, LISTING_DESIRED_STATES, LISTING_OBSERVED_STATES, LISTING_OPERATION_STATES, deriveCellState, type CellState,
} from '@marketplace/domain'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import {
  ListingError, approveListingRevisions, cellStateSql, errorCode, prepareListings, previewListingCommand, readChannelView, readFlatListings, readListingAccounts, readListingCells,
  readListingMatrix, readRevisionSnapshot, requestListingCommands, updateListingOverrides, type Db,
} from '../src/index.ts'
import { auditLogs, listingRevisions, listings, marketplaceAccounts, operationIntents, productImages, products, shippingProfiles } from '../src/schema/index.ts'
import { truncateAllPublicTables, truncateGraphileTables } from '../src/testing.ts'
import { allowSeveralWorkspaces, expectDbError, newAccount, newListing, newProduct, newUser, newWorkspace, openDb, PG, restoreSingleWorkspace, unique } from './helpers.ts'

const { db, pool } = openDb()
const actor = { type: 'system' } as const
let ws: Awaited<ReturnType<typeof newWorkspace>>
let userId: string

const manifest = (key = 'shop_a', over: Record<string, unknown> = {}) => ({
  schemaVersion: 1, key, version: '1.0.0', displayName: key.toUpperCase(),
  operations: ['auth.health', 'listing.validate', 'listing.create', 'listing.update', 'listing.end', 'listing.relist', 'listing.get'],
  listing: { modes: ['fixed_price'], requiresCategory: true, requiresCondition: false, nativeIdempotency: true, inventoryUpdate: false },
  limits: { titleMaxLength: 80, descriptionMaxLength: 1000, quantityMin: 1, quantityMax: 10, currencies: ['EUR', 'USD'], images: { max: 5, maxBytes: 1, mimeTypes: ['image/jpeg'] } },
  taxonomy: { policyKinds: ['shipping'] },
  ...over,
})
const acct = (key: string, over: Partial<typeof marketplaceAccounts.$inferInsert> = {}) =>
  newAccount(db, ws.id, { providerKey: key, displayName: `${key} shop`, enabled: true, capabilities: manifest(key), ...over })
const prod = (over: Partial<typeof products.$inferInsert> = {}) =>
  newProduct(db, ws.id, { sku: `P-${unique()}`, title: 'Secret lamp title', defaultPriceMinor: 1999n, category: 'cat-lamps', condition: 'used', onHand: 3, ...over })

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
  userId = (await newUser(db)).id
})

describe('cell state: the SQL rule equals the pure rule for every combination', () => {
  it('agrees for all desired x observed x operation x external id x published at x published revision', async () => {
    const rows: { n: number; d: string; o: string; op: string; ext: string | null; at: string | null; rev: string | null }[] = []
    let n = 0
    for (const d of LISTING_DESIRED_STATES) for (const o of LISTING_OBSERVED_STATES) for (const op of LISTING_OPERATION_STATES) for (const ext of [null, 'L1']) for (const at of [null, '2026-01-01T00:00:00Z']) for (const rev of [null, randomUUID()]) rows.push({ n: n++, d, o, op, ext, at, rev })
    const values = sql.join(rows.map((r) => sql`(${r.n}, ${r.d}, ${r.o}, ${r.op}, ${r.ext}::text, ${r.at}::timestamptz, ${r.rev}::uuid)`), sql`, `)
    const col = (name: string) => sql.raw(`"v"."${name}"`)
    const result = await db.execute(sql`select "v"."n" as n, ${cellStateSql({ present: sql`true`, desired: col('d'), observed: col('o'), operation: col('op'), externalId: col('ext'), publishedAt: col('at'), publishedRevision: col('rev') })} as state
      from (values ${values}) as v(n, d, o, op, ext, at, rev)`)
    const byN = new Map((result.rows as { n: number; state: string }[]).map((r) => [Number(r.n), r.state]))
    expect(byN.size).toBe(rows.length)
    for (const r of rows) {
      const expected = deriveCellState({ desiredState: r.d as never, observedState: r.o as never, operationState: r.op as never, externalListingId: r.ext, publishedAt: r.at ? new Date(r.at) : null, publishedRevisionId: r.rev })
      expect(byN.get(r.n), JSON.stringify(r)).toBe(expected)
    }
    const none = await db.execute(sql`select ${cellStateSql({ present: sql`false`, desired: sql`'active'`, observed: sql`'active'`, operation: sql`'idle'`, externalId: sql`'x'`, publishedAt: sql`now()`, publishedRevision: sql`null`})} as state`)
    expect((none.rows[0] as { state: string }).state).toBe('not_listed')
  })
})

describe('readListingMatrix', () => {
  it('builds columns from enabled accounts and their stored manifests, a cell for every product and column, not_listed without a row', async () => {
    const a = await acct('shop_a')
    const b = await acct('shop_b', { displayName: 'Second', region: 'EU' })
    await acct('shop_off', { enabled: false })
    const p1 = await prod({ sku: 'P-1' })
    const p2 = await prod({ sku: 'P-2' })
    await newListing(db, ws.id, p1.id, a.id, { observedState: 'active', desiredState: 'active', externalListingId: 'L1', externalUrl: 'https://example.test/1', observedQuantity: 2, lastObservedAt: new Date(), publishedAt: new Date() })
    const m = await readListingMatrix(db, ws.id)
    expect(m.columns.map((c) => c.providerKey)).toEqual(['shop_a', 'shop_b'])
    expect(m.columns[0]).toMatchObject({ displayName: 'shop_a shop', requiredFields: ['category'], supports: { publish: true, update: true, delist: true } })
    expect(m.columns[0]!.capabilities).toMatchObject({ known: true, limits: { titleMaxLength: 80 } })
    expect(m.total).toBe(2)
    expect(m.rows.map((r) => r.product.product.sku)).toEqual(['P-1', 'P-2'])
    const [row1, row2] = m.rows
    expect(row1!.cells.map((c) => c.state)).toEqual(['active', 'not_listed'])
    expect(row1!.cells[0]).toMatchObject({ listingId: expect.any(String), observedState: 'active', desiredDiffers: false, externalUrl: 'https://example.test/1', quantity: { offered: 3, observed: 2 }, price: { minor: 1999n, currency: 'EUR' }, priceOverridden: false })
    expect(row1!.cells[1]).toMatchObject({ listingId: null, listingVersion: null, desiredState: null, observedState: null, drift: false })
    expect(row2!.cells.map((c) => c.state)).toEqual(['not_listed', 'not_listed'])
    expect(row2!.cells[0]!.actions.find((x) => x.action === 'prepare')).toMatchObject({ allowed: true })
    expect(m.flatSuggested).toBe(false)
    expect(m.hiddenLiveListings).toBe(0)
  })

  it('shows unknown as unknown, never as inactive; desired vs observed; failed with a code; in-flight operations', async () => {
    const a = await acct('shop_a')
    const mk = async (over: Partial<typeof listings.$inferInsert>) => { const p = await prod(); await newListing(db, ws.id, p.id, a.id, over); return p.id }
    const unknown = await mk({ desiredState: 'active', observedState: 'unknown', externalListingId: 'L1' })
    const off = await mk({ desiredState: 'active', observedState: 'inactive', externalListingId: 'L2' })
    const failed = await mk({ operationState: 'failed', lastError: 'rate_limited', desiredState: 'inactive' })
    const legacy = await mk({ operationState: 'failed', lastError: 'Provider said: bad token abc' })
    const updating = await mk({ operationState: 'updating', observedState: 'active', desiredState: 'active', externalListingId: 'L3' })
    const sold = await mk({ observedState: 'sold', desiredState: 'active', externalListingId: 'L4' })
    const drift = await mk({ observedState: 'active', desiredState: 'active', externalListingId: 'L5', drift: true })
    const m = await readListingMatrix(db, ws.id, { pageSize: 50 })
    const by = new Map(m.rows.map((r) => [r.product.product.id, r.cells[0]!]))
    expect(by.get(unknown)).toMatchObject({ state: 'unknown', desiredDiffers: true })
    expect(by.get(off)).toMatchObject({ state: 'delisted', desiredState: 'active', observedState: 'inactive', desiredDiffers: true })
    expect(by.get(failed)).toMatchObject({ state: 'failed', lastError: 'rate_limited' })
    expect(by.get(legacy)!.lastError).toBe('unknown_error')
    expect(by.get(updating)!.state).toBe('updating')
    expect(by.get(sold)!.state).toBe('sold')
    expect(by.get(drift)).toMatchObject({ state: 'active', drift: true })
    expect(errorCode(null)).toBeNull()
    for (const cell of by.values()) expect(CELL_STATES).toContain(cell.state)
    // a provider text never reaches a cell
    expect(JSON.stringify([...by.values()], (_k, v) => (typeof v === 'bigint' ? v.toString() : v))).not.toContain('bad token')
  })

  it('filters by account, provider, product state, listing state and drift, and pages with a total', async () => {
    const a = await acct('shop_a')
    const b = await acct('shop_b')
    const ids: string[] = []
    for (let i = 1; i <= 7; i++) {
      const p = await prod({ sku: `P-${i}`, status: i === 7 ? 'SOLD' : 'UNLISTED' })
      ids.push(p.id)
      if (i <= 3) await newListing(db, ws.id, p.id, a.id, { observedState: 'active', desiredState: 'active', externalListingId: `L${i}`, drift: i === 2 })
      if (i === 4) await newListing(db, ws.id, p.id, b.id, { observedState: 'active', desiredState: 'active', externalListingId: 'M4' })
      if (i === 5) await newListing(db, ws.id, p.id, a.id, { operationState: 'failed', lastError: 'x' })
    }
    const skus = async (q: Parameters<typeof readListingMatrix>[2]) => (await readListingMatrix(db, ws.id, q)).rows.map((r) => r.product.product.sku)
    expect(await skus({ listingStates: ['active'] })).toEqual(['P-1', 'P-2', 'P-3', 'P-4'])
    expect(await skus({ listingStates: ['active'], accountIds: [b.id] })).toEqual(['P-4'])
    expect(await skus({ listingStates: ['active'], providerKeys: ['shop_b'] })).toEqual(['P-4'])
    expect(await skus({ listingStates: ['failed'] })).toEqual(['P-5'])
    expect(await skus({ drift: 'drifted' })).toEqual(['P-2'])
    expect(await skus({ listingStates: ['active'], drift: 'clean' })).toEqual(['P-1', 'P-3', 'P-4'])
    expect(await skus({ statuses: ['SOLD'] })).toEqual(['P-7'])
    // not_listed matches a product with NO row on a selected account
    expect(await skus({ listingStates: ['not_listed'], accountIds: [a.id] })).toEqual(['P-4', 'P-6', 'P-7'])
    expect(await skus({ listingStates: ['not_listed', 'failed'], accountIds: [a.id] })).toEqual(['P-4', 'P-5', 'P-6', 'P-7'])
    expect(await skus({ search: 'p-3' })).toEqual(['P-3'])
    expect(await skus({ accountIds: ['not-a-uuid'] })).toEqual([])
    expect(await skus({ accountIds: [randomUUID()] })).toEqual([])
    const page2 = await readListingMatrix(db, ws.id, { pageSize: 3, page: 2 })
    expect(page2).toMatchObject({ total: 7, page: 2, pageSize: 3 })
    expect(page2.rows.map((r) => r.product.product.sku)).toEqual(['P-4', 'P-5', 'P-6'])
    expect(page2.rows[0]!.cells).toHaveLength(2)
    expect((await readListingMatrix(db, ws.id, { sort: 'sku', direction: 'desc', pageSize: 2 })).rows.map((r) => r.product.product.sku)).toEqual(['P-7', 'P-6'])
    expect((await readListingMatrix(db, ws.id, { pageSize: 9999 })).pageSize).toBe(50)
  })

  it('counts live listings on disabled accounts that have no column, suggests the flat table for many accounts', async () => {
    const off = await acct('shop_off', { enabled: false })
    const p = await prod()
    await newListing(db, ws.id, p.id, off.id, { observedState: 'active', desiredState: 'active', externalListingId: 'L1' })
    const p2 = await prod()
    await newListing(db, ws.id, p2.id, off.id, { observedState: 'inactive' })
    const empty = await readListingMatrix(db, ws.id)
    expect(empty).toMatchObject({ columns: [], rows: [], total: 0, hiddenLiveListings: 1, flatSuggested: false })
    for (let i = 0; i < 7; i++) await acct(`shop_${i}x`.replace('x', 'a'))
    expect((await readListingMatrix(db, ws.id)).flatSuggested).toBe(true)
  })

  it('is scoped to the workspace', async () => {
    await allowSeveralWorkspaces(pool)
    const other = await newWorkspace(db)
    const a = await acct('shop_a')
    const p = await prod()
    await newListing(db, ws.id, p.id, a.id, { observedState: 'active' })
    const m = await readListingMatrix(db, other.id)
    expect(m).toMatchObject({ columns: [], rows: [], total: 0 })
    expect((await readFlatListings(db, other.id)).total).toBe(0)
    expect(await readListingCells(db, other.id, [(await db.select().from(listings))[0]!.id])).toEqual([])
    await truncateAllPublicTables(pool)
    await restoreSingleWorkspace(pool)
  })
})

describe('readFlatListings', () => {
  it('has one row per listing with account and filters, and hides disabled accounts unless asked', async () => {
    const a = await acct('shop_a')
    const b = await acct('shop_b')
    const off = await acct('shop_off', { enabled: false })
    const p1 = await prod({ sku: 'P-1' })
    const p2 = await prod({ sku: 'P-2' })
    await newListing(db, ws.id, p1.id, a.id, { observedState: 'active', externalListingId: 'L1', desiredState: 'active' })
    await newListing(db, ws.id, p1.id, b.id, { observedState: 'unknown', desiredState: 'active', externalListingId: 'L2', drift: true })
    await newListing(db, ws.id, p2.id, b.id, { operationState: 'failed', lastError: 'stale_revision' })
    await newListing(db, ws.id, p2.id, off.id, { observedState: 'active', externalListingId: 'L3' })
    const flat = await readFlatListings(db, ws.id)
    expect(flat.total).toBe(3)
    expect(flat.rows.map((r) => `${r.product.product.sku}/${r.account.providerKey}/${r.cell.state}`)).toEqual(['P-1/shop_a/active', 'P-1/shop_b/unknown', 'P-2/shop_b/failed'])
    expect((await readFlatListings(db, ws.id, { includeDisabledAccounts: true })).total).toBe(4)
    expect((await readFlatListings(db, ws.id, { listingStates: ['unknown', 'failed'] })).rows.map((r) => r.cell.state)).toEqual(['unknown', 'failed'])
    expect((await readFlatListings(db, ws.id, { drift: 'drifted' })).rows).toHaveLength(1)
    expect((await readFlatListings(db, ws.id, { drift: 'clean' })).rows).toHaveLength(2)
    expect((await readFlatListings(db, ws.id, { accountIds: [a.id] })).rows).toHaveLength(1)
    expect((await readFlatListings(db, ws.id, { providerKeys: ['shop_b'], sort: 'account' })).rows).toHaveLength(2)
    expect((await readFlatListings(db, ws.id, { sort: 'title', direction: 'desc' })).total).toBe(3)
    expect((await readFlatListings(db, ws.id, { sort: 'updated' })).total).toBe(3)
    expect((await readFlatListings(db, ws.id, { pageSize: 2, page: 2 })).rows).toHaveLength(1)
    expect((await readFlatListings(db, ws.id, { accountIds: ['nope'] })).total).toBe(0)
  })
})

describe('prepareListings', () => {
  it('creates the listing once (idempotent), audits each creation, and refuses per account with a code', async () => {
    const a = await acct('shop_a')
    const noManifest = await acct('shop_n', { capabilities: {} })
    const disabled = await acct('shop_d', { enabled: false })
    const reauth = await acct('shop_r', { health: 'reauth_required' })
    const p = await prod()
    const out = await prepareListings(db, { workspaceId: ws.id, actor, productId: p.id, accountIds: [a.id, noManifest.id, disabled.id, reauth.id, randomUUID(), a.id] })
    expect(out.map((r) => [r.decision, r.code])).toEqual([['created', null], ['refused', 'manifest_unavailable'], ['refused', 'account_disabled'], ['refused', 'account_reauth_required'], ['refused', 'account_not_found']])
    const [row] = await db.select().from(listings)
    expect(row).toMatchObject({ productId: p.id, accountId: a.id, desiredState: 'inactive', observedState: 'unknown', operationState: 'idle', externalListingId: null })
    const again = await prepareListings(db, { workspaceId: ws.id, actor, productId: p.id, accountIds: [a.id] })
    expect(again[0]).toMatchObject({ decision: 'exists', listingId: row!.id })
    const audits = await db.select().from(auditLogs).where(eq(auditLogs.action, 'listing.prepare'))
    expect(audits).toHaveLength(1)
    const m = await readListingMatrix(db, ws.id, { accountIds: [a.id] })
    expect(m.rows[0]!.cells[0]).toMatchObject({ state: 'not_listed', listingId: row!.id })
  })

  it('refuses an archived product per account, unknown or malformed products and bad input as errors', async () => {
    const a = await acct('shop_a')
    const p = await prod({ archivedAt: new Date() })
    expect((await prepareListings(db, { workspaceId: ws.id, actor, productId: p.id, accountIds: [a.id] }))[0]).toMatchObject({ decision: 'refused', code: 'product_archived' })
    await expect(prepareListings(db, { workspaceId: ws.id, actor, productId: randomUUID(), accountIds: [a.id] })).rejects.toMatchObject({ code: 'not_found' })
    await expect(prepareListings(db, { workspaceId: ws.id, actor, productId: 'nope', accountIds: [a.id] })).rejects.toBeInstanceOf(ListingError)
    await expect(prepareListings(db, { workspaceId: ws.id, actor, productId: p.id, accountIds: [] })).rejects.toMatchObject({ code: 'invalid_input' })
    expect((await prepareListings(db, { workspaceId: ws.id, actor, productId: p.id, accountIds: ["x'; drop table listings;--"] }))[0]!.code).toBe('account_not_found')
  })

  it("does not create a listing for another workspace's product or account", async () => {
    await allowSeveralWorkspaces(pool)
    const other = await newWorkspace(db)
    const a = await acct('shop_a')
    const p = await prod()
    await expect(prepareListings(db, { workspaceId: other.id, actor, productId: p.id, accountIds: [a.id] })).rejects.toMatchObject({ code: 'not_found' })
    expect(await db.select().from(listings)).toHaveLength(0)
    await truncateAllPublicTables(pool)
    await restoreSingleWorkspace(pool)
  })
})

async function prepared(over: { product?: Partial<typeof products.$inferInsert>; account?: Partial<typeof marketplaceAccounts.$inferInsert> } = {}) {
  const account = await acct(`shop_${unique().toString().replace(/[^a-z0-9]/gi, '').toLowerCase().slice(0, 8)}a`, over.account)
  const product = await prod(over.product)
  const [created] = await prepareListings(db, { workspaceId: ws.id, actor, productId: product.id, accountIds: [account.id] })
  const [listing] = await db.select().from(listings).where(eq(listings.id, created!.listingId!))
  return { account, product, listing: listing! }
}
const approve = async (listingId: string) => {
  const [cell] = await readListingCells(db, ws.id, [listingId])
  return (await approveListingRevisions(db, { workspaceId: ws.id, userId, targets: [{ listingId, expectedPayloadHash: cell!.approval.currentPayloadHash }] }))[0]!
}

describe('channel overrides', () => {
  it('reads inherited vs overridden with provenance, other keys and shipping profiles', async () => {
    const { listing, account } = await prepared()
    await db.update(listings).set({ overrides: { title: 'Channel title', providerFields: { x: 1 } } }).where(eq(listings.id, listing.id))
    await db.insert(shippingProfiles).values({ workspaceId: ws.id, accountId: account.id, externalProfileId: 'sp-1', name: 'Standard' })
    const view = (await readChannelView(db, ws.id, listing.id))!
    const f = Object.fromEntries(view.fields.map((x) => [x.field, x]))
    expect(f.title).toMatchObject({ inherited: 'Secret lamp title', override: 'Channel title', effective: 'Channel title', overridden: true })
    expect(f.category).toMatchObject({ inherited: 'cat-lamps', overridden: false })
    expect(view.otherOverrideKeys).toEqual(['providerFields'])
    expect(view.shippingProfiles).toEqual([{ id: 'sp-1', name: 'Standard' }])
    expect(view.cell.overriddenFields).toEqual(['title'])
    expect(view.revisions).toEqual([])
    expect(await readChannelView(db, ws.id, randomUUID())).toBeNull()
    expect(await readChannelView(db, ws.id, 'nope')).toBeNull()
  })

  it('writes with a version check, one audit event, and returns the latest on conflict', async () => {
    const { listing } = await prepared()
    const r = await updateListingOverrides(db, { workspaceId: ws.id, actor, listingId: listing.id, expectedVersion: listing.version, patch: { title: '  New title ', price: { minor: '2500', currency: 'USD' }, keywords: ['a', 'a'] } })
    if (r.kind !== 'updated') throw new Error(r.kind)
    expect(r.changedFields).toEqual(['title', 'price', 'keywords'])
    expect(r.listing.version).toBe(listing.version + 1)
    expect(r.listing.overrides).toEqual({ title: 'New title', price: { minor: '2500', currency: 'USD' }, keywords: ['a'] })
    expect(r.approval).toEqual({ before: 'none', after: 'none', invalidatesApproval: false })
    const audits = await db.select().from(auditLogs).where(eq(auditLogs.action, 'listing.overrides.update'))
    expect(audits).toHaveLength(1)
    expect(audits[0]).toMatchObject({ targetType: 'listing', targetId: listing.id })
    expect((audits[0]!.change as { fields: Record<string, unknown> }).fields).toMatchObject({ title: { from: null, to: 'New title' } })

    const stale = await updateListingOverrides(db, { workspaceId: ws.id, actor, listingId: listing.id, expectedVersion: listing.version, patch: { title: 'Other' } })
    expect(stale).toMatchObject({ kind: 'conflict', latest: { version: listing.version + 1, overrides: { title: 'New title' } } })
    expect((await db.select().from(listings).where(eq(listings.id, listing.id)))[0]!.overrides).toMatchObject({ title: 'New title' })

    const same = await updateListingOverrides(db, { workspaceId: ws.id, actor, listingId: listing.id, expectedVersion: r.listing.version, patch: { title: 'New title' } })
    expect(same.kind).toBe('unchanged')
    const cleared = await updateListingOverrides(db, { workspaceId: ws.id, actor, listingId: listing.id, expectedVersion: r.listing.version, patch: { title: null, price: '', keywords: [] } as never })
    expect(cleared).toMatchObject({ kind: 'invalid' }) // '' is not an object price
    const cleared2 = await updateListingOverrides(db, { workspaceId: ws.id, actor, listingId: listing.id, expectedVersion: r.listing.version, patch: { title: null, keywords: [] } })
    if (cleared2.kind !== 'updated') throw new Error(cleared2.kind)
    expect(cleared2.listing.overrides).toEqual({ price: { minor: '2500', currency: 'USD' } })
    expect(await db.select().from(auditLogs).where(eq(auditLogs.action, 'listing.overrides.update'))).toHaveLength(2)
  })

  it('reports invalid values by field and code, writes nothing, and refuses unknown listings', async () => {
    const { listing } = await prepared()
    const bad = await updateListingOverrides(db, { workspaceId: ws.id, actor, listingId: listing.id, expectedVersion: listing.version, patch: { title: 'x'.repeat(300), nope: 1 } })
    expect(bad).toEqual({ kind: 'invalid', issues: [{ field: 'title', code: 'too_long' }, { field: 'nope', code: 'unknown_field' }] })
    expect((await db.select().from(listings).where(eq(listings.id, listing.id)))[0]!.version).toBe(listing.version)
    await expect(updateListingOverrides(db, { workspaceId: ws.id, actor, listingId: randomUUID(), expectedVersion: 1, patch: { title: 'a' } })).rejects.toMatchObject({ code: 'not_found' })
    await expect(updateListingOverrides(db, { workspaceId: ws.id, actor, listingId: 'nope', expectedVersion: 1, patch: { title: 'a' } })).rejects.toMatchObject({ code: 'not_found' })
  })

  it('an edit after an approval makes the approval stale, and the next approval is current again', async () => {
    const { listing, product } = await prepared()
    const first = await approve(listing.id)
    expect(first).toMatchObject({ decision: 'approved', revisionNumber: 1 })
    const [cell0] = await readListingCells(db, ws.id, [listing.id])
    expect(cell0!.approval).toMatchObject({ status: 'valid', revisionNumber: 1 })
    const r = await updateListingOverrides(db, { workspaceId: ws.id, actor, listingId: listing.id, expectedVersion: listing.version, patch: { description: 'Channel description' } })
    if (r.kind !== 'updated') throw new Error(r.kind)
    expect(r.approval).toEqual({ before: 'valid', after: 'stale', invalidatesApproval: true })
    const [cell1] = await readListingCells(db, ws.id, [listing.id])
    expect(cell1!.approval.status).toBe('stale')
    expect(cell1!.actions.find((a) => a.action === 'publish')!.reasons).toContain('approval_stale')
    const preview = await previewListingCommand(db, { workspaceId: ws.id, command: 'publish', targets: [{ listingId: listing.id }] })
    expect(preview[0]!.blocks.map((b) => b.code)).toContain('approval_stale')
    // changing it back makes the OLD approval valid again (the hash decides)
    const back = await updateListingOverrides(db, { workspaceId: ws.id, actor, listingId: listing.id, expectedVersion: r.listing.version, patch: { description: null } })
    if (back.kind !== 'updated') throw new Error(back.kind)
    expect(back.approval).toEqual({ before: 'stale', after: 'valid', invalidatesApproval: false })
    expect(product.id).toBeTruthy()
  })
})

describe('approveListingRevisions', () => {
  it('creates an immutable approved revision with a validation snapshot that M05 treats as fresh', async () => {
    const { listing } = await prepared()
    await db.insert(productImages).values({ workspaceId: ws.id, productId: listing.productId, storageKey: `k-${unique()}`, sha256: 'a'.repeat(64), mime: 'image/png', bytes: 1, uploadState: 'uploaded', isPrimary: true, variants: [] })
    const result = await approve(listing.id)
    expect(result).toMatchObject({ decision: 'approved', revisionNumber: 1, code: null })
    const [rev] = await db.select().from(listingRevisions)
    expect(rev).toMatchObject({ listingId: listing.id, revisionNumber: 1, approvedBy: userId, schemaVersion: 1 })
    expect(rev!.approvedAt).toBeInstanceOf(Date)
    expect(rev!.validationSnapshot).toMatchObject({ schemaVersion: 1, ok: true, approvable: true, errorCount: 0, warningCount: 0, payloadHash: rev!.payloadHash, account: { health: 'unknown', manifestVersion: '1.0.0' }, availableUnits: 3 })
    const audit = await db.select().from(auditLogs).where(eq(auditLogs.action, 'listing.revision_approved'))
    expect(audit).toHaveLength(1)
    // M05 sees a current approval: the publish would be queued
    const preview = await previewListingCommand(db, { workspaceId: ws.id, command: 'publish', targets: [{ listingId: listing.id }] })
    expect(preview[0]).toMatchObject({ decision: 'would_queue', action: 'create', revisionId: rev!.id, blocks: [] })
    const queued = await requestListingCommands(db, { workspaceId: ws.id, command: 'publish', targets: [{ listingId: listing.id }], actor })
    expect(queued.results[0]!.decision).toBe('queued')
    expect(await db.select().from(operationIntents)).toHaveLength(1)
    // immutable: the validation snapshot and payload cannot be changed
    await expectDbError(db.update(listingRevisions).set({ validationSnapshot: { ok: false } }).where(eq(listingRevisions.id, rev!.id)), { code: PG.restrict, message: /validation_snapshot is immutable/ })
    await expectDbError(db.update(listingRevisions).set({ payload: {} }).where(eq(listingRevisions.id, rev!.id)), { code: PG.restrict })
  })

  it('is idempotent for a current approval and numbers the next one after a change', async () => {
    const { listing } = await prepared()
    const a = await approve(listing.id)
    const b = await approve(listing.id)
    expect(b).toMatchObject({ decision: 'unchanged', revisionId: a.revisionId, revisionNumber: 1 })
    expect(await db.select().from(listingRevisions)).toHaveLength(1)
    await db.update(products).set({ title: 'Changed title', version: sql`${products.version} + 1` }).where(eq(products.id, listing.productId))
    const c = await approve(listing.id)
    expect(c).toMatchObject({ decision: 'approved', revisionNumber: 2 })
    const view = (await readChannelView(db, ws.id, listing.id))!
    expect(view.revisions.map((r) => [r.revisionNumber, r.status])).toEqual([[2, 'valid'], [1, 'superseded']])
    expect(view.revisions[0]!.validation).toEqual({ ok: true, errorCount: 0, warningCount: 1 }) // no photos
    const snapshot = (await readRevisionSnapshot(db, ws.id, c.revisionId!))!
    expect(snapshot).toMatchObject({ revisionNumber: 2, payloadHash: c.currentPayloadHash })
    expect((snapshot.payload as { title: string }).title).toBe('Changed title')
    expect(await readRevisionSnapshot(db, ws.id, randomUUID())).toBeNull()
    expect(await readRevisionSnapshot(db, ws.id, 'nope')).toBeNull()
  })

  it('refuses a payload that changed since it was reviewed, content errors, and unknown listings; one refusal never affects another target', async () => {
    const good = await prepared()
    const third = await prepared()
    const noTitle = await prepared({ product: { title: null, originalTitle: 'Orig' } })
    const [goodCell] = await readListingCells(db, ws.id, [good.listing.id])
    const [badCell] = await readListingCells(db, ws.id, [noTitle.listing.id])
    const [thirdCell] = await readListingCells(db, ws.id, [third.listing.id])
    const hash = goodCell!.approval.currentPayloadHash
    const out = await approveListingRevisions(db, { workspaceId: ws.id, userId, targets: [
      { listingId: noTitle.listing.id, expectedPayloadHash: badCell!.approval.currentPayloadHash },
      { listingId: good.listing.id, expectedPayloadHash: 'f'.repeat(64) },
      { listingId: randomUUID(), expectedPayloadHash: hash },
      { listingId: third.listing.id, expectedPayloadHash: thirdCell!.approval.currentPayloadHash },
      { listingId: third.listing.id.toUpperCase(), expectedPayloadHash: thirdCell!.approval.currentPayloadHash },
    ] })
    expect(out.map((r) => [r.decision, r.code])).toEqual([['refused', 'validation_failed'], ['refused', 'payload_changed'], ['refused', 'listing_not_found'], ['approved', null]])
    expect(out[0]!.issues.map((i) => i.code)).toContain('title_required')
    expect(out[1]!.currentPayloadHash).toBe(hash)
    expect(await db.select().from(listingRevisions)).toHaveLength(1)
  })

  it('approves content with zero stock (publish-phase issues do not block approval) but the command refuses it', async () => {
    const { listing } = await prepared({ product: { onHand: 0 } })
    expect((await approve(listing.id)).decision).toBe('approved')
    const [cell] = await readListingCells(db, ws.id, [listing.id])
    expect(cell!.validation.issues.map((i) => i.code)).toContain('no_stock_available')
    expect(cell!.actions.find((a) => a.action === 'publish')).toMatchObject({ allowed: false, reasons: ['no_stock_available'] })
  })

  it('validates its input and is scoped to the workspace', async () => {
    const { listing } = await prepared()
    const t = (over: unknown) => approveListingRevisions(db, { workspaceId: ws.id, userId, targets: over as never })
    await expect(t([])).rejects.toBeInstanceOf(ListingError)
    await expect(t([{ listingId: 5, expectedPayloadHash: 'f'.repeat(64) }])).rejects.toBeInstanceOf(ListingError)
    await expect(t([{ listingId: listing.id, expectedPayloadHash: 'short' }])).rejects.toBeInstanceOf(ListingError)
    await expect(t(Array.from({ length: 201 }, () => ({ listingId: randomUUID(), expectedPayloadHash: 'f'.repeat(64) })))).rejects.toBeInstanceOf(ListingError)
    await allowSeveralWorkspaces(pool)
    const other = await newWorkspace(db)
    const [cell] = await readListingCells(db, ws.id, [listing.id])
    const out = await approveListingRevisions(db, { workspaceId: other.id, userId, targets: [{ listingId: listing.id, expectedPayloadHash: cell!.approval.currentPayloadHash }] })
    expect(out[0]).toMatchObject({ decision: 'refused', code: 'listing_not_found' })
    expect(await db.select().from(listingRevisions)).toHaveLength(0)
    await truncateAllPublicTables(pool)
    await restoreSingleWorkspace(pool)
  })

  it('a channel price and category override are part of the approved payload (required channel fields are satisfied by an override)', async () => {
    const { listing } = await prepared({ product: { category: null } })
    const [before] = await readListingCells(db, ws.id, [listing.id])
    expect(before!.validation.issues.map((i) => `${i.code}:${i.field}`)).toContain('required_field_missing:category')
    expect(before!.actions.find((a) => a.action === 'approve')).toMatchObject({ allowed: false, reasons: ['validation_failed'] })
    const r = await updateListingOverrides(db, { workspaceId: ws.id, actor, listingId: listing.id, expectedVersion: listing.version, patch: { category: 'ch-cat', price: { minor: '3000', currency: 'EUR' } } })
    if (r.kind !== 'updated') throw new Error(r.kind)
    const out = await approve(listing.id)
    expect(out.decision).toBe('approved')
    const [rev] = await db.select().from(listingRevisions)
    expect((rev!.payload as { overrides: Record<string, unknown> }).overrides).toMatchObject({ category: 'ch-cat', price: { minor: '3000', currency: 'EUR' } })
    const [cell] = await readListingCells(db, ws.id, [listing.id])
    expect(cell).toMatchObject({ priceOverridden: true, price: { minor: 3000n, currency: 'EUR' }, overriddenFields: ['price', 'category'] })
  })
})

describe('cell actions on real rows', () => {
  it('retry repeats the failed command; the flag reasons follow the stored manifest', async () => {
    const { listing, account } = await prepared()
    await approve(listing.id)
    await requestListingCommands(db, { workspaceId: ws.id, command: 'publish', targets: [{ listingId: listing.id }], actor })
    await db.update(operationIntents).set({ status: 'failed', lastError: 'validation_rejected' })
    await db.update(listings).set({ operationState: 'failed', lastError: 'validation_rejected', desiredState: 'inactive' }).where(eq(listings.id, listing.id))
    const [cell] = await readListingCells(db, ws.id, [listing.id])
    expect(cell).toMatchObject({ state: 'failed', lastError: 'validation_rejected', lastIntent: { command: 'publish', status: 'failed', code: 'validation_rejected' } })
    expect(cell!.actions.find((a) => a.action === 'retry')).toMatchObject({ allowed: true, command: 'publish' })
    await db.update(marketplaceAccounts).set({ capabilities: manifest('shop_x', { operations: ['auth.health', 'listing.end'] }) }).where(eq(marketplaceAccounts.id, account.id))
    const [cell2] = await readListingCells(db, ws.id, [listing.id])
    expect(cell2!.actions.find((a) => a.action === 'publish')!.reasons).toContain('operation_unsupported')
    expect(cell2!.actions.find((a) => a.action === 'delist')).toMatchObject({ allowed: false })
    const accounts = await readListingAccounts(db, ws.id, [listing.id, 'nope'])
    expect([...accounts.keys()]).toEqual([listing.id])
  })
})

describe('invariants', () => {
  it('the cell state list has the ten states of the design', () => {
    const states: CellState[] = [...CELL_STATES]
    expect(states).toHaveLength(10)
  })

  it('refuses a validation snapshot that is not an object (listing_revisions_validation_snapshot_is_object)', async () => {
    const { listing } = await prepared()
    const insert = (snapshot: unknown) => db.insert(listingRevisions).values({ workspaceId: ws.id, listingId: listing.id, revisionNumber: 1, productVersion: 1, payload: {}, schemaVersion: 1, payloadHash: 'd'.repeat(64), validationSnapshot: snapshot as never })
    await expectDbError(insert([]), { code: PG.check, constraint: 'listing_revisions_validation_snapshot_is_object' })
    await expectDbError(insert('x'), { code: PG.check, constraint: 'listing_revisions_validation_snapshot_is_object' })
    await insert(null)
  })
})
