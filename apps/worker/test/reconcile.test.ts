// Reconciliation (task S04) end to end on real PostgreSQL as the app role, driving the M02 mock provider and the M06 ledger mock through `callOperation`.
// The run only READS the provider and only records differences; resolutions queue ordinary listing commands. No real provider, no network, no credentials.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, beforeEach, describe, test } from 'node:test'
import { buildListingPayload, payloadHash, payloadToJson } from '@marketplace/domain'
import type { MarketplaceAdapter } from '@marketplace/integrations'
import { createLedgerProvider, createMockProvider, type MockProvider } from '@marketplace/integrations/mock'
import { claimReconcileRun, listDifferences, listings, previewResolution, products, readMaterialContent, readRunStatuses, requestListingCommands, resolveDifference, type Db } from '@marketplace/db'
import { eq } from 'drizzle-orm'
import type { WorkerServices } from '../src/media/services.ts'
import type { ListingAdapterResolver } from '../src/listings/resolver.ts'
import { reconcileAccount, RECONCILE_MAX_PAGES } from '../src/reconcile/run.ts'
import { ensureReconcileScheduled, listingReconcileSchedule } from '../src/tasks/reconcile.ts'
import { listingDelist, listingPublish } from '../src/tasks/listing-commands.ts'
import { FakeTelegramFileClient } from '../src/telegram/fake-file-client.ts'
import { makeContext } from '../test-support/media.ts'
import { openPools, prepare, skipDb, type Handles } from '../test-support/helpers.ts'

const TITLE = 'Secret brass candle holder'
let h: Handles
let workspaceId: string
let userId: string
let mock: MockProvider
let adapter: MarketplaceAdapter
let services: WorkerServices
const actor = { type: 'system' } as const

before(async () => {
  if (skipDb) return
  await prepare()
  h = openPools()
})
after(async () => {
  await h?.close()
})
beforeEach(async () => {
  if (skipDb) return
  await h.reset()
  await h.owner.query('create unique index if not exists workspaces_single on workspaces ((true))')
  workspaceId = (await h.owner.query(`insert into workspaces (name) values ('reconcile test') returning id`)).rows[0].id as string
  userId = (await h.owner.query(`insert into "user" (name, email) values ('Owner', 'owner-${randomUUID().slice(0, 8)}@example.test') returning id`)).rows[0].id as string
  mock = createMockProvider()
  adapter = mock.adapter
  setServices()
})

const resolverFor = (get: () => MarketplaceAdapter): ListingAdapterResolver => ({
  resolve: async (account) => ({ adapter: get(), ctx: { ...mock.context(), accountId: account.id } }),
})
function setServices(over: Partial<WorkerServices> = {}) {
  services = { storage: null, sweepTmp: null, telegramFiles: new FakeTelegramFileClient(), derive: async () => { throw new Error('not used') }, marketplace: resolverFor(() => adapter), ...over }
}

