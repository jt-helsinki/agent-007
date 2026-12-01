// Reconciliation (task S04), database side, on real PostgreSQL: the run lease, recording findings (dedup, drift flag, ignore, auto-resolve, races),
// the comparison baseline, and every explicit resolution with its preview and refusals. No adapter, no network.
import { randomUUID } from 'node:crypto'
import { and, eq } from 'drizzle-orm'
import { buildListingPayload, payloadHash, payloadToJson } from '@marketplace/domain'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import {
  applyReconcileFindings, claimReconcileRun, finishReconcileRun, listDifferences, loadReconcileSubject, previewResolution, readMaterialContent, readRunStatuses, requestReconcileRun, resolveDifference,
  type BaselineSnapshot, type Finding, type RemoteSnapshot,
} from '../src/index.ts'
import { auditLogs, inventoryMovements, listingExternalRefs, listingRevisions, listings, operationIntents, products, reconciliationDifferences, reconciliationRuns } from '../src/schema/index.ts'
import { truncateAllPublicTables, truncateGraphileTables } from '../src/testing.ts'
import { PG, expectDbError, allowSeveralWorkspaces, newAccount, newListing, newProduct, newUser, newWorkspace, openDb, restoreSingleWorkspace } from './helpers.ts'

const { db, pool } = openDb()
const user = { type: 'system' } as const
let ws: Awaited<ReturnType<typeof newWorkspace>>
let userId: string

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

const remoteOf = (over: Partial<RemoteSnapshot> = {}): RemoteSnapshot => ({ state: 'active', revision: 'r2', quantity: 1, title: 'Remote title', priceMinor: '1999', currency: 'EUR', offerId: 'OF1', ...over })
const baselineOf = (over: Partial<BaselineSnapshot> = {}): BaselineSnapshot => ({ state: 'active', desiredState: 'active', revision: 'r1', quantity: 1, title: 'Lamp', priceMinor: '1999', currency: 'EUR', ...over })

async function approve(listingId: string, productId: string, n = 1): Promise<string> {
  const [product] = await db.select().from(products).where(eq(products.id, productId))
  const [listing] = await db.select().from(listings).where(eq(listings.id, listingId))
  const payload = buildListingPayload(await readMaterialContent(db, product!), listing!.overrides as Record<string, never>)
  const [row] = await db.insert(listingRevisions).values({
    workspaceId: ws.id, listingId, revisionNumber: n, productVersion: product!.version, payload: payloadToJson(payload), schemaVersion: 1, payloadHash: payloadHash(payload), approvedBy: userId, approvedAt: new Date(),
  }).returning()
  return row!.id
}

/** A published listing: product with price, an enabled account, a live local listing linked to remote id L1 at revision r1 and its approved, published revision. */
async function seed(over: { listing?: Partial<typeof listings.$inferInsert>; stock?: number; accountId?: string; productId?: string; ext?: string } = {}) {
  const product = over.productId ? (await db.select().from(products).where(eq(products.id, over.productId)))[0]! : await newProduct(db, ws.id, { title: 'Lamp', defaultPriceMinor: 1999n, category: 'cat-lamps', condition: 'used', onHand: over.stock ?? 2 })
  const account = over.accountId ? (await pool.query('select * from marketplace_accounts where id = $1', [over.accountId])).rows[0] : await newAccount(db, ws.id, { enabled: true })
  const accountId = over.accountId ?? account.id
  const listing = await newListing(db, ws.id, product.id, accountId, {
    observedState: 'active', desiredState: 'active', externalListingId: over.ext ?? 'L1', externalOfferId: `OF-${over.ext ?? 'L1'}`, remoteRevision: 'r1', observedQuantity: 1, ...over.listing,
  })
  const revisionId = await approve(listing.id, product.id)
  await db.update(listings).set({ publishedRevisionId: revisionId }).where(eq(listings.id, listing.id))
  return { product, accountId, listing: (await row(listing.id)), revisionId }
}
const row = async (id: string) => (await db.select().from(listings).where(eq(listings.id, id)))[0]!
const diffs = (accountId?: string) => db.select().from(reconciliationDifferences).where(accountId ? eq(reconciliationDifferences.accountId, accountId) : undefined)
const diffFinding = (s: Awaited<ReturnType<typeof seed>>, over: Partial<Extract<Finding, { type: 'difference' }>> = {}): Finding => ({
  type: 'difference', kind: 'external_edit', listingId: s.listing.id, listingVersion: s.listing.version, externalListingId: 'L1', fields: ['title', 'revision'], remote: remoteOf(), baseline: baselineOf(), ...over,
})
const apply = (accountId: string, findings: Finding[], remoteIds: Set<string> | null = new Set(['L1'])) => applyReconcileFindings(db, { workspaceId: ws.id, accountId, findings, remoteIds })
const stockOf = async (productId: string) => (await db.select({ onHand: products.onHand, reserved: products.reserved }).from(products).where(eq(products.id, productId)))[0]!

