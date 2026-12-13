// Listing commands (task M05) end to end on real PostgreSQL as the app role, driving the M02 MOCK provider through `callOperation`. No real
// provider, no network, no credentials. The handlers are called directly (the way a redelivered job would be); one test goes through the queue.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, afterEach, before, beforeEach, describe, test } from 'node:test'
import { claimListingIntent, listBatchResults, listings, products, readMaterialContent, requestListingCommands, type Db } from '@marketplace/db'
import { buildListingPayload, payloadHash, payloadToJson } from '@marketplace/domain'
import type { MarketplaceAdapter } from '@marketplace/integrations'
import { createMockProvider, type MockProvider } from '@marketplace/integrations/mock'
import { eq } from 'drizzle-orm'
import { readSettings } from '../src/config.ts'
import type { WorkerServices } from '../src/media/services.ts'
import { listingDelist, listingPublish, listingUpdate } from '../src/tasks/listing-commands.ts'
import type { ListingAdapterResolver } from '../src/listings/resolver.ts'
import { startWorker, type RunningWorker } from '../src/worker.ts'
import { FakeTelegramFileClient } from '../src/telegram/fake-file-client.ts'
import { makeContext } from '../test-support/media.ts'
import { openPools, prepare, skipDb, until, appUrl, type Handles } from '../test-support/helpers.ts'

const TITLE = 'Secret brass candle holder'
const TOKEN_TEXT = 'Bearer abcdef0123456789abcdef0123456789 owner@example.test'
let h: Handles
let workspaceId: string
let userId: string
let mock: MockProvider
let adapter: MarketplaceAdapter
let services: WorkerServices
let running: RunningWorker | undefined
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
  workspaceId = (await h.owner.query(`insert into workspaces (name) values ('listing test') returning id`)).rows[0].id as string
  userId = (await h.owner.query(`insert into "user" (name, email) values ('Owner', 'owner-${randomUUID().slice(0, 8)}@example.test') returning id`)).rows[0].id as string
  mock = createMockProvider()
  adapter = mock.adapter
  setServices()
})
afterEach(async () => {
  await running?.stop()
  running = undefined
})

const resolverFor = (get: () => MarketplaceAdapter): ListingAdapterResolver => ({
  resolve: async (account) => ({ adapter: get(), ctx: { ...mock.context(), accountId: account.id } }),
})
function setServices(over: Partial<WorkerServices> = {}) {
  services = { storage: null, sweepTmp: null, telegramFiles: new FakeTelegramFileClient(), derive: async () => { throw new Error('not used') }, marketplace: resolverFor(() => adapter), ...over }
}