type Seed = { productId: string; accountId: string; listingId: string; revisionId: string }
async function seedAccount(over: { providerKey?: string; enabled?: boolean; credentialRef?: string | null } = {}): Promise<string> {
  return (await h.owner.query(
    `insert into marketplace_accounts (workspace_id, provider_key, display_name, external_account_id, environment, enabled, credential_ref) values ($1, $2, 'Mock shop', $3, 'mock', $4, $5) returning id`,
    [workspaceId, over.providerKey ?? 'mock', `acct-${randomUUID().slice(0, 8)}`, over.enabled ?? true, over.credentialRef === undefined ? 'mock-ref' : over.credentialRef],
  )).rows[0].id as string
}
async function seedProduct(title = TITLE, stock = 2): Promise<string> {
  const productId = randomUUID()
  await h.owner.query(
    `insert into products (id, workspace_id, sku, original_title, title, description, currency, default_price_minor, category, condition, attributes, on_hand)
     values ($1, $2, $3, 'orig', $4, 'A fine item', 'EUR', 1999, 'cat-lamps', 'used', '{"colour":"red"}', $5)`,
    [productId, workspaceId, `P-${productId.slice(0, 8)}`, title, stock],
  )
  return productId
}
async function approve(listingId: string, productId: string, n = 1): Promise<string> {
  const [product] = await h.appDb.select().from(products).where(eq(products.id, productId))
  const [listing] = await h.appDb.select().from(listings).where(eq(listings.id, listingId))
  const payload = buildListingPayload(await readMaterialContent(h.appDb, product!), listing!.overrides as Record<string, never>)
  return (await h.owner.query(
    `insert into listing_revisions (workspace_id, listing_id, revision_number, product_version, payload, schema_version, payload_hash, approved_by, approved_at) values ($1, $2, $3, $4, $5::jsonb, 1, $6, $7, now()) returning id`,
    [workspaceId, listingId, n, product!.version, JSON.stringify(payloadToJson(payload)), payloadHash(payload), userId],
  )).rows[0].id as string
}
/** A listing PUBLISHED through the real command path against the mock: local and remote agree (observed active, remote revision r1). */
async function published(accountId?: string): Promise<Seed> {
  const acct = accountId ?? (await seedAccount())
  const productId = await seedProduct()
  const listingId = (await h.owner.query(
    `insert into listings (workspace_id, product_id, account_id, overrides, observed_state, desired_state) values ($1, $2, $3, '{"policies":{"shipping":"ship-standard"}}'::jsonb, 'unknown', 'inactive') returning id`,
    [workspaceId, productId, acct],
  )).rows[0].id as string
  const revisionId = await approve(listingId, productId)
  const { results } = await requestListingCommands(h.appDb, { workspaceId, command: 'publish', targets: [{ listingId }], actor })
  const ctx = makeContext(h.appDb, services)
  await listingPublish({ workspaceId, intentId: results[0]!.intentId! }, ctx)
  const row = await listingOf(listingId)
  assert.equal(row.observed_state, 'active')
  return { productId, accountId: acct, listingId, revisionId }
}
const listingOf = async (id: string) => (await h.owner.query('select * from listings where id = $1', [id])).rows[0]
const diffsOf = async () => (await h.owner.query('select * from reconciliation_differences order by created_at, id')).rows
const run = (accountId: string, over: Parameters<typeof makeContext>[2] = {}) => {
  const ctx = makeContext(h.appDb, services, over)
  return reconcileAccount({ workspaceId, accountId }, ctx).then((outcome) => ({ outcome, lines: ctx.lines }))
}
const stock = async (id: string) => (await h.owner.query('select on_hand, reserved, status from products where id = $1', [id])).rows[0]
const remoteSnapshot = () => JSON.stringify(mock.remote.listings().map((l) => ({ ...l, observedAt: '' })))
const status = async () => (await readRunStatuses(h.appDb, workspaceId))[0]!