describe('the run lease and status', () => {
  it('one claim wins; a second is busy; finishing frees it; the claim fences the finish', async () => {
    const account = await newAccount(db, ws.id, { enabled: true })
    const a = await claimReconcileRun(db, { workspaceId: ws.id, accountId: account.id })
    expect(a.kind).toBe('claimed')
    expect(await claimReconcileRun(db, { workspaceId: ws.id, accountId: account.id })).toEqual({ kind: 'busy' })
    expect((await readRunStatuses(db, ws.id))[0]).toMatchObject({ status: 'running', running: true })
    if (a.kind !== 'claimed') throw new Error('x')
    expect(await finishReconcileRun(db, { workspaceId: ws.id, accountId: account.id, claim: randomUUID(), status: 'succeeded', code: 'ok', counts: {} })).toBe(false)
    expect(await finishReconcileRun(db, { workspaceId: ws.id, accountId: account.id, claim: a.claim, status: 'succeeded', code: 'ok', counts: { remote: 3 } })).toBe(true)
    expect(await finishReconcileRun(db, { workspaceId: ws.id, accountId: account.id, claim: a.claim, status: 'succeeded', code: 'ok', counts: {} })).toBe(false)
    const status = (await readRunStatuses(db, ws.id))[0]!
    expect(status).toMatchObject({ status: 'succeeded', lastCode: 'ok', counts: { remote: 3 }, running: false })
    expect(status.lastSuccessAt).not.toBeNull()
    expect((await claimReconcileRun(db, { workspaceId: ws.id, accountId: account.id })).kind).toBe('claimed')
  })
  it('two simultaneous claims have exactly one winner', async () => {
    const account = await newAccount(db, ws.id, { enabled: true })
    const all = await Promise.all(Array.from({ length: 6 }, () => claimReconcileRun(db, { workspaceId: ws.id, accountId: account.id })))
    expect(all.filter((r) => r.kind === 'claimed')).toHaveLength(1)
    expect(all.filter((r) => r.kind === 'busy')).toHaveLength(5)
  })
  it('takes over an expired lease, keeps a failed run out of lastSuccessAt, and refuses an account of another workspace', async () => {
    const account = await newAccount(db, ws.id, { enabled: true })
    const first = await claimReconcileRun(db, { workspaceId: ws.id, accountId: account.id })
    expect((await claimReconcileRun(db, { workspaceId: ws.id, accountId: account.id, leaseMs: 0 })).kind).toBe('claimed')
    expect(first.kind).toBe('claimed')
    expect(await claimReconcileRun(db, { workspaceId: randomUUID(), accountId: account.id })).toEqual({ kind: 'not_found' })
    const [r] = await db.select().from(reconciliationRuns)
    await finishReconcileRun(db, { workspaceId: ws.id, accountId: account.id, claim: r!.claim!, status: 'failed', code: 'rate_limited', counts: {} })
    expect((await readRunStatuses(db, ws.id))[0]).toMatchObject({ status: 'failed', lastCode: 'rate_limited', lastSuccessAt: null })
  })
  it('a request queues ONE job per account however often it is made, stamps the request, audits, and refuses another workspace', async () => {
    const account = await newAccount(db, ws.id, { enabled: true })
    expect(await requestReconcileRun(db, { workspaceId: ws.id, accountId: account.id, actor: { type: 'user', userId } })).toEqual({ outcome: 'queued', alreadyRunning: false })
    await requestReconcileRun(db, { workspaceId: ws.id, accountId: account.id, actor: { type: 'user', userId } })
    const jobs = (await pool.query(`select * from graphile_worker.jobs where task_identifier = 'listing.reconcile_account'`)).rows
    expect(jobs).toHaveLength(1)
    expect(jobs[0].queue_name ?? '').not.toBe('')
    expect(String(jobs[0].queue_name)).toContain('recon:')
    expect((await readRunStatuses(db, ws.id))[0]!.requestedAt).not.toBeNull()
    expect(await db.select().from(auditLogs).where(eq(auditLogs.action, 'reconciliation.requested'))).toHaveLength(2)
    expect(await requestReconcileRun(db, { workspaceId: randomUUID(), accountId: account.id, actor: user })).toEqual({ outcome: 'account_not_found' })
    const claim = await claimReconcileRun(db, { workspaceId: ws.id, accountId: account.id })
    expect(claim).toMatchObject({ kind: 'claimed', requested: true })
    expect(await requestReconcileRun(db, { workspaceId: ws.id, accountId: account.id, actor: user })).toEqual({ outcome: 'queued', alreadyRunning: true })
  })
})