type Seed = { productId: string; accountId: string; listingId: string; revisionId: string }
/** A product with price, category and condition, an enabled mock account, a listing and an approved revision that matches today's content. */
async function seed(over: { stock?: number; listing?: Record<string, unknown>; account?: Record<string, unknown> } = {}): Promise<Seed> {
  const productId = randomUUID()
  await h.owner.query(
    `insert into products (id, workspace_id, sku, original_title, title, description, currency, default_price_minor, category, condition, attributes, on_hand)
     values ($1, $2, $3, 'orig', $4, 'A fine item', 'EUR', 1999, 'cat-lamps', 'used', '{"colour":"red"}', $5)`,
    [productId, workspaceId, `P-${productId.slice(0, 8)}`, TITLE, over.stock ?? 1],
  )
  const accountId = (await h.owner.query(`insert into marketplace_accounts (workspace_id, provider_key, display_name, external_account_id, environment, enabled) values ($1, 'mock', 'Mock shop', $2, 'mock', true) returning id`, [workspaceId, `acct-${randomUUID().slice(0, 8)}`])).rows[0].id as string
  const l = { observed_state: 'unknown', desired_state: 'inactive', ...over.listing }
  const cols = Object.keys(l)
  const listingId = (await h.owner.query(
    `insert into listings (workspace_id, product_id, account_id, overrides, ${cols.join(', ')}) values ($1, $2, $3, '{"policies":{"shipping":"ship-standard"}}'::jsonb, ${cols.map((_, i) => `$${i + 4}`).join(', ')}) returning id`,
    [workspaceId, productId, accountId, ...cols.map((c) => l[c as keyof typeof l])],
  )).rows[0].id as string
  const revisionId = await approve(listingId, productId)
  return { productId, accountId, listingId, revisionId }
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
async function setOnHand(productId: string, onHand: number): Promise<void> {
  const client = await h.owner.connect()
  try {
    await client.query('begin')
    await client.query(`select set_config('app.stock_write', 'on', true)`)
    await client.query('update products set on_hand = $2 where id = $1', [productId, onHand])
    await client.query('commit')
  } finally {
    client.release()
  }
}
const request = (command: 'publish' | 'update' | 'delist', ids: string[], extra: { reason?: 'out_of_stock' | 'owner_request' } = {}) =>
  requestListingCommands(h.appDb, { workspaceId, command, targets: ids.map((listingId) => ({ listingId })), actor, ...extra })
const run = (command: 'publish' | 'update' | 'delist', intentId: string, over: Parameters<typeof makeContext>[2] = {}) => {
  const ctx = makeContext(h.appDb, services, over)
  const handler = { publish: listingPublish, update: listingUpdate, delist: listingDelist }[command]
  return handler({ workspaceId, intentId }, ctx).then(() => ctx.lines)
}
const intentOf = async (id: string) => (await h.owner.query('select * from operation_intents where id = $1', [id])).rows[0]
const listingOf = async (id: string) => (await h.owner.query('select * from listings where id = $1', [id])).rows[0]
const productStatus = async (id: string) => (await h.owner.query('select status from products where id = $1', [id])).rows[0].status as string
const remoteCount = () => mock.remote.listings().length
const jobsAt = async (task: string) => (await h.owner.query(`select run_at > now() + interval '5 seconds' as later from graphile_worker.jobs where task_identifier = $1 order by id`, [task])).rows as { later: boolean }[]
/** Publishes the seed through the mock and returns the intent id (the listing is then active and linked). */
async function published(s?: Seed, over: Parameters<typeof seed>[0] = {}): Promise<{ s: Seed; intentId: string }> {
  const seeded = s ?? (await seed(over))
  const { results } = await request('publish', [seeded.listingId])
  const intentId = results[0]!.intentId!
  await run('publish', intentId)
  assert.equal((await intentOf(intentId)).status, 'succeeded')
  return { s: seeded, intentId }
}

describe('publish', { skip: skipDb }, () => {
  test('creates the remote listing through the adapter and records every dimension, the remote revision, refs and the product status', async () => {
    const s = await seed()
    const { results } = await request('publish', [s.listingId])
    assert.equal(results[0]!.decision, 'queued')
    await run('publish', results[0]!.intentId!)
    const l = await listingOf(s.listingId)
    assert.equal(l.observed_state, 'active')
    assert.equal(l.desired_state, 'active')
    assert.equal(l.operation_state, 'idle')
    assert.equal(l.drift, false)
    assert.equal(l.last_error, null)
    assert.equal(l.published_revision_id, s.revisionId)
    assert.equal(l.remote_revision, 'r1')
    assert.ok(l.external_listing_id && l.external_offer_id && l.published_at && l.last_observed_at)
    assert.equal(remoteCount(), 1)
    assert.equal(mock.remote.listings()[0]!.ref.listingId, l.external_listing_id)
    assert.equal((await intentOf(results[0]!.intentId!)).status, 'succeeded')
    assert.equal(await productStatus(s.productId), 'LISTED')
    assert.equal((await h.owner.query(`select count(*)::int as n from listing_external_refs`)).rows[0].n, 2)
  })

  test('IDEMPOTENT: a double click and a redelivered job never publish twice (one create call, one remote listing)', async () => {
    const s = await seed()
    const a = await request('publish', [s.listingId])
    const b = await request('publish', [s.listingId])
    assert.equal(b.results[0]!.decision, 'already_requested')
    assert.equal(b.results[0]!.intentId, a.results[0]!.intentId)
    await run('publish', a.results[0]!.intentId!)
    const again = await run('publish', a.results[0]!.intentId!) // redelivery after success
    assert.ok(again.some((line) => line.includes('succeeded, nothing to do')))
    assert.equal(mock.scenarios.callCount('listing.create'), 1)
    assert.equal(remoteCount(), 1)
    assert.equal((await h.owner.query(`select count(*)::int as n from operation_intents`)).rows[0].n, 1)
  })

  test('the provider idempotency key is the intent key, so even a lost claim replays instead of duplicating', async () => {
    const s = await seed()
    const { results } = await request('publish', [s.listingId])
    await run('publish', results[0]!.intentId!)
    assert.deepEqual(mock.remote.idempotencyKeys(), [(await intentOf(results[0]!.intentId!)).operation_key])
  })

  test('ZERO STOCK at run time: the second plan refuses, nothing is called, the desired state is reverted, the operation is failed with a code', async () => {
    const s = await seed({ stock: 1 })
    const { results } = await request('publish', [s.listingId])
    await setOnHand(s.productId, 0)
    await run('publish', results[0]!.intentId!)
    assert.equal(mock.scenarios.callCount('listing.create'), 0)
    assert.equal(remoteCount(), 0)
    const l = await listingOf(s.listingId)
    assert.deepEqual([l.desired_state, l.operation_state, l.last_error, l.observed_state], ['inactive', 'failed', 'no_stock_available', 'unknown'])
    assert.deepEqual([(await intentOf(results[0]!.intentId!)).status, (await intentOf(results[0]!.intentId!)).last_error], ['failed', 'no_stock_available'])
    assert.equal(await productStatus(s.productId), 'UNLISTED')
  })

  test('ZERO STOCK in flight: the last unit sells while the create runs, so the listing is confirmed and a delist is queued at once, then ends it', async () => {
    const s = await seed({ stock: 1 })
    const racing: MarketplaceAdapter = {
      ...adapter,
      createListing: async (ctx, input) => {
        await setOnHand(s.productId, 0)
        return adapter.createListing!(ctx, input)
      },
    }
    setServices({ marketplace: resolverFor(() => racing) })
    const { results } = await request('publish', [s.listingId])
    await run('publish', results[0]!.intentId!)
    const after = await listingOf(s.listingId)
    assert.deepEqual([after.observed_state, after.desired_state, after.operation_state], ['active', 'inactive', 'delisting'])
    const delist = (await h.owner.query(`select id, status, priority from operation_intents where operation_type = 'listing.delist'`)).rows[0]
    assert.deepEqual([delist.status, delist.priority], ['pending', -10])
    setServices()
    await run('delist', delist.id)
    assert.equal(mock.remote.listings()[0]!.state, 'inactive')
    const done = await listingOf(s.listingId)
    assert.deepEqual([done.observed_state, done.desired_state, done.operation_state], ['inactive', 'inactive', 'idle'])
  })

  test('a listing without an adapter is refused (adapter_unavailable) and nothing is called', async () => {
    const s = await seed()
    setServices({ marketplace: undefined })
    const { results } = await request('publish', [s.listingId])
    await run('publish', results[0]!.intentId!)
    assert.equal(await intentOf(results[0]!.intentId!).then((i) => i.last_error), 'adapter_unavailable')
    assert.equal(mock.scenarios.callCount('listing.create'), 0)
    setServices({ marketplace: { resolve: async () => null } })
    const again = await request('publish', [s.listingId])
    await run('publish', again.results[0]!.intentId!)
    assert.equal((await listingOf(s.listingId)).operation_state, 'failed')
  })

  test('unknown or foreign intent: not found is permanent; a leased intent is retried later', async () => {
    const s = await seed()
    await assert.rejects(run('publish', randomUUID()), /not found/)
    const { results } = await request('publish', [s.listingId])
    const claim = await claimListingIntent(h.appDb, workspaceId, results[0]!.intentId!)
    assert.equal(claim.kind, 'claimed')
    await assert.rejects(run('publish', results[0]!.intentId!), /leased/)
  })
})

describe('outcome unknown (timeout_after_write): reconcile before any retry', { skip: skipDb }, () => {
  test('a CREATE that timed out after writing is replayed with the SAME key (native idempotency): one remote listing, never two', async () => {
    const s = await seed()
    const { results } = await request('publish', [s.listingId])
    const id = results[0]!.intentId!
    mock.scenarios.next('listing.create', { kind: 'timeout_after_write' })
    await run('publish', id)
    assert.equal(remoteCount(), 1) // the write really happened
    let l = await listingOf(s.listingId)
    assert.deepEqual([(await intentOf(id)).status, (await intentOf(id)).last_error, l.observed_state, l.operation_state, l.desired_state], ['uncertain', 'timeout_after_write', 'unknown', 'publishing', 'active'])
    assert.equal(l.external_listing_id, null) // nothing is claimed as confirmed
    assert.equal((await jobsAt('listing.publish')).length >= 1, true) // a follow-up is scheduled
    // another command is refused while the outcome is unknown
    assert.equal((await request('delist', [s.listingId])).results[0]!.blocks[0]!.code, 'operation_in_progress')
    await run('publish', id) // the follow-up
    assert.equal(remoteCount(), 1)
    assert.equal(mock.scenarios.callCount('listing.create'), 2)
    assert.equal(new Set(mock.remote.idempotencyKeys()).size, 1)
    l = await listingOf(s.listingId)
    assert.deepEqual([(await intentOf(id)).status, l.observed_state, l.operation_state], ['succeeded', 'active', 'idle'])
    assert.equal(l.external_listing_id, mock.remote.listings()[0]!.ref.listingId)
    assert.equal(await productStatus(s.productId), 'LISTED')
  })

  test('a CREATE without native idempotency is never retried blindly: it stays uncertain for the owner', async () => {
    const s = await seed()
    const manifest = { ...adapter.manifest, listing: { ...adapter.manifest.listing, nativeIdempotency: false } }
    const wrapped: MarketplaceAdapter = { ...adapter, manifest }
    setServices({ marketplace: resolverFor(() => wrapped) })
    const { results } = await request('publish', [s.listingId])
    mock.scenarios.next('listing.create', { kind: 'timeout_after_write' })
    await run('publish', results[0]!.intentId!)
    const lines = await run('publish', results[0]!.intentId!)
    assert.ok(lines.some((l) => l.includes('left for the owner')))
    assert.equal(mock.scenarios.callCount('listing.create'), 1)
    assert.equal((await intentOf(results[0]!.intentId!)).status, 'uncertain')
    assert.equal((await intentOf(results[0]!.intentId!)).last_error, 'reconcile_required')
  })

  test('a DELIST that timed out after writing is reconciled by READING the remote: it ended, so no second write', async () => {
    const { s } = await published()
    const { results } = await request('delist', [s.listingId])
    const id = results[0]!.intentId!
    mock.scenarios.next('listing.end', { kind: 'timeout_after_write' })
    await run('delist', id)
    assert.equal((await intentOf(id)).status, 'uncertain')
    assert.equal(mock.remote.listings()[0]!.state, 'inactive')
    await run('delist', id)
    assert.equal(mock.scenarios.callCount('reconcile.listings'), 1)
    assert.equal(mock.scenarios.callCount('listing.end'), 1) // judged applied: no second write
    const l = await listingOf(s.listingId)
    assert.deepEqual([(await intentOf(id)).status, l.observed_state, l.operation_state, l.desired_state], ['succeeded', 'inactive', 'idle', 'inactive'])
    assert.equal(l.remote_revision, 'r2')
    assert.equal(await productStatus(s.productId), 'UNLISTED')
  })

  test('an UPDATE that timed out after writing reads first, then repeats the SAME key: the provider replays, the remote changes once', async () => {
    const { s } = await published()
    await h.owner.query(`update products set title = 'A new title' where id = $1`, [s.productId])
    const newRevision = await approve(s.listingId, s.productId, 2)
    const { results } = await requestListingCommands(h.appDb, { workspaceId, command: 'update', targets: [{ listingId: s.listingId, revisionId: newRevision }], actor })
    assert.equal(results[0]!.decision, 'queued')
    const id = results[0]!.intentId!
    mock.scenarios.next('listing.update', { kind: 'timeout_after_write' })
    await run('update', id)
    assert.equal((await intentOf(id)).status, 'uncertain')
    await run('update', id)
    assert.equal(mock.scenarios.callCount('reconcile.listings'), 1)
    assert.equal(mock.scenarios.callCount('listing.update'), 2)
    assert.equal(mock.remote.listings()[0]!.remoteRevision, 'r2') // changed exactly once
    const l = await listingOf(s.listingId)
    assert.deepEqual([(await intentOf(id)).status, l.published_revision_id, l.remote_revision, l.operation_state], ['succeeded', newRevision, 'r2', 'idle'])
    assert.equal(mock.remote.listingDraft(l.external_listing_id)!.title, 'A new title')
  })

  test('an inconclusive read (reconcile fails) keeps the intent uncertain with a follow-up; on the last attempt it stays uncertain for the owner', async () => {
    const { s } = await published()
    const { results } = await request('delist', [s.listingId])
    const id = results[0]!.intentId!
    mock.scenarios.next('listing.end', { kind: 'timeout_after_write' })
    await run('delist', id)
    mock.scenarios.next('reconcile.listings', { kind: 'unavailable' })
    const lines = await run('delist', id)
    assert.ok(lines.some((l) => l.includes('could not be reconciled yet')))
    assert.deepEqual([(await intentOf(id)).status, (await intentOf(id)).last_error], ['uncertain', 'reconcile_failed'])
    await h.owner.query(`update operation_intents set attempts = 5 where id = $1`, [id])
    mock.scenarios.next('reconcile.listings', { kind: 'unavailable' })
    const last = await run('delist', id)
    assert.ok(last.some((l) => l.includes('left for the owner')))
    assert.equal((await intentOf(id)).status, 'uncertain')
  })

  test('an unexpected failure of a write that DID apply (internal, applied) is outcome-unknown too, and reconciled', async () => {
    const { s } = await published()
    const { results } = await request('delist', [s.listingId])
    mock.scenarios.next('listing.end', { kind: 'internal', applied: true })
    await run('delist', results[0]!.intentId!)
    assert.equal((await intentOf(results[0]!.intentId!)).status, 'uncertain')
    await run('delist', results[0]!.intentId!)
    assert.equal(mock.scenarios.callCount('listing.end'), 1)
    assert.equal((await intentOf(results[0]!.intentId!)).status, 'succeeded')
  })
})

describe('duplicate create (task E04b, decision #143)', { skip: skipDb }, () => {
  test('a create answered duplicate is not adopted or retried: the intent fails, the listing is flagged as drifted and stays unlinked for the reconciliation', async () => {
    const s = await seed()
    const sku = (await h.owner.query('select sku from products where id = $1', [s.productId])).rows[0].sku as string
    mock.remote.seedListing({ sku }) // a remote listing with our SKU that this listing does not know (e.g. a restart lost the adapter's marker)
    const { results } = await request('publish', [s.listingId])
    await run('publish', results[0]!.intentId!)
    const i = await intentOf(results[0]!.intentId!)
    const l = await listingOf(s.listingId)
    assert.deepEqual([i.status, i.last_error], ['failed', 'duplicate'])
    assert.equal(l.drift, true)
    assert.equal(l.external_listing_id, null) // never adopted here
    assert.equal(remoteCount(), 1) // no second create
    assert.equal(await productStatus(s.productId) === 'LISTED', false)
  })
})

describe('stale revision', { skip: skipDb }, () => {
  test('a changed remote listing is never overwritten: the update fails stale_revision, the drift is flagged, the remote is re-read, and publish/update stay refused', async () => {
    const { s } = await published()
    const remoteId = mock.remote.listings()[0]!.ref.listingId
    mock.remote.driftListing(remoteId, { quantity: 7 }) // somebody changed it at the provider: revision r2
    await h.owner.query(`update products set title = 'Edited' where id = $1`, [s.productId])
    const rev2 = await approve(s.listingId, s.productId, 2)
    const { results } = await requestListingCommands(h.appDb, { workspaceId, command: 'update', targets: [{ listingId: s.listingId, revisionId: rev2 }], actor })
    await run('update', results[0]!.intentId!)
    const l = await listingOf(s.listingId)
    assert.deepEqual([(await intentOf(results[0]!.intentId!)).status, (await intentOf(results[0]!.intentId!)).last_error], ['failed', 'stale_revision'])
    assert.equal(l.drift, true)
    assert.equal(l.remote_revision, 'r2') // re-read
    assert.equal(l.observed_quantity, 7)
    assert.equal(l.operation_state, 'idle')
    assert.equal(l.desired_state, 'active') // reverted to what it was
    assert.equal(l.published_revision_id, s.revisionId) // not advanced
    assert.notEqual(mock.remote.listingDraft(remoteId)!.title, 'Edited')
    const again = await requestListingCommands(h.appDb, { workspaceId, command: 'update', targets: [{ listingId: s.listingId, revisionId: rev2 }], actor })
    assert.deepEqual(again.results[0]!.blocks.map((b) => b.code), ['drift_unresolved'])
  })

  test('a delist on a drifted listing still goes through (it is the remedy): a stale refusal re-reads the remote and the SAME intent runs again at once with the fresh revision (task S03: nobody asks again)', async () => {
    const { s } = await published()
    const remoteId = mock.remote.listings()[0]!.ref.listingId
    mock.remote.driftListing(remoteId, { price: { minor: '5', currency: 'EUR' } })
    const { results } = await request('delist', [s.listingId])
    const id = results[0]!.intentId!
    await run('delist', id)
    const waiting = await intentOf(id)
    assert.deepEqual([waiting.status, waiting.last_error], ['pending', 'stale_revision'])
    assert.equal((await listingOf(s.listingId)).remote_revision, 'r2') // re-read
    assert.equal((await listingOf(s.listingId)).desired_state, 'inactive') // still wanted
    assert.equal((await jobsAt('listing.delist')).length >= 1, true) // the retry is queued
    await run('delist', id)
    assert.equal((await intentOf(id)).status, 'succeeded')
    assert.equal(mock.remote.listings()[0]!.state, 'inactive')
    assert.equal(mock.scenarios.callCount('listing.end'), 2) // the stale call and the good one, nothing else
    assert.deepEqual([(await listingOf(s.listingId)).observed_state, (await listingOf(s.listingId)).drift], ['inactive', false])
  })

  test('a delist that stays stale on its last attempt fails for the owner like any other command', async () => {
    const { s } = await published()
    const remoteId = mock.remote.listings()[0]!.ref.listingId
    const { results } = await request('delist', [s.listingId])
    const id = results[0]!.intentId!
    await h.owner.query(`update operation_intents set attempts = 5 where id = $1`, [id])
    mock.remote.driftListing(remoteId, { price: { minor: '5', currency: 'EUR' } })
    await run('delist', id) // claim 6 = the last attempt
    assert.deepEqual([(await intentOf(id)).status, (await intentOf(id)).last_error], ['failed', 'stale_revision'])
    assert.equal((await listingOf(s.listingId)).drift, true)
  })
})

describe('retries and definitive failures', { skip: skipDb }, () => {
  test('a rate limit re-schedules the job at the provider hint, keeps the operation in flight, and succeeds after the wait', async () => {
    const s = await seed()
    const { results } = await request('publish', [s.listingId])
    const id = results[0]!.intentId!
    mock.scenarios.next('listing.create', { kind: 'rate_limited', retryAfterSeconds: 120 })
    await run('publish', id)
    assert.equal((await intentOf(id)).status, 'pending')
    assert.equal((await listingOf(s.listingId)).operation_state, 'publishing')
    assert.ok((await jobsAt('listing.publish')).some((j) => j.later), 'a follow-up job is due in the future')
    assert.equal(remoteCount(), 0)
    ;(mock.clock as unknown as { advance(ms: number): void }).advance(121_000)
    await run('publish', id)
    assert.equal((await intentOf(id)).status, 'succeeded')
    assert.equal(remoteCount(), 1)
  })

  test('on the last attempt a retryable error fails the intent', async () => {
    const s = await seed()
    const { results } = await request('publish', [s.listingId])
    const id = results[0]!.intentId!
    await h.owner.query(`update operation_intents set attempts = 5 where id = $1`, [id])
    mock.scenarios.next('listing.create', { kind: 'unavailable' })
    await run('publish', id)
    assert.deepEqual([(await intentOf(id)).status, (await intentOf(id)).last_error], ['failed', 'unavailable'])
    assert.deepEqual([(await listingOf(s.listingId)).operation_state, (await listingOf(s.listingId)).desired_state], ['failed', 'inactive'])
  })

  test('a rejected listing fails with the code only; the owner can fix the data and ask again (same key reopens)', async () => {
    const s = await seed()
    const { results } = await request('publish', [s.listingId])
    const id = results[0]!.intentId!
    mock.scenarios.next('listing.create', { kind: 'reject_fields' })
    await run('publish', id)
    assert.deepEqual([(await intentOf(id)).status, (await intentOf(id)).last_error], ['failed', 'validation_rejected'])
    assert.equal(remoteCount(), 0)
    const again = await request('publish', [s.listingId])
    assert.deepEqual([again.results[0]!.decision, again.results[0]!.intentId], ['queued', id])
    await run('publish', id)
    assert.equal((await intentOf(id)).status, 'succeeded')
  })

  test('an expired grant fails with auth_expired and changes nothing remote', async () => {
    const s = await seed()
    const { results } = await request('publish', [s.listingId])
    mock.scenarios.next('listing.create', { kind: 'auth_expired' })
    await run('publish', results[0]!.intentId!)
    assert.equal((await intentOf(results[0]!.intentId!)).last_error, 'auth_expired')
    assert.equal(remoteCount(), 0)
  })
})

describe('bulk: per-target preview and results', { skip: skipDb }, () => {
  test('one failing target never aborts the others; every target has its own outcome under one batch id', async () => {
    const ok1 = await seed()
    const bad = await seed()
    const ok2 = await seed()
    const noStock = await seed({ stock: 0 })
    const preview = (await import('@marketplace/db')).previewListingCommand
    const pv = await preview(h.appDb, { workspaceId, command: 'publish', targets: [ok1, bad, ok2, noStock].map((x) => ({ listingId: x.listingId })) })
    assert.deepEqual(pv.map((p) => p.decision), ['would_queue', 'would_queue', 'would_queue', 'refused'])
    const { batchId, results } = await request('publish', [ok1.listingId, bad.listingId, ok2.listingId, noStock.listingId])
    assert.deepEqual(results.map((r) => r.decision), ['queued', 'queued', 'queued', 'refused'])
    mock.scenarios.add({ operation: 'listing.create', fault: { kind: 'reject_fields' }, calls: [2] })
    for (const r of results.filter((x) => x.decision === 'queued')) await run('publish', r.intentId!)
    const outcomes = await listBatchResults(h.appDb, workspaceId, batchId)
    assert.deepEqual(outcomes.map((o) => [o.status, o.code]), [['succeeded', null], ['failed', 'validation_rejected'], ['succeeded', null]])
    assert.equal(remoteCount(), 2)
    assert.equal(await productStatus(ok1.productId), 'LISTED')
    assert.equal(await productStatus(bad.productId), 'UNLISTED')
  })

  test('per-account queues: each job runs on its own account queue', async () => {
    const a = await seed()
    const b = await seed()
    await request('publish', [a.listingId, b.listingId])
    const queues = (await h.owner.query(`select queue_name from graphile_worker.jobs where task_identifier = 'listing.publish' order by queue_name`)).rows.map((r) => r.queue_name)
    assert.deepEqual(queues, [`acct:${a.accountId}`, `acct:${b.accountId}`].sort())
  })
})

describe('secrets and logs', { skip: skipDb }, () => {
  test('provider text with a token and an e-mail never reaches a row, an audit event, a job record or a log line; titles are never logged', async () => {
    const { s } = await published()
    const { results } = await request('delist', [s.listingId])
    mock.scenarios.next('listing.end', { kind: 'internal', providerMessage: TOKEN_TEXT })
    const lines = await run('delist', results[0]!.intentId!)
    const all = JSON.stringify([
      lines,
      (await h.owner.query('select * from operation_intents')).rows,
      (await h.owner.query('select * from listings')).rows,
      (await h.owner.query('select * from audit_logs')).rows,
      (await h.owner.query('select * from job_records')).rows,
    ])
    for (const forbidden of ['abcdef0123456789', 'owner@example.test', 'Bearer']) assert.ok(!all.includes(forbidden), `found ${forbidden}`)
    const logged = JSON.stringify(lines)
    assert.ok(!logged.includes(TITLE))
    assert.ok(!JSON.stringify((await h.owner.query('select * from audit_logs')).rows).includes(TITLE))
  })
})

describe('through the real queue', { skip: skipDb }, () => {
  test('a requested publish is picked up by the worker on the account queue and ends succeeded in the ledger', async () => {
    const s = await seed()
    const { results } = await request('publish', [s.listingId])
    const settings = readSettings({ DATABASE_URL: appUrl!, WORKER_POLL_INTERVAL_MS: '100' })
    running = await startWorker({ settings, version: 'test', services, log: () => undefined })
    await until('the intent to succeed', async () => (await intentOf(results[0]!.intentId!)).status === 'succeeded')
    const ledger = (await h.owner.query(`select status, queue_name from job_records where job_type = 'listing.publish'`)).rows[0]
    assert.deepEqual([ledger.status, ledger.queue_name], ['succeeded', `acct:${s.accountId}`])
    assert.equal(remoteCount(), 1)
  })
})