describe('reconcile_account', { skip: skipDb }, () => {
  test('a clean account records nothing, changes nothing and reports ok', async () => {
    const s = await published()
    const before = { listing: await listingOf(s.listingId), stock: await stock(s.productId), remote: remoteSnapshot() }
    const { outcome, lines } = await run(s.accountId)
    assert.deepEqual(outcome, { code: 'ok', status: 'succeeded' })
    assert.equal((await diffsOf()).length, 0)
    const after = await listingOf(s.listingId)
    assert.equal(after.drift, false)
    assert.equal(after.version, before.listing.version)
    assert.equal(after.remote_revision, before.listing.remote_revision)
    assert.deepEqual(await stock(s.productId), before.stock)
    assert.equal(remoteSnapshot(), before.remote)
    const st = await status()
    assert.equal(st.status, 'succeeded')
    assert.equal(st.lastCode, 'ok')
    assert.equal(st.counts.remote, 1)
    assert.equal(st.counts.consistent, 1)
    assert.ok(st.lastSuccessAt)
    for (const line of lines) assert.ok(!line.includes(TITLE))
  })

  test('an edit made at the provider is recorded as an external edit with the differing fields; nothing is written back; a second run updates, never duplicates', async () => {
    const s = await published()
    const remoteId = mock.remote.listings()[0]!.ref.listingId
    mock.remote.driftListing(remoteId, { title: 'Edited at the marketplace', quantity: 5, price: { minor: '2500', currency: 'EUR' } })
    const remoteBefore = remoteSnapshot()
    const keysBefore = mock.remote.idempotencyKeys().length
    const { outcome } = await run(s.accountId)
    assert.deepEqual(outcome, { code: 'ok', status: 'succeeded' })
    const [d] = await diffsOf()
    assert.equal(d.kind, 'external_edit')
    assert.deepEqual(d.fields, ['title', 'price', 'quantity', 'revision'])
    assert.equal(d.status, 'open')
    assert.equal(d.remote.title, 'Edited at the marketplace')
    assert.equal(d.baseline.title, TITLE)
    const listing = await listingOf(s.listingId)
    assert.equal(listing.drift, true)
    assert.equal(listing.remote_revision, 'r1')
    assert.equal(listing.observed_quantity, 2)
    assert.equal(remoteSnapshot(), remoteBefore)
    assert.equal(mock.remote.idempotencyKeys().length, keysBefore)
    assert.equal((await h.owner.query('select count(*)::int as n from operation_intents')).rows[0].n, 1)
    await run(s.accountId)
    const again = await diffsOf()
    assert.equal(again.length, 1)
    assert.equal(again[0].version, d.version)
    assert.deepEqual(await stock(s.productId), { on_hand: 2, reserved: 0, status: 'LISTED' })
  })

  test('orphans: a live listing nobody here owns is recorded; an ended one is history and is not', async () => {
    const s = await published()
    const live = mock.remote.seedListing()
    mock.remote.seedListing({}, 'inactive')
    const draft = mock.remote.seedListing({}, 'draft')
    const { outcome } = await run(s.accountId)
    assert.equal(outcome.status, 'succeeded')
    const rows = await diffsOf()
    assert.deepEqual(rows.map((r) => r.kind).sort(), ['orphan_remote', 'orphan_remote'])
    assert.deepEqual(rows.map((r) => r.external_listing_id).sort(), [live, draft].sort())
    assert.ok(rows.every((r) => r.listing_id === null))
    assert.equal((await status()).counts.orphansEnded, 1)
    // an orphan that disappears closes itself on the next complete run
    mock.remote.deleteListing(live)
    await run(s.accountId)
    assert.deepEqual((await diffsOf()).map((r) => r.status).sort(), ['open', 'resolved'])
  })

  test('missing: verified by the provider before it counts; an unreadable item is UNKNOWN and never missing or inactive', async () => {
    const s = await published()
    const t = await published(s.accountId)
    const [a, b] = mock.remote.listings().map((l) => l.ref.listingId)
    mock.remote.deleteListing(a!)
    mock.remote.deleteListing(b!)
    // one of the two cannot be read right now
    const unreadable = (await h.owner.query('select external_listing_id from listings where id = $1', [t.listingId])).rows[0].external_listing_id as string
    mock.remote.failReconcileItem('listing', unreadable)
    const { outcome } = await run(s.accountId)
    assert.deepEqual(outcome, { code: 'partial', status: 'partial' })
    const rows = await diffsOf()
    assert.deepEqual(rows.map((r) => r.kind).sort(), ['remote_missing', 'unknown'])
    const unknown = rows.find((r) => r.kind === 'unknown')!
    assert.equal(unknown.detail_code, 'unavailable')
    assert.equal(unknown.listing_id, t.listingId)
    const l = await listingOf(t.listingId)
    assert.equal(l.observed_state, 'active')
    assert.equal(l.drift, false)
    assert.equal((await listingOf(s.listingId)).drift, true)
    assert.equal((await listingOf(s.listingId)).observed_state, 'active')
    assert.equal((await status()).lastCode, 'partial')
  })

  test('pagination: several pages, short pages, an expired cursor (restart) and edge cases still see every listing', async () => {
    const s = await published()
    for (let i = 0; i < 130; i += 1) mock.remote.seedListing()
    mock.scenarios.add({ operation: 'listing.list', fault: { kind: 'short_page', size: 7 }, times: 3 })
    mock.scenarios.add({ operation: 'listing.list', fault: { kind: 'cursor_expired' }, calls: [5] })
    const { outcome } = await run(s.accountId)
    assert.equal(outcome.status, 'succeeded')
    const rows = await diffsOf()
    assert.equal(rows.length, 130)
    assert.ok(mock.scenarios.fired.some((f) => f.kind === 'cursor_expired'))
    assert.ok((await status()).counts.pages! >= 2)
    assert.equal((await listingOf(s.listingId)).drift, false)
  })

  test('an enumeration that cannot finish ends the run with a fixed code and concludes nothing (no missing, no orphan, no resolve)', async () => {
    const s = await published()
    const orphan = mock.remote.seedListing()
    await run(s.accountId)
    assert.equal((await diffsOf()).length, 1)
    // cursor expired every time: the run gives up after its restarts
    for (let i = 0; i < 120; i += 1) mock.remote.seedListing()
    mock.scenarios.add({ operation: 'listing.list', fault: { kind: 'cursor_expired' }, times: Infinity })
    let out = await run(s.accountId)
    assert.deepEqual(out.outcome, { code: 'cursor_expired', status: 'failed' })
    // rate limited on the first call
    mock.scenarios.clear()
    mock.scenarios.next('listing.list', { kind: 'rate_limited', retryAfterSeconds: 30 })
    out = await run(s.accountId)
    assert.deepEqual(out.outcome, { code: 'rate_limited', status: 'failed' })
    // an outage in the middle
    mock.clock && (mock.clock as { advance(ms: number): void }).advance(60_000)
    mock.scenarios.add({ operation: 'listing.list', fault: { kind: 'unavailable' }, calls: [mock.scenarios.callCount('listing.list') + 2] })
    out = await run(s.accountId)
    assert.equal(out.outcome.status, 'failed')
    const rows = await diffsOf()
    assert.equal(rows.length, 1)
    assert.equal(rows[0].status, 'open')
    assert.equal(rows[0].external_listing_id, orphan)
    assert.equal((await status()).status, 'failed')
    assert.equal((await status()).running, false)
  })

  test('a provider that never ends its pages is cut off by the page cap', async () => {
    const s = await published()
    const real = mock.adapter
    let n = 0
    adapter = { ...real, listListings: async () => ({ ok: true as const, value: { items: [], nextCursor: `c${n++}` } }) } as MarketplaceAdapter
    const { outcome } = await run(s.accountId)
    assert.deepEqual(outcome, { code: 'too_many_listings', status: 'failed' })
    assert.equal(n, RECONCILE_MAX_PAGES)
    // and a cursor that does not move is a provider error, not a loop
    adapter = { ...real, listListings: async () => ({ ok: true as const, value: { items: [], nextCursor: 'same' } }) } as MarketplaceAdapter
    assert.deepEqual((await run(s.accountId)).outcome, { code: 'provider_error', status: 'failed' })
  })

  test('skips with a fixed code: no listing.list in the manifest, account disabled or disconnected, no adapter', async () => {
    const ledger = createLedgerProvider()
    const acct = await seedAccount({ providerKey: 'mock_ledger' })
    adapter = ledger.adapter
    assert.deepEqual((await run(acct)).outcome, { code: 'list_unsupported', status: 'skipped' })
    assert.equal((await status()).lastCode, 'list_unsupported')
    adapter = mock.adapter
    const off = await seedAccount({ enabled: false })
    assert.deepEqual((await run(off)).outcome, { code: 'account_not_ready', status: 'skipped' })
    const gone = await seedAccount({ credentialRef: null })
    assert.deepEqual((await run(gone)).outcome, { code: 'account_not_ready', status: 'skipped' })
    const ok = await seedAccount()
    setServices({ marketplace: { resolve: async () => null } })
    assert.deepEqual((await run(ok)).outcome, { code: 'adapter_unavailable', status: 'skipped' })
    setServices({ marketplace: undefined as never })
    assert.deepEqual((await run(ok)).outcome, { code: 'adapter_unavailable', status: 'skipped' })
    assert.equal((await diffsOf()).length, 0)
  })

  test('an unknown account or one of another workspace is refused without retrying forever', async () => {
    await assert.rejects(reconcileAccount({ workspaceId, accountId: randomUUID() }, makeContext(h.appDb, services)), /account not found/)
  })

  test('two runs for one account: one wins, the other exits busy and writes nothing', async () => {
    const s = await published()
    mock.remote.seedListing()
    const real = mock.adapter
    adapter = { ...real, listListings: async (c: never, i: never) => { await new Promise((r) => setTimeout(r, 200)); return real.listListings!(c, i) } } as MarketplaceAdapter
    const [a, b] = await Promise.all([run(s.accountId), run(s.accountId)])
    assert.deepEqual([a.outcome.status, b.outcome.status].sort(), ['busy', 'succeeded'])
    assert.equal((await diffsOf()).length, 1)
    assert.equal((await status()).running, false)
    // a lease held by a live run keeps a run out; an expired one is taken over
    const held = await claimReconcileRun(h.appDb, { workspaceId, accountId: s.accountId })
    assert.equal(held.kind, 'claimed')
    assert.equal((await run(s.accountId)).outcome.status, 'busy')
    await h.owner.query(`update reconciliation_runs set claimed_at = now() - interval '1 hour'`)
    assert.equal((await run(s.accountId)).outcome.status, 'succeeded')
  })

  test('a listing with a command in flight is left alone; a drift flag nobody explains becomes a drift_flag difference the owner must decide', async () => {
    const s = await published()
    const t = await published(s.accountId)
    mock.remote.driftListing(mock.remote.listings()[0]!.ref.listingId, { quantity: 9 })
    await h.owner.query(`update listings set operation_state = 'updating' where id = $1`, [s.listingId])
    await h.owner.query(`update listings set drift = true where id = $1`, [t.listingId])
    const { outcome } = await run(s.accountId)
    assert.equal(outcome.status, 'succeeded')
    assert.equal((await status()).counts.skippedBusy, 1)
    const rows = await diffsOf()
    assert.equal(rows.length, 1)
    assert.deepEqual(rows[0].fields, ['drift_flag'])
    assert.equal(rows[0].listing_id, t.listingId)
    // it stays open run after run (only the owner resolves it)
    await run(s.accountId)
    assert.equal((await diffsOf())[0].status, 'open')
  })

  test('adopt then run: the difference is gone for good and nothing was queued or written to the provider', async () => {
    const s = await published()
    mock.remote.driftListing(mock.remote.listings()[0]!.ref.listingId, { title: 'Adopted title', quantity: 3 })
    await run(s.accountId)
    const [d] = await diffsOf()
    const preview = await previewResolution(h.appDb, { workspaceId, differenceId: d.id, choice: 'adopt' })
    assert.ok(preview.found && preview.allowed)
    const r = await resolveDifference(h.appDb, { workspaceId, differenceId: d.id, expectedVersion: d.version, choice: 'adopt', actor: { type: 'user', userId } })
    assert.equal(r.outcome, 'resolved')
    const keys = mock.remote.idempotencyKeys().length
    await run(s.accountId)
    const rows = await diffsOf()
    assert.equal(rows.length, 1)
    assert.equal(rows[0].status, 'resolved')
    assert.equal(rows[0].resolution, 'adopt')
    assert.equal((await listingOf(s.listingId)).drift, false)
    assert.equal((await listingOf(s.listingId)).observed_quantity, 3)
    assert.equal(mock.remote.idempotencyKeys().length, keys)
    assert.deepEqual(await stock(s.productId), { on_hand: 2, reserved: 0, status: 'LISTED' })
  })

  test('withdraw goes through the ordinary delist job: the provider ends the listing only when that job runs, and the next run agrees', async () => {
    const s = await published()
    mock.remote.driftListing(mock.remote.listings()[0]!.ref.listingId, { quantity: 4 })
    await run(s.accountId)
    const [d] = await diffsOf()
    const r = await resolveDifference(h.appDb, { workspaceId, differenceId: d.id, expectedVersion: d.version, choice: 'withdraw', actor: { type: 'user', userId } })
    assert.equal(r.outcome, 'resolved')
    assert.equal(mock.remote.listings()[0]!.state, 'active')
    const ctx = makeContext(h.appDb, services)
    await listingDelist({ workspaceId, intentId: r.intentId! }, ctx)
    assert.equal(mock.remote.listings()[0]!.state, 'inactive')
    const listing = await listingOf(s.listingId)
    assert.equal(listing.observed_state, 'inactive')
    assert.equal(listing.operation_state, 'idle')
    await run(s.accountId)
    const rows = await diffsOf()
    assert.equal(rows.filter((x) => x.status === 'open').length, 0)
  })

  test('a different workspace id reaches nothing: the run, the lists and the resolution are scoped', async () => {
    const s = await published()
    mock.remote.seedListing()
    await run(s.accountId)
    const other = randomUUID()
    assert.equal((await listDifferences(h.appDb, { workspaceId: other, limit: 10, offset: 0 })).total, 0)
    const [d] = await diffsOf()
    const r = await resolveDifference(h.appDb, { workspaceId: other, differenceId: d.id, expectedVersion: d.version, choice: 'ignore', ignoreReason: 'other', actor: actor })
    assert.equal(r.code, 'not_found')
    await assert.rejects(reconcileAccount({ workspaceId: other, accountId: s.accountId }, makeContext(h.appDb, services)), /account not found/)
  })
})