describe('recording findings', () => {
  it('creates a record, flags the listing as drifted and changes nothing else about it', async () => {
    const s = await seed()
    const counts = await apply(s.accountId, [diffFinding(s)])
    expect(counts).toMatchObject({ created: 1, failed: 0 })
    const [d] = await diffs()
    expect(d).toMatchObject({ kind: 'external_edit', status: 'open', fields: ['title', 'revision'], externalListingId: 'L1', listingId: s.listing.id, remoteRevision: 'r2', version: 1 })
    expect(d!.remote).toMatchObject({ title: 'Remote title', revision: 'r2' })
    const after = await row(s.listing.id)
    expect(after).toMatchObject({ drift: true, remoteRevision: 'r1', observedState: 'active', observedQuantity: 1, desiredState: 'active' })
    expect(await db.select().from(operationIntents)).toHaveLength(0)
    expect(await stockOf(s.product.id)).toEqual({ onHand: 2, reserved: 0 })
  })
  it('a repeated run updates instead of duplicating, and moves the version only when the difference itself changed', async () => {
    const s = await seed()
    await apply(s.accountId, [diffFinding(s)])
    const fresh = await row(s.listing.id)
    expect(await apply(s.accountId, [diffFinding(s, { listingVersion: fresh.version })])).toMatchObject({ kept: 1, created: 0 })
    expect((await diffs()).map((d) => d.version)).toEqual([1])
    const again = await row(s.listing.id)
    expect(await apply(s.accountId, [diffFinding(s, { listingVersion: again.version, remote: remoteOf({ revision: 'r3', quantity: 4 }), fields: ['quantity', 'revision'] })])).toMatchObject({ updated: 1 })
    const all = await diffs()
    expect(all).toHaveLength(1)
    expect(all[0]).toMatchObject({ version: 2, remoteRevision: 'r3', fields: ['quantity', 'revision'] })
  })
  it('resolves itself when the difference disappears and clears the flag it set; leaves a flag it did not set alone', async () => {
    const s = await seed()
    await apply(s.accountId, [diffFinding(s)])
    const v = (await row(s.listing.id)).version
    expect(await apply(s.accountId, [{ type: 'consistent', listingId: s.listing.id, listingVersion: v, externalListingId: 'L1', found: true }])).toMatchObject({ resolved: 1 })
    expect((await diffs())[0]).toMatchObject({ status: 'resolved', resolution: 'no_longer_differs' })
    expect((await row(s.listing.id)).drift).toBe(false)
    const lone = await seed({ ext: 'L9', listing: { drift: true } })
    await apply(lone.accountId, [{ type: 'consistent', listingId: lone.listing.id, listingVersion: lone.listing.version, externalListingId: 'L9', found: true }])
    expect((await row(lone.listing.id)).drift).toBe(true)
  })
  it('skips a listing that moved since it was read (version) or has an operation in flight, and writes nothing for it', async () => {
    const s = await seed()
    await db.update(listings).set({ operationState: 'updating' }).where(eq(listings.id, s.listing.id))
    expect(await apply(s.accountId, [diffFinding(s)])).toMatchObject({ raced: 1, created: 0 })
    await db.update(listings).set({ operationState: 'idle', title: undefined } as never).where(eq(listings.id, s.listing.id)).catch(() => undefined)
    await db.update(listings).set({ version: 5 }).where(eq(listings.id, s.listing.id))
    expect(await apply(s.accountId, [diffFinding(s)])).toMatchObject({ raced: 1 })
    expect(await diffs()).toHaveLength(0)
    expect((await row(s.listing.id)).drift).toBe(false)
  })
  it('an ignored difference stays ignored while the remote revision is the same and returns when it changes', async () => {
    const s = await seed()
    await apply(s.accountId, [diffFinding(s)])
    const [d] = await diffs()
    expect((await resolveDifference(db, { workspaceId: ws.id, differenceId: d!.id, expectedVersion: d!.version, choice: 'ignore', ignoreReason: 'decide_later', actor: user })).outcome).toBe('resolved')
    let v = (await row(s.listing.id)).version
    expect(await apply(s.accountId, [diffFinding(s, { listingVersion: v })])).toMatchObject({ kept: 1 })
    expect((await diffs())[0]!.status).toBe('ignored')
    expect((await row(s.listing.id)).drift).toBe(false)
    v = (await row(s.listing.id)).version
    expect(await apply(s.accountId, [diffFinding(s, { listingVersion: v, remote: remoteOf({ revision: 'r3' }) })])).toMatchObject({ reopened: 1 })
    expect((await diffs())[0]).toMatchObject({ status: 'open', reopenCount: 1, ignoreReason: null, remoteRevision: 'r3' })
    expect((await row(s.listing.id)).drift).toBe(true)
  })
  it('missing and unknown records: unknown never sets drift, missing does, and neither touches the observed state', async () => {
    const s = await seed()
    const u = await seed({ ext: 'L2', accountId: s.accountId })
    await apply(s.accountId, [
      { type: 'missing', listingId: s.listing.id, listingVersion: s.listing.version, externalListingId: 'L1', baseline: baselineOf() },
      { type: 'unknown', listingId: u.listing.id, listingVersion: u.listing.version, externalListingId: 'L2', detailCode: 'unavailable' },
    ], new Set())
    const all = await diffs()
    expect(all.map((d) => d.kind).sort()).toEqual(['remote_missing', 'unknown'])
    expect(all.find((d) => d.kind === 'unknown')!.detailCode).toBe('unavailable')
    expect(await row(s.listing.id)).toMatchObject({ drift: true, observedState: 'active' })
    expect(await row(u.listing.id)).toMatchObject({ drift: false, observedState: 'active' })
  })
  it('orphans: recorded without a listing, closed only when the enumeration was complete and they are gone, never by an incomplete run', async () => {
    const account = await newAccount(db, ws.id, { enabled: true })
    await apply(account.id, [{ type: 'orphan', externalListingId: 'X1', remote: remoteOf() }, { type: 'orphan', externalListingId: 'X2', remote: remoteOf() }], new Set(['X1', 'X2']))
    expect((await diffs()).map((d) => [d.kind, d.listingId, d.status])).toEqual([['orphan_remote', null, 'open'], ['orphan_remote', null, 'open']])
    await apply(account.id, [], null)
    expect((await diffs()).every((d) => d.status === 'open')).toBe(true)
    expect(await apply(account.id, [], new Set(['X1']))).toMatchObject({ resolved: 1 })
    const byId = Object.fromEntries((await diffs()).map((d) => [d.externalListingId, d.status]))
    expect(byId).toEqual({ X1: 'open', X2: 'resolved' })
  })
  it('an orphan finding for an id a local listing already has is skipped, and a record whose listing changed its remote id is closed', async () => {
    const s = await seed()
    expect(await apply(s.accountId, [{ type: 'orphan', externalListingId: 'L1', remote: remoteOf() }])).toMatchObject({ raced: 1 })
    await apply(s.accountId, [diffFinding(s)])
    await db.update(listings).set({ externalListingId: 'L7' }).where(eq(listings.id, s.listing.id))
    expect(await apply(s.accountId, [])).toMatchObject({ resolved: 1 })
    expect((await diffs())[0]!.status).toBe('resolved')
  })
  it('one failing finding is counted and does not stop the others', async () => {
    const s = await seed()
    const bad = diffFinding(s, { fields: ['title'], remote: remoteOf({ revision: 'r5' }) })
    const worse: Finding = { type: 'unknown', listingId: s.listing.id, listingVersion: s.listing.version, externalListingId: 'L1', detailCode: 'NOT A CODE' }
    const counts = await apply(s.accountId, [worse, bad], null)
    expect(counts).toMatchObject({ failed: 1, created: 1 })
  })
})

describe('the comparison baseline', () => {
  it('expects the published revision title and price, and an adopted baseline only while it belongs to the current remote revision', async () => {
    const s = await seed()
    let subject = await loadReconcileSubject(db, ws.id, s.accountId)
    expect(subject!.listings[0]).toMatchObject({ externalListingId: 'L1', expectedTitle: 'Lamp', expectedPrice: { minor: '1999', currency: 'EUR' }, existing: null })
    await db.update(listings).set({ reconciledBaseline: { revision: 'r1', title: 'Adopted', priceMinor: '2500', currency: 'EUR' } }).where(eq(listings.id, s.listing.id))
    subject = await loadReconcileSubject(db, ws.id, s.accountId)
    expect(subject!.listings[0]).toMatchObject({ expectedTitle: 'Adopted', expectedPrice: { minor: '2500', currency: 'EUR' } })
    await db.update(listings).set({ remoteRevision: 'r9' }).where(eq(listings.id, s.listing.id))
    subject = await loadReconcileSubject(db, ws.id, s.accountId)
    expect(subject!.listings[0]!.expectedTitle).toBe('Lamp')
    expect([...subject!.knownExternalIds].sort()).toEqual(['L1', 'OF-L1'])
  })
  it('is scoped to the workspace and the account, and lists existing differences with the listing', async () => {
    const s = await seed()
    const other = await seed({ ext: 'M1' })
    expect((await loadReconcileSubject(db, randomUUID(), s.accountId))).toBeNull()
    expect((await loadReconcileSubject(db, ws.id, s.accountId))!.listings.map((l) => l.externalListingId)).toEqual(['L1'])
    expect(other.accountId).not.toBe(s.accountId)
    await apply(s.accountId, [diffFinding(s)])
    expect((await loadReconcileSubject(db, ws.id, s.accountId))!.listings[0]!.existing).toMatchObject({ kind: 'external_edit', status: 'open' })
  })
})

describe('listing and reading differences', () => {
  it('filters by account, kind and status, paginates, and shows the product', async () => {
    const s = await seed()
    const t = await seed({ ext: 'L2' })
    await apply(s.accountId, [diffFinding(s), { type: 'orphan', externalListingId: 'X1', remote: remoteOf() }], new Set(['L1', 'X1']))
    await apply(t.accountId, [diffFinding(t, { externalListingId: 'L2', listingId: t.listing.id, listingVersion: t.listing.version })], null)
    const all = await listDifferences(db, { workspaceId: ws.id, limit: 10, offset: 0 })
    expect(all.total).toBe(3)
    expect((await listDifferences(db, { workspaceId: ws.id, accountId: s.accountId, limit: 10, offset: 0 })).total).toBe(2)
    expect((await listDifferences(db, { workspaceId: ws.id, kind: 'orphan_remote', limit: 10, offset: 0 })).rows).toHaveLength(1)
    expect((await listDifferences(db, { workspaceId: ws.id, status: 'resolved', limit: 10, offset: 0 })).total).toBe(0)
    const page = await listDifferences(db, { workspaceId: ws.id, limit: 2, offset: 2 })
    expect(page.rows).toHaveLength(1)
    expect(all.rows.find((r) => r.listingId === s.listing.id)).toMatchObject({ productSku: s.product.sku, productTitle: 'Lamp', accountName: 'Mock shop' })
    expect((await listDifferences(db, { workspaceId: randomUUID(), limit: 10, offset: 0 })).total).toBe(0)
  })
})