describe('the hourly schedule', { skip: skipDb }, () => {
  const jobs = async (task: string) => (await h.owner.query(`select run_at, queue_name, key from graphile_worker.jobs where task_identifier = $1 order by id`, [task])).rows as { run_at: Date; queue_name: string | null; key: string }[]
  const accountOf = (j: { key: string }) => j.key.split(':').pop()!
  test('seeds one chain, queues one run per enabled connected account, never doubles, and reschedules itself an hour out', async () => {
    assert.equal(await ensureReconcileScheduled(h.appDb), true)
    assert.equal(await ensureReconcileScheduled(h.appDb), true)
    assert.equal((await jobs('listing.reconcile_schedule')).length, 1)
    const a = await seedAccount()
    const b = await seedAccount()
    await seedAccount({ enabled: false })
    await seedAccount({ credentialRef: null })
    const ctx = makeContext(h.appDb, services)
    await listingReconcileSchedule({}, ctx)
    await listingReconcileSchedule({}, ctx)
    const queued = await jobs('listing.reconcile_account')
    assert.deepEqual(queued.map(accountOf).sort(), [a, b].sort())
    assert.ok(queued.every((j) => j.queue_name === `recon:${accountOf(j)}`))
    const chain = await jobs('listing.reconcile_schedule')
    assert.equal(chain.length, 1)
    assert.ok(new Date(chain[0]!.run_at).getTime() > Date.now() + 50 * 60_000)
  })
  test('before the owner exists nothing is seeded', async () => {
    await h.owner.query('delete from workspaces')
    assert.equal(await ensureReconcileScheduled(h.appDb), false)
    await listingReconcileSchedule({}, makeContext(h.appDb, services))
    assert.equal((await jobs('listing.reconcile_account')).length, 0)
  })
})

void ({} as Db)