describe('resolution: preview, then explicit choice', () => {
  async function open(over: Parameters<typeof seed>[0] = {}, finding: Partial<Extract<Finding, { type: 'difference' }>> = {}) {
    const s = await seed(over)
    await apply(s.accountId, [diffFinding(s, finding)])
    const [d] = await db.select().from(reconciliationDifferences).where(eq(reconciliationDifferences.listingId, s.listing.id))
    return { s, d: d! }
  }
  const resolve = (d: { id: string; version: number }, over: Partial<Parameters<typeof resolveDifference>[1]> = {}) =>
    resolveDifference(db, { workspaceId: ws.id, differenceId: d.id, expectedVersion: d.version, choice: 'adopt', actor: { type: 'user', userId }, ...over })

  it('preview describes effect and risk, never writes, and says what would be refused', async () => {
    const { s, d } = await open()
    const before = await row(s.listing.id)
    const p = await previewResolution(db, { workspaceId: ws.id, differenceId: d.id, choice: 'adopt' })
    expect(p).toMatchObject({ found: true, allowed: true, refusal: null, effect: 'local_takes_remote_values', remoteWrite: false, touchesStock: false, risk: 'low', version: 1, after: { state: 'active', title: 'Remote title', quantity: 1 } })
    const push = await previewResolution(db, { workspaceId: ws.id, differenceId: d.id, choice: 'push_local' })
    expect(push).toMatchObject({ remoteWrite: true, risk: 'high', refusal: 'nothing_to_push', warnings: ['overwrites_remote_edit'] })
    expect(await previewResolution(db, { workspaceId: ws.id, differenceId: d.id, choice: 'mark_missing' })).toMatchObject({ allowed: false, refusal: 'choice_not_allowed', effect: null })
    expect(await previewResolution(db, { workspaceId: ws.id, differenceId: randomUUID(), choice: 'adopt' })).toEqual({ found: false })
    expect(await previewResolution(db, { workspaceId: randomUUID(), differenceId: d.id, choice: 'adopt' })).toEqual({ found: false })
    expect(await previewResolution(db, { workspaceId: ws.id, differenceId: 'nope', choice: 'adopt' })).toEqual({ found: false })
    expect(await row(s.listing.id)).toEqual(before)
    expect(await db.select().from(operationIntents)).toHaveLength(0)
  })

  it('adopt (external edit): the listing takes the remote values as its baseline, drift clears, stock and intents untouched, one audit event; a repeat is idempotent', async () => {
    const { s, d } = await open({}, { remote: remoteOf({ state: 'active', quantity: 7, revision: 'r4', priceMinor: '2500' }) })
    const r = await resolve(d)
    expect(r).toMatchObject({ outcome: 'resolved', code: null, intentId: null })
    expect(await row(s.listing.id)).toMatchObject({ remoteRevision: 'r4', observedQuantity: 7, observedState: 'active', desiredState: 'active', drift: false, priceMinor: 2500n, currency: 'EUR' })
    expect((await row(s.listing.id)).reconciledBaseline).toEqual({ revision: 'r4', title: 'Remote title', priceMinor: '2500', currency: 'EUR' })
    expect(await stockOf(s.product.id)).toEqual({ onHand: 2, reserved: 0 })
    expect(await db.select().from(inventoryMovements)).toHaveLength(0)
    expect(await db.select().from(operationIntents)).toHaveLength(0)
    expect((await diffs())[0]).toMatchObject({ status: 'resolved', resolution: 'adopt', version: 2 })
    expect(await db.select().from(auditLogs).where(eq(auditLogs.action, 'reconciliation.adopt'))).toHaveLength(1)
    expect(await resolve(d)).toMatchObject({ outcome: 'already_resolved' })
    expect(await db.select().from(auditLogs).where(eq(auditLogs.action, 'reconciliation.adopt'))).toHaveLength(1)
    // a different choice on a finished difference is refused
    expect(await resolve({ id: d.id, version: 2 }, { choice: 'ignore', ignoreReason: 'other' })).toMatchObject({ outcome: 'refused', code: 'not_open' })
    // the adopted baseline is what the next comparison expects
    const subject = await loadReconcileSubject(db, ws.id, s.accountId)
    expect(subject!.listings[0]).toMatchObject({ expectedTitle: 'Remote title', expectedPrice: { minor: '2500', currency: 'EUR' }, remoteRevision: 'r4' })
  })

  it('adopt follows the remote state: an ended remote listing makes the local one inactive', async () => {
    const { s, d } = await open({}, { fields: ['state', 'revision'], remote: remoteOf({ state: 'inactive' }) })
    await resolve(d)
    expect(await row(s.listing.id)).toMatchObject({ observedState: 'inactive', desiredState: 'inactive', drift: false })
  })

  it('refuses a resolution made against a difference that moved since the preview, and one for another workspace', async () => {
    const { s, d } = await open()
    const v = (await row(s.listing.id)).version
    await apply(s.accountId, [diffFinding(s, { listingVersion: v, remote: remoteOf({ revision: 'r9' }) })])
    expect(await resolve(d)).toMatchObject({ outcome: 'refused', code: 'stale_difference' })
    expect((await diffs())[0]!.status).toBe('open')
    expect(await resolveDifference(db, { workspaceId: randomUUID(), differenceId: d.id, expectedVersion: 2, choice: 'adopt', actor: user })).toMatchObject({ outcome: 'refused', code: 'not_found' })
    expect(await resolveDifference(db, { workspaceId: ws.id, differenceId: 'bad', expectedVersion: 1, choice: 'adopt', actor: user })).toMatchObject({ code: 'not_found' })
    expect(await resolve({ id: d.id, version: 2 }, { choice: 'mark_missing' })).toMatchObject({ code: 'choice_not_allowed' })
  })

  it('refuses while the listing has a command in flight (a resolution racing a run or a command)', async () => {
    const { s, d } = await open()
    await db.update(listings).set({ operationState: 'updating' }).where(eq(listings.id, s.listing.id))
    expect(await resolve(d)).toMatchObject({ outcome: 'refused', code: 'listing_busy' })
    expect(await previewResolution(db, { workspaceId: ws.id, differenceId: d.id, choice: 'adopt' })).toMatchObject({ refusal: 'listing_busy', allowed: false })
  })

  it('warns about duplicate exposure and needs it acknowledged before adopting a live listing of a product that is live elsewhere', async () => {
    const { s, d } = await open()
    const other = await newAccount(db, ws.id, { enabled: true })
    await newListing(db, ws.id, s.product.id, other.id, { observedState: 'active', desiredState: 'active', externalListingId: 'Z9' })
    const p = await previewResolution(db, { workspaceId: ws.id, differenceId: d.id, choice: 'adopt' })
    expect(p).toMatchObject({ needsAcknowledgement: true, warnings: ['duplicate_exposure'] })
    expect(await resolve(d)).toMatchObject({ outcome: 'refused', code: 'duplicate_exposure_unacknowledged' })
    expect((await diffs())[0]!.status).toBe('open')
    expect(await resolve(d, { acknowledgeDuplicateExposure: true })).toMatchObject({ outcome: 'resolved', warnings: ['duplicate_exposure'] })
  })

  it('ignore needs a fixed reason, records it, clears the flag and never touches the listing content', async () => {
    const { s, d } = await open()
    expect(await resolve(d, { choice: 'ignore' })).toMatchObject({ code: 'ignore_reason_required' })
    expect(await resolve(d, { choice: 'ignore', ignoreReason: 'handled_elsewhere' })).toMatchObject({ outcome: 'resolved' })
    expect((await diffs())[0]).toMatchObject({ status: 'ignored', resolution: 'ignore', ignoreReason: 'handled_elsewhere', ignoredRevision: 'r2' })
    expect(await row(s.listing.id)).toMatchObject({ drift: false, remoteRevision: 'r1' })
  })

  it('withdraw queues the delist through the command machinery with the previewed revision as the expectation; the intent and job exist, nothing is written remotely', async () => {
    const { s, d } = await open({}, { remote: remoteOf({ revision: 'r6' }) })
    const p = await previewResolution(db, { workspaceId: ws.id, differenceId: d.id, choice: 'withdraw' })
    expect(p).toMatchObject({ effect: 'queue_delist', remoteWrite: true, risk: 'medium', blocks: [], warnings: ['ends_live_listing'] })
    const r = await resolve(d, { choice: 'withdraw' })
    expect(r).toMatchObject({ outcome: 'resolved', blocks: [] })
    expect(r.intentId).not.toBeNull()
    const [intent] = await db.select().from(operationIntents)
    expect(intent).toMatchObject({ operationType: 'listing.delist', status: 'pending', listingId: s.listing.id })
    expect(await row(s.listing.id)).toMatchObject({ remoteRevision: 'r6', operationState: 'delisting', desiredState: 'inactive', drift: false })
    expect((await pool.query(`select * from graphile_worker.jobs where task_identifier = 'listing.delist'`)).rows).toHaveLength(1)
    expect(await resolve(d, { choice: 'withdraw' })).toMatchObject({ outcome: 'already_resolved' })
    expect(await stockOf(s.product.id)).toEqual({ onHand: 2, reserved: 0 })
  })

  it('withdraw of a listing that is not live at the marketplace is refused (preview and resolution agree), with the command block codes, and nothing changes', async () => {
    const { s, d } = await open({}, { fields: ['state', 'revision'], remote: remoteOf({ state: 'sold', revision: 'r6' }) })
    const p = await previewResolution(db, { workspaceId: ws.id, differenceId: d.id, choice: 'withdraw' })
    expect(p).toMatchObject({ allowed: false, refusal: 'command_refused', blocks: [{ code: 'not_active' }] })
    const r = await resolve(d, { choice: 'withdraw' })
    expect(r).toMatchObject({ outcome: 'refused', code: 'command_refused', blocks: [{ code: 'not_active' }] })
    expect(await db.select().from(operationIntents)).toHaveLength(0)
    expect((await diffs())[0]!.status).toBe('open')
    expect(await row(s.listing.id)).toMatchObject({ remoteRevision: 'r1', drift: true, operationState: 'idle' })
  })

  it('push_local: refused as nothing_to_push while the published revision is the latest; with a newer approved revision it queues an update that expects the previewed revision', async () => {
    const { s, d } = await open({}, { remote: remoteOf({ revision: 'r6', title: 'Edited at provider' }) })
    expect(await resolve(d, { choice: 'push_local' })).toMatchObject({ outcome: 'refused', code: 'nothing_to_push' })
    expect(await db.select().from(operationIntents)).toHaveLength(0)
    expect(await row(s.listing.id)).toMatchObject({ remoteRevision: 'r1', drift: true })
    await approve(s.listing.id, s.product.id, 2)
    const p = await previewResolution(db, { workspaceId: ws.id, differenceId: d.id, choice: 'push_local' })
    expect(p).toMatchObject({ refusal: null, effect: 'queue_update_to_latest_revision', blocks: [] })
    const r = await resolve(d, { choice: 'push_local' })
    expect(r).toMatchObject({ outcome: 'resolved' })
    expect((await db.select().from(operationIntents))[0]).toMatchObject({ operationType: 'listing.update', status: 'pending' })
    expect(await row(s.listing.id)).toMatchObject({ remoteRevision: 'r6', operationState: 'updating', drift: false })
  })

  it('remote_missing: mark_missing makes the listing inactive locally (a confirmed absence, explicit), the product follows, push_local is not offered', async () => {
    const s = await seed()
    await db.update(products).set({ status: 'LISTED' }).where(eq(products.id, s.product.id))
    await apply(s.accountId, [{ type: 'missing', listingId: s.listing.id, listingVersion: s.listing.version, externalListingId: 'L1', baseline: baselineOf() }], new Set())
    const [d] = await diffs()
    expect(await previewResolution(db, { workspaceId: ws.id, differenceId: d!.id, choice: 'push_local' })).toMatchObject({ allowed: false })
    expect(await previewResolution(db, { workspaceId: ws.id, differenceId: d!.id, choice: 'mark_missing' })).toMatchObject({ effect: 'mark_listing_inactive_locally', remoteWrite: false })
    expect(await resolve(d!, { choice: 'mark_missing' })).toMatchObject({ outcome: 'resolved' })
    expect(await row(s.listing.id)).toMatchObject({ observedState: 'inactive', desiredState: 'inactive', drift: false, observedQuantity: null })
    expect((await db.select().from(products).where(eq(products.id, s.product.id)))[0]!.status).toBe('UNLISTED')
    expect(await stockOf(s.product.id)).toEqual({ onHand: 2, reserved: 0 })
    // the listing no longer matters, so a later run with the same absence records nothing new
    expect(await resolve(d!, { choice: 'mark_missing' })).toMatchObject({ outcome: 'already_resolved' })
  })

  describe('orphans', () => {
    async function orphan(remote: Partial<RemoteSnapshot> = {}) {
      const account = await newAccount(db, ws.id, { enabled: true })
      await apply(account.id, [{ type: 'orphan', externalListingId: 'X1', remote: remoteOf(remote) }], new Set(['X1']))
      const [d] = await diffs(account.id)
      return { account, d: d! }
    }
    it('adopt needs a product the owner picks; refuses an unknown product, a product of another workspace and one already linked on the account', async () => {
      const { account, d } = await orphan()
      expect(await resolve(d)).toMatchObject({ code: 'product_required' })
      expect(await resolve(d, { productId: randomUUID() })).toMatchObject({ code: 'product_not_found' })
      expect(await resolve(d, { productId: 'nope' })).toMatchObject({ code: 'product_not_found' })
      const product = await newProduct(db, ws.id, { onHand: 3 })
      await newListing(db, ws.id, product.id, account.id, { externalListingId: 'Q1' })
      expect(await resolve(d, { productId: product.id })).toMatchObject({ code: 'listing_exists' })
      expect(await previewResolution(db, { workspaceId: ws.id, differenceId: d.id, choice: 'adopt' })).toMatchObject({ needsProduct: true, refusal: 'product_required', effect: 'create_local_listing_from_remote' })
    })
    it('adopt creates the local listing linked by external id (and the references), with no stock movement and the product following the live listing', async () => {
      const { account, d } = await orphan({ quantity: 9, priceMinor: '3000' })
      const product = await newProduct(db, ws.id, { onHand: 3 })
      const r = await resolve(d, { productId: product.id })
      expect(r).toMatchObject({ outcome: 'resolved' })
      const [listing] = await db.select().from(listings).where(and(eq(listings.accountId, account.id), eq(listings.externalListingId, 'X1')))
      expect(listing).toMatchObject({ productId: product.id, externalOfferId: 'OF1', remoteRevision: 'r2', observedState: 'active', desiredState: 'active', observedQuantity: 9, priceMinor: 3000n, operationState: 'idle', drift: false })
      expect(r.listingId).toBe(listing!.id)
      expect((await db.select().from(reconciliationDifferences))[0]).toMatchObject({ status: 'resolved', resolution: 'adopt', listingId: listing!.id })
      expect((await db.select({ t: listingExternalRefs.refType, r: listingExternalRefs.reference }).from(listingExternalRefs)).sort((a, b) => a.t.localeCompare(b.t))).toEqual([{ t: 'listing_id', r: 'X1' }, { t: 'offer_id', r: 'OF1' }])
      expect(await stockOf(product.id)).toEqual({ onHand: 3, reserved: 0 })
      expect(await db.select().from(inventoryMovements)).toHaveLength(0)
      expect(await db.select().from(operationIntents)).toHaveLength(0)
      expect((await db.select().from(products).where(eq(products.id, product.id)))[0]!.status).toBe('LISTED')
    })
    it('adopt with stock zero warns; withdraw creates the listing and queues the delist (no duplicate-exposure acknowledgement needed)', async () => {
      const { d } = await orphan()
      const product = await newProduct(db, ws.id, { onHand: 0 })
      expect(await previewResolution(db, { workspaceId: ws.id, differenceId: d.id, choice: 'adopt', productId: product.id })).toMatchObject({ warnings: ['no_stock_available', 'listing_goes_live_locally'] })
      const p = await previewResolution(db, { workspaceId: ws.id, differenceId: d.id, choice: 'withdraw', productId: product.id })
      expect(p).toMatchObject({ effect: 'create_local_listing_then_delist', remoteWrite: true, refusal: null })
      const r = await resolve(d, { choice: 'withdraw', productId: product.id })
      expect(r).toMatchObject({ outcome: 'resolved' })
      expect(r.intentId).not.toBeNull()
      expect((await db.select().from(operationIntents))[0]).toMatchObject({ operationType: 'listing.delist', listingId: r.listingId })
    })
    it('ignore needs no product; an orphan cannot be marked missing or pushed', async () => {
      const { d } = await orphan()
      expect(await resolve(d, { choice: 'push_local' })).toMatchObject({ code: 'choice_not_allowed' })
      expect(await resolve(d, { choice: 'ignore', ignoreReason: 'not_mine' })).toMatchObject({ outcome: 'resolved' })
      expect((await diffs())[0]).toMatchObject({ status: 'ignored', ignoreReason: 'not_mine' })
    })
    it('two simultaneous adoptions of one orphan produce one listing', async () => {
      const { d } = await orphan()
      const a = await newProduct(db, ws.id, { onHand: 1 })
      const b = await newProduct(db, ws.id, { onHand: 1 })
      const results = await Promise.all([resolve(d, { productId: a.id }), resolve(d, { productId: b.id })])
      expect(results.map((r) => r.outcome).sort()).toEqual(['already_resolved', 'resolved'])
      expect(await db.select().from(listings)).toHaveLength(1)
    })
  })

  it('a resolution in another workspace cannot reach this one (single-workspace guard lifted for the check)', async () => {
    await allowSeveralWorkspaces(pool)
    try {
      const other = await newWorkspace(db)
      const { d } = await open()
      expect(await resolveDifference(db, { workspaceId: other.id, differenceId: d.id, expectedVersion: d.version, choice: 'adopt', actor: user })).toMatchObject({ code: 'not_found' })
      expect((await listDifferences(db, { workspaceId: other.id, limit: 10, offset: 0 })).total).toBe(0)
    } finally {
      await truncateAllPublicTables(pool)
      await restoreSingleWorkspace(pool)
    }
  })
})


describe('constraints (the database refuses what the code never writes)', () => {
  const base = async () => {
    const account = await newAccount(db, ws.id, { enabled: true })
    const product = await newProduct(db, ws.id)
    const listing = await newListing(db, ws.id, product.id, account.id)
    return { account, listing, values: { workspaceId: ws.id, accountId: account.id, externalListingId: 'X', kind: 'orphan_remote' } as typeof reconciliationDifferences.$inferInsert }
  }
  const check = (constraint: string) => ({ code: PG.check, constraint })
  it('differences: vocabularies, shapes, the resolved pair, uniqueness and the account link', async () => {
    const { values } = await base()
    await expectDbError(db.insert(reconciliationDifferences).values({ ...values, kind: 'bogus' }), check('reconciliation_differences_kind_valid'))
    await expectDbError(db.insert(reconciliationDifferences).values({ ...values, status: 'bogus', resolvedAt: new Date() }), check('reconciliation_differences_status_valid'))
    await expectDbError(db.insert(reconciliationDifferences).values({ ...values, status: 'resolved', resolution: 'bogus', resolvedAt: new Date() }), check('reconciliation_differences_resolution_valid'))
    await expectDbError(db.insert(reconciliationDifferences).values({ ...values, ignoreReason: 'bogus' }), check('reconciliation_differences_ignore_reason_valid'))
    await expectDbError(db.insert(reconciliationDifferences).values({ ...values, fields: {} as never }), check('reconciliation_differences_fields_is_array'))
    await expectDbError(db.insert(reconciliationDifferences).values({ ...values, remote: [] as never }), check('reconciliation_differences_remote_is_object'))
    await expectDbError(db.insert(reconciliationDifferences).values({ ...values, baseline: [] as never }), check('reconciliation_differences_baseline_is_object'))
    await expectDbError(db.insert(reconciliationDifferences).values({ ...values, detailCode: 'Not A Code' }), check('reconciliation_differences_detail_code_format'))
    await expectDbError(db.insert(reconciliationDifferences).values({ ...values, status: 'resolved' }), check('reconciliation_differences_resolved_pair'))
    await expectDbError(db.insert(reconciliationDifferences).values({ ...values, reopenCount: -1 }), check('reconciliation_differences_reopen_nonnegative'))
    await db.insert(reconciliationDifferences).values(values)
    await expectDbError(db.insert(reconciliationDifferences).values(values), { code: PG.unique, constraint: 'reconciliation_differences_account_external_unique' })
    await expectDbError(db.insert(reconciliationDifferences).values({ ...values, accountId: randomUUID(), externalListingId: 'Y' }), { code: PG.fk, constraint: 'reconciliation_differences_account_id_marketplace_accounts_id_f' })
  })
  it('runs: one per account, vocabularies, the claim pair and the counts shape', async () => {
    const { values } = await base()
    const run = { workspaceId: ws.id, accountId: values.accountId }
    await expectDbError(db.insert(reconciliationRuns).values({ ...run, status: 'bogus' }), check('reconciliation_runs_status_valid'))
    await expectDbError(db.insert(reconciliationRuns).values({ ...run, lastCode: 'bogus' }), check('reconciliation_runs_last_code_valid'))
    await expectDbError(db.insert(reconciliationRuns).values({ ...run, claim: randomUUID() }), check('reconciliation_runs_claim_pair'))
    await expectDbError(db.insert(reconciliationRuns).values({ ...run, counts: [] as never }), check('reconciliation_runs_counts_is_object'))
    await expectDbError(db.insert(reconciliationRuns).values({ ...run, runCount: -1 }), check('reconciliation_runs_run_count_nonnegative'))
    await db.insert(reconciliationRuns).values(run)
    await expectDbError(db.insert(reconciliationRuns).values(run), { code: PG.unique, constraint: 'reconciliation_runs_account_unique' })
  })
  it('listings: the adopted baseline must be an object', async () => {
    const { listing } = await base()
    await expectDbError(db.update(listings).set({ reconciledBaseline: [] as never }).where(eq(listings.id, listing.id)), check('listings_reconciled_baseline_is_object'))
  })
})

void listingRevisions
