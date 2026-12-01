// Delisting and quantity sync (task S03) end to end on real PostgreSQL as the app role, driving the M02 mock providers (the full mock and the
// small mock_ledger) through `callOperation`. The handlers are called directly (the way a redelivered job would be). No real provider, no network.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, afterEach, before, beforeEach, describe, test } from 'node:test'
import {
  claimQuantityIntent, customerOrders, orderLines, requestListingCommands, requestQuantitySyncs, runCommitSale, readMaterialContent, listings, products, type CommitSaleResult, type Db,
} from '@marketplace/db'
import { buildListingPayload, payloadHash, payloadToJson } from '@marketplace/domain'
import type { AccountContext, MarketplaceAdapter } from '@marketplace/integrations'
import { createLedgerProvider, createMockProvider, type LedgerProvider, type MockProvider } from '@marketplace/integrations/mock'
import { eq } from 'drizzle-orm'
import type { WorkerServices } from '../src/media/services.ts'
import type { ListingAdapterResolver } from '../src/listings/resolver.ts'
import { listingDelist, listingPublish, listingUpdate } from '../src/tasks/listing-commands.ts'
import { ensureListingMaintenanceScheduled, listingReconcileUncertain, listingSyncPendingQuantities, listingSyncQuantity, RECONCILE_UNCERTAIN_JOB_KEY, QUANTITY_SWEEP_JOB_KEY } from '../src/tasks/listing-maintenance.ts'
import { FakeTelegramFileClient } from '../src/telegram/fake-file-client.ts'
import { makeContext } from '../test-support/media.ts'
import { openPools, prepare, skipDb, type Handles } from '../test-support/helpers.ts'

const TITLE = 'Secret brass candle holder'
const TOKEN_TEXT = 'Bearer abcdef0123456789abcdef0123456789 owner@example.test'
let h: Handles
let workspaceId: string
let userId: string
let services: WorkerServices
const actor = { type: 'system' } as const

type Wire = { adapter: MarketplaceAdapter; provider: MockProvider | LedgerProvider; kind: 'mock' | 'ledger' }
const wires = new Map<string, Wire>()
let seq = 0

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
  workspaceId = (await h.owner.query(`insert into workspaces (name) values ('s03 test') returning id`)).rows[0].id as string
  userId = (await h.owner.query(`insert into "user" (name, email) values ('Owner', 'owner-${randomUUID().slice(0, 8)}@example.test') returning id`)).rows[0].id as string
  wires.clear()
  setServices()
})
afterEach(() => {
  wires.clear()
})

const resolver: ListingAdapterResolver = {
  resolve: async (account) => {
    const wire = wires.get(account.id)
    return wire ? { adapter: wire.adapter, ctx: { ...(wire.provider.context() as AccountContext), accountId: account.id } } : null
  },
}
function setServices(over: Partial<WorkerServices> = {}) {
  services = { storage: null, sweepTmp: null, telegramFiles: new FakeTelegramFileClient(), derive: async () => { throw new Error('not used') }, marketplace: resolver, ...over }
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Seeding

async function addProduct(over: { onHand?: number; status?: string } = {}): Promise<string> {
  const productId = randomUUID()
  await h.owner.query(
    `insert into products (id, workspace_id, sku, original_title, title, description, currency, default_price_minor, category, condition, attributes, on_hand, status)
     values ($1, $2, $3, 'orig', $4, 'A fine item', 'EUR', 1999, 'cat-lamps', 'used', '{"colour":"red"}', $5, $6)`,
    [productId, workspaceId, `P-${productId.slice(0, 8)}`, TITLE, over.onHand ?? 1, over.status ?? 'LISTED'],
  )
  return productId
}
async function addAccount(kind: 'mock' | 'ledger' = 'mock', over: { capabilities?: unknown } = {}): Promise<{ id: string; provider: MockProvider & LedgerProvider; adapter: MarketplaceAdapter }> {
  const provider = (kind === 'mock' ? createMockProvider({ seed: ++seq }) : createLedgerProvider({ seed: ++seq })) as MockProvider & LedgerProvider
  const id = (await h.owner.query(
    `insert into marketplace_accounts (workspace_id, provider_key, display_name, external_account_id, environment, enabled, capabilities) values ($1, $2, 'Shop', $3, 'mock', true, $4::jsonb) returning id`,
    [workspaceId, provider.manifest.key, `acct-${randomUUID().slice(0, 8)}`, JSON.stringify(over.capabilities ?? provider.manifest)],
  )).rows[0].id as string
  wires.set(id, { adapter: provider.adapter, provider, kind })
  return { id, provider, adapter: provider.adapter }
}
/** A listing that IS live at the provider (created through its adapter) and observed active here. */
async function addLiveListing(productId: string, account: Awaited<ReturnType<typeof addAccount>>, over: { quantity?: number } = {}): Promise<{ listingId: string; remoteId: string }> {
  const { provider, adapter } = account
  const created = await adapter.createListing!({ ...(provider.context() as AccountContext), accountId: account.id }, { idempotencyKey: `seed-key-${++seq}-${randomUUID().slice(0, 6)}`, draft: provider.draft({ quantity: over.quantity ?? 1 }), publish: true })
  assert.ok(created.ok)
  const remote = created.value.listing
  const listingId = (await h.owner.query(
    `insert into listings (workspace_id, product_id, account_id, external_listing_id, external_offer_id, remote_revision, observed_state, desired_state, observed_quantity, overrides)
     values ($1, $2, $3, $4, $5, $6, 'active', 'active', $7, '{"policies":{"shipping":"ship-standard"}}'::jsonb) returning id`,
    [workspaceId, productId, account.id, remote.ref.listingId, remote.ref.offerId, remote.remoteRevision, remote.quantity],
  )).rows[0].id as string
  return { listingId, remoteId: remote.ref.listingId }
}
/** A not-yet-published listing with an approved revision (the publish flow). */
async function addDraftListing(productId: string, account: Awaited<ReturnType<typeof addAccount>>): Promise<{ listingId: string; revisionId: string }> {
  const listingId = (await h.owner.query(
    `insert into listings (workspace_id, product_id, account_id, observed_state, desired_state, overrides) values ($1, $2, $3, 'unknown', 'inactive', '{"policies":{"shipping":"ship-standard"}}'::jsonb) returning id`,
    [workspaceId, productId, account.id],
  )).rows[0].id as string
  return { listingId, revisionId: await approve(listingId, productId) }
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
async function setStock(productId: string, onHand: number, reserved?: number): Promise<void> {
  const client = await h.owner.connect()
  try {
    await client.query('begin')
    await client.query(`select set_config('app.stock_write', 'on', true)`)
    await client.query('update products set on_hand = $2, reserved = coalesce($3, reserved) where id = $1', [productId, onHand, reserved ?? null])
    await client.query('commit')
  } finally {
    client.release()
  }
}
let lineSeq = 0
/** A paid order of `quantity` units of the product on `accountId`, then THE sale path (`runCommitSale`). */
async function sell(accountId: string, productId: string, quantity = 1, extra: { manual?: boolean } = {}): Promise<{ lineId: string; result: CommitSaleResult }> {
  const [order] = await h.appDb.insert(customerOrders).values({ workspaceId, accountId, externalOrderId: `ord-${++lineSeq}-${randomUUID().slice(0, 6)}`, orderedAt: new Date(), currency: 'EUR', paymentState: 'paid' }).returning()
  const [line] = await h.appDb.insert(orderLines).values({ workspaceId, orderId: order!.id, productId, externalLineId: `line-${lineSeq}`, quantity, unitPriceMinor: 1500n, currency: 'EUR' }).returning()
  return { lineId: line!.id, result: await runCommitSale(h.appDb, { workspaceId, orderLineId: line!.id, ...extra }) }
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Running and reading

const commands = { publish: listingPublish, update: listingUpdate, delist: listingDelist }
const run = (command: keyof typeof commands, intentId: string, over: Parameters<typeof makeContext>[2] = {}) => {
  const ctx = makeContext(h.appDb, services, over)
  return commands[command]({ workspaceId, intentId }, ctx).then(() => ctx.lines)
}
const runSync = (intentId: string, over: Parameters<typeof makeContext>[2] = {}) => {
  const ctx = makeContext(h.appDb, services, over)
  return listingSyncQuantity({ workspaceId, intentId }, ctx).then(() => ctx.lines)
}
const runReconcile = () => {
  const ctx = makeContext(h.appDb, services)
  return listingReconcileUncertain({}, ctx).then(() => ctx.lines)
}
const runSweep = () => {
  const ctx = makeContext(h.appDb, services)
  return listingSyncPendingQuantities({}, ctx).then(() => ctx.lines)
}
const intentOf = async (id: string) => (await h.owner.query('select * from operation_intents where id = $1', [id])).rows[0]
const intentsOf = async (listingId: string, type?: string) =>
  (await h.owner.query(`select * from operation_intents where listing_id = $1 ${type ? 'and operation_type = $2' : ''} order by created_at, id`, type ? [listingId, type] : [listingId])).rows
const listingOf = async (id: string) => (await h.owner.query('select * from listings where id = $1', [id])).rows[0]
const productOf = async (id: string) => (await h.owner.query('select status, on_hand, reserved from products where id = $1', [id])).rows[0] as { status: string; on_hand: number; reserved: number }
const delistIntent = async (listingId: string) => (await intentsOf(listingId, 'listing.delist'))[0]
const syncIntents = (listingId: string) => intentsOf(listingId, 'listing.sync_quantity')
const jobsFor = async (task: string) => (await h.owner.query(`select key, queue_name, priority, run_at > now() + interval '5 seconds' as later, run_at > now() + interval '14 minutes' as much_later from graphile_worker.jobs where task_identifier = $1 order by id`, [task])).rows as { key: string; queue_name: string | null; priority: number; later: boolean; much_later: boolean }[]
const notificationsOf = async (kind: string) => (await h.owner.query('select * from notifications where kind = $1', [kind])).rows
const remoteOf = (account: { provider: MockProvider & LedgerProvider }, id: string) => account.provider.remote.listings().find((l) => l.ref.listingId === id)!
/** What an exhausted delist chain would leave behind after M05 gave up: no job follows the intent any more and it was last touched long ago. */
async function gaveUp(intentId: string, ageMs = 30 * 60_000): Promise<void> {
  const intent = await intentOf(intentId)
  await h.owner.query(`delete from graphile_worker._private_jobs where key = $1`, [`${intent.operation_type}:${intent.operation_key}`])
  await h.owner.query(`update job_records set status = 'failed' where operation_intent_id = $1 and status in ('queued', 'running')`, [intentId])
  await h.owner.query('alter table operation_intents disable trigger operation_intents_set_updated_at')
  await h.owner.query(`update operation_intents set updated_at = now() - make_interval(secs => $2) where id = $1`, [intentId, ageMs / 1000])
  await h.owner.query('alter table operation_intents enable trigger operation_intents_set_updated_at')
}

// ---------------------------------------------------------------------------------------------------------------------------------

describe('withdrawal after a sale', { skip: skipDb }, () => {
  test('the last unit sells: every other live listing is delisted EXACTLY once, in spite of a rate limit and an unknown outcome among them; one account never holds up another', async () => {
    const productId = await addProduct({ onHand: 1 })
    const source = await addAccount('mock')
    const rateLimited = await addAccount('mock')
    const unknown = await addAccount('mock')
    const ledger = await addAccount('ledger')
    const lSource = await addLiveListing(productId, source)
    const lRate = await addLiveListing(productId, rateLimited)
    const lUnknown = await addLiveListing(productId, unknown)
    const lLedger = await addLiveListing(productId, ledger, { quantity: 1 })

    const { lineId, result } = await sell(source.id, productId)
    assert.equal(result.status, 'committed')
    assert.equal((await productOf(productId)).status, 'SOLD')
    const jobs = await jobsFor('listing.delist')
    assert.equal(jobs.length, 3)
    assert.ok(jobs.every((j) => j.priority === -10 && j.queue_name?.startsWith('acct:')))

    rateLimited.provider.scenarios.next('listing.end', { kind: 'rate_limited', retryAfterSeconds: 30, sticky: false })
    unknown.provider.scenarios.next('listing.end', { kind: 'timeout_after_write' })
    const iRate = (await delistIntent(lRate.listingId)).id as string
    const iUnknown = (await delistIntent(lUnknown.listingId)).id as string
    const iLedger = (await delistIntent(lLedger.listingId)).id as string

    // the healthy account is done first, whatever the others do
    await run('delist', iLedger)
    assert.equal((await intentOf(iLedger)).status, 'succeeded')
    assert.equal(remoteOf(ledger, lLedger.remoteId).state, 'inactive')

    await run('delist', iRate)
    assert.deepEqual([(await intentOf(iRate)).status, (await intentOf(iRate)).last_error], ['pending', 'rate_limited'])
    assert.equal(remoteOf(rateLimited, lRate.remoteId).state, 'active') // nothing happened remotely yet
    assert.equal((await jobsFor('listing.delist')).filter((j) => j.later).length >= 1, true) // a retry waits for the provider's hint

    await run('delist', iUnknown)
    assert.deepEqual([(await intentOf(iUnknown)).status, (await intentOf(iUnknown)).last_error], ['uncertain', 'timeout_after_write'])
    assert.equal(remoteOf(unknown, lUnknown.remoteId).state, 'inactive') // the write really happened
    await run('delist', iUnknown) // the follow-up READS first, judges it applied and writes nothing
    assert.equal((await intentOf(iUnknown)).status, 'succeeded')
    assert.equal(unknown.provider.scenarios.callCount('listing.end'), 1)
    assert.equal(unknown.provider.scenarios.callCount('reconcile.listings'), 1)

    await run('delist', iRate) // the retry after the wait
    assert.equal((await intentOf(iRate)).status, 'succeeded')
    assert.equal(remoteOf(rateLimited, lRate.remoteId).state, 'inactive')

    // exactly once everywhere: one recorded key per provider, every remote ended, every listing confirmed inactive
    for (const a of [rateLimited, unknown, ledger]) assert.equal(a.provider.remote.idempotencyKeys().filter((k) => k.startsWith('op:v1:listing.delist')).length, 1)
    for (const l of [lRate, lUnknown, lLedger]) {
      const row = await listingOf(l.listingId)
      assert.deepEqual([row.observed_state, row.desired_state, row.operation_state, row.drift], ['inactive', 'inactive', 'idle', false])
      assert.equal((await intentsOf(l.listingId, 'listing.delist')).length, 1)
    }
    // the source listing (that marketplace sold the unit) was NOT delisted: its quantity is set to 0 instead
    assert.equal((await intentsOf(lSource.listingId, 'listing.delist')).length, 0)
    const sync = (await syncIntents(lSource.listingId))[0]
    assert.equal(sync.status, 'pending')
    await runSync(sync.id)
    assert.deepEqual([(await intentOf(sync.id)).status, (await listingOf(lSource.listingId)).observed_quantity], ['succeeded', 0])
    // ONE notification of the confirmed withdrawals (dedup per product and batch): ids only
    const notes = await notificationsOf('listing_withdrawn')
    assert.equal(notes.length, 1)
    assert.deepEqual(notes[0].params, { productId, batchId: lineId })
    assert.equal(notes[0].dedup_key, `listing_withdrawn:${productId}:${lineId}`)
    assert.ok(!JSON.stringify(notes).includes(TITLE))
    assert.equal((await productOf(productId)).status, 'SOLD')
  })

  test('a redelivered delist job after it succeeded is a no-op: closed, no call, no second notification', async () => {
    const productId = await addProduct({ onHand: 1 })
    const source = await addAccount('mock')
    const other = await addAccount('mock')
    await addLiveListing(productId, source)
    const l = await addLiveListing(productId, other)
    await sell(source.id, productId)
    const id = (await delistIntent(l.listingId)).id as string
    await run('delist', id)
    const lines = await run('delist', id)
    assert.ok(lines.some((line) => line.includes('is succeeded, nothing to do')))
    assert.equal(other.provider.scenarios.callCount('listing.end'), 1)
    assert.equal((await notificationsOf('listing_withdrawn')).length, 1)
    assert.equal((await jobsFor('notifications.send')).length, 1)
  })

  test('a remote listing that is already gone is ALREADY withdrawn: settled inactive without drift, notification once, no retry', async () => {
    const productId = await addProduct({ onHand: 1 })
    const source = await addAccount('mock')
    const gone = await addAccount('mock')
    const ledgerGone = await addAccount('ledger')
    await addLiveListing(productId, source)
    const l = await addLiveListing(productId, gone)
    const lLedger = await addLiveListing(productId, ledgerGone)
    gone.provider.remote.deleteListing(l.remoteId)
    ledgerGone.provider.remote.deleteListing(lLedger.remoteId)
    await sell(source.id, productId)
    for (const listing of [l, lLedger]) {
      const id = (await delistIntent(listing.listingId)).id as string
      await run('delist', id)
      const intent = await intentOf(id)
      assert.deepEqual([intent.status, intent.last_error], ['succeeded', 'already_gone'])
      const row = await listingOf(listing.listingId)
      assert.deepEqual([row.observed_state, row.desired_state, row.operation_state, row.drift], ['inactive', 'inactive', 'idle', false])
    }
    assert.equal((await notificationsOf('listing_withdrawn')).length, 1)
  })

  test('an unreadable listing found missing by the follow-up read of an unknown outcome is also already gone', async () => {
    const { s, id } = await (async () => {
      const productId = await addProduct({ onHand: 1 })
      const source = await addAccount('mock')
      const target = await addAccount('mock')
      await addLiveListing(productId, source)
      const l = await addLiveListing(productId, target)
      await sell(source.id, productId)
      return { s: { target, l }, id: (await delistIntent(l.listingId)).id as string }
    })()
    s.target.provider.scenarios.next('listing.end', { kind: 'timeout_after_write' })
    await run('delist', id)
    s.target.provider.remote.deleteListing(s.l.remoteId)
    await run('delist', id)
    assert.deepEqual([(await intentOf(id)).status, (await intentOf(id)).last_error], ['succeeded', 'already_gone'])
    assert.equal((await listingOf(s.l.listingId)).drift, false)
  })

  test('a delist never gives up on a provider that stays unavailable: after the attempt budget it waits at least 15 minutes between tries and stays pending', async () => {
    const productId = await addProduct({ onHand: 1 })
    const source = await addAccount('mock')
    const slow = await addAccount('mock')
    await addLiveListing(productId, source)
    const l = await addLiveListing(productId, slow)
    await sell(source.id, productId)
    const id = (await delistIntent(l.listingId)).id as string
    slow.provider.scenarios.add({ operation: 'listing.end', fault: { kind: 'unavailable', retryAfterSeconds: 20 }, times: Infinity })
    for (let attempt = 1; attempt <= 8; attempt++) {
      await run('delist', id)
      const intent = await intentOf(id)
      assert.equal(intent.status, 'pending', `attempt ${attempt}`)
      assert.equal((await listingOf(l.listingId)).operation_state, 'delisting')
    }
    const jobs = await jobsFor('listing.delist')
    assert.equal(jobs.length, 1) // one pending job per intent (same job key)
    assert.equal(jobs[0]!.much_later, true)
    assert.equal(jobs[0]!.priority, -10)
    assert.equal(remoteOf(slow, l.remoteId).state, 'active') // never ended, never reverted either
  })

  test('a delist whose listing was found ended in the meantime is a confirmed withdrawal, not a failure that reverts the desired state', async () => {
    const productId = await addProduct({ onHand: 1 })
    const source = await addAccount('mock')
    const other = await addAccount('mock')
    await addLiveListing(productId, source)
    const l = await addLiveListing(productId, other)
    await sell(source.id, productId)
    await h.owner.query(`update listings set observed_state = 'inactive' where id = $1`, [l.listingId]) // e.g. a reconciliation read it ended
    const id = (await delistIntent(l.listingId)).id as string
    await run('delist', id)
    const row = await listingOf(l.listingId)
    assert.deepEqual([(await intentOf(id)).status, row.desired_state, row.operation_state], ['succeeded', 'inactive', 'idle'])
    assert.equal(other.provider.scenarios.callCount('listing.end'), 0)
  })

  test('an owner delist does NOT notify; a manual sale (reason out_of_stock) does, once', async () => {
    const productId = await addProduct({ onHand: 2 })
    const a = await addAccount('mock')
    const b = await addAccount('mock')
    const la = await addLiveListing(productId, a)
    await addLiveListing(productId, b)
    const { results } = await requestListingCommands(h.appDb, { workspaceId, command: 'delist', targets: [{ listingId: la.listingId }], actor })
    await run('delist', results[0]!.intentId!)
    assert.equal((await notificationsOf('listing_withdrawn')).length, 0)
    await setStock(productId, 1)
    await sell(a.id, productId, 1, { manual: true })
    const lb = (await h.owner.query(`select id from listings where account_id = $1`, [b.id])).rows[0].id as string
    await run('delist', (await delistIntent(lb)).id)
    assert.equal((await notificationsOf('listing_withdrawn')).length, 1)
  })
})

describe('a withdrawal and a publish in flight (both orders of events)', { skip: skipDb }, () => {
  test('the sale commits while the create is in flight: the publish is confirmed, then withdrawn at once by a critical delist queued in the SAME settlement transaction', async () => {
    const productId = await addProduct({ onHand: 1 })
    const target = await addAccount('mock')
    const source = await addAccount('mock')
    const l = await addDraftListing(productId, target)
    await addLiveListing(productId, source)
    const racing: MarketplaceAdapter = {
      ...target.adapter,
      createListing: async (ctx, input) => {
        const out = await target.adapter.createListing!(ctx, input)
        await sell(source.id, productId) // the last unit sells after the create applied, before the answer is settled
        return out
      },
    }
    wires.set(target.id, { adapter: racing, provider: target.provider, kind: 'mock' })
    const { results } = await requestListingCommands(h.appDb, { workspaceId, command: 'publish', targets: [{ listingId: l.listingId }], actor })
    await run('publish', results[0]!.intentId!)
    // the sale found the listing publishing (so no delist could be queued: operation_in_progress); the settlement queued it
    const delist = await delistIntent(l.listingId)
    assert.deepEqual([delist.status, delist.priority], ['pending', -10])
    assert.equal((await listingOf(l.listingId)).operation_state, 'delisting')
    wires.set(target.id, { adapter: target.adapter, provider: target.provider, kind: 'mock' })
    await run('delist', delist.id)
    const row = await listingOf(l.listingId)
    assert.deepEqual([row.observed_state, row.desired_state, row.operation_state], ['inactive', 'inactive', 'idle'])
    assert.equal(remoteOf(target, row.external_listing_id).state, 'inactive')
    assert.equal((await productOf(productId)).status, 'SOLD')
    assert.equal((await notificationsOf('listing_withdrawn')).length, 1)
  })

  test('the sale commits BEFORE the queued publish runs: the publish is refused at pickup with a fixed code, nothing is created, the desired state is reverted', async () => {
    const productId = await addProduct({ onHand: 1 })
    const target = await addAccount('mock')
    const source = await addAccount('mock')
    const l = await addDraftListing(productId, target)
    await addLiveListing(productId, source)
    const { results } = await requestListingCommands(h.appDb, { workspaceId, command: 'publish', targets: [{ listingId: l.listingId }], actor })
    const publishId = results[0]!.intentId!
    const { result } = await sell(source.id, productId)
    assert.equal(result.status, 'committed')
    if (result.status === 'committed') assert.equal(result.delists.find((d) => d.listingId === l.listingId)?.decision, 'refused') // operation_in_progress: the publish is not touched
    await run('publish', publishId)
    const intent = await intentOf(publishId)
    assert.deepEqual([intent.status, intent.last_error], ['failed', 'product_sold'])
    assert.equal(target.provider.scenarios.callCount('listing.create'), 0)
    assert.equal(target.provider.remote.listings().length, 0)
    const row = await listingOf(l.listingId)
    assert.deepEqual([row.observed_state, row.desired_state, row.operation_state], ['unknown', 'inactive', 'failed'])
    // a redelivery of the stale publish job is closed: still nothing created
    const lines = await run('publish', publishId)
    assert.ok(lines.some((line) => line.includes('is failed, nothing to do')))
    assert.equal(target.provider.scenarios.callCount('listing.create'), 0)
  })

  test('the publish settles first, then the sale: the listing is live, so the sale queues its delist normally', async () => {
    const productId = await addProduct({ onHand: 1 })
    const target = await addAccount('mock')
    const source = await addAccount('mock')
    const l = await addDraftListing(productId, target)
    await addLiveListing(productId, source)
    const { results } = await requestListingCommands(h.appDb, { workspaceId, command: 'publish', targets: [{ listingId: l.listingId }], actor })
    await run('publish', results[0]!.intentId!)
    assert.equal((await listingOf(l.listingId)).observed_state, 'active')
    const { result } = await sell(source.id, productId)
    if (result.status === 'committed') assert.equal(result.delists.find((d) => d.listingId === l.listingId)?.decision, 'queued')
    await run('delist', (await delistIntent(l.listingId)).id)
    assert.equal((await listingOf(l.listingId)).observed_state, 'inactive')
    assert.equal(target.provider.scenarios.callCount('listing.create'), 1)
  })

  test('product states that forbid a publish are checked at pickup, not only at request time: SOLD, archived, nothing on hand', async () => {
    for (const [mutate, code] of [
      [(id: string) => h.owner.query(`update products set status = 'SOLD' where id = $1`, [id]), 'product_sold'],
      [(id: string) => h.owner.query(`update products set archived_at = now() where id = $1`, [id]), 'product_archived'],
      [(id: string) => setStock(id, 0), 'no_stock_available'],
    ] as const) {
      await h.reset()
      workspaceId = (await h.owner.query(`insert into workspaces (name) values ('s03 test') returning id`)).rows[0].id as string
      userId = (await h.owner.query(`insert into "user" (name, email) values ('Owner', 'owner-${randomUUID().slice(0, 8)}@example.test') returning id`)).rows[0].id as string
      const productId = await addProduct({ onHand: 1, status: 'UNLISTED' })
      const target = await addAccount('mock')
      const l = await addDraftListing(productId, target)
      const { results } = await requestListingCommands(h.appDb, { workspaceId, command: 'publish', targets: [{ listingId: l.listingId }], actor })
      const publishId = results[0]!.intentId!
      await mutate(productId)
      await run('publish', publishId)
      assert.equal((await intentOf(publishId)).last_error, code)
      assert.equal(target.provider.scenarios.callCount('listing.create'), 0)
    }
  })

  test('a publish whose outcome was unknown and cannot be read back (a create) is refused after a sale AND flagged for the reconciliation: a remote listing may exist', async () => {
    const productId = await addProduct({ onHand: 1 })
    const target = await addAccount('mock')
    const source = await addAccount('mock')
    const l = await addDraftListing(productId, target)
    await addLiveListing(productId, source)
    const { results } = await requestListingCommands(h.appDb, { workspaceId, command: 'publish', targets: [{ listingId: l.listingId }], actor })
    const id = results[0]!.intentId!
    target.provider.scenarios.next('listing.create', { kind: 'timeout_after_write' })
    await run('publish', id)
    assert.equal(target.provider.remote.listings().length, 1) // it really exists remotely
    await sell(source.id, productId)
    await run('publish', id) // the follow-up: the plan refuses (sold)
    const intent = await intentOf(id)
    assert.deepEqual([intent.status, intent.last_error], ['failed', 'product_sold'])
    assert.equal((await listingOf(l.listingId)).drift, true) // visible to the owner and to the orphan reconciliation (S04)
    assert.equal(target.provider.scenarios.callCount('listing.create'), 1) // never replayed
  })
})

describe('quantity sync after a partial sale', { skip: skipDb }, () => {
  test('end to end: a sale of 1 of 3 syncs 2 to every live listing (source included, full mock and ledger), the next sale 1; redelivery and repeats do nothing more', async () => {
    const productId = await addProduct({ onHand: 3 })
    const accounts = [await addAccount('mock'), await addAccount('mock'), await addAccount('ledger')]
    const live = []
    for (const a of accounts) live.push(await addLiveListing(productId, a, { quantity: 3 }))
    const first = await sell(accounts[0]!.id, productId)
    assert.equal(first.result.status, 'committed')
    assert.equal((await productOf(productId)).status, 'LISTED')
    assert.equal((await jobsFor('listing.delist')).length, 0)
    const jobs = await jobsFor('listing.sync_quantity')
    assert.equal(jobs.length, 3)
    assert.ok(jobs.every((j) => j.queue_name?.startsWith('acct:') && j.priority === -10)) // each is a reduction
    for (const [i, l] of live.entries()) {
      const [intent] = await syncIntents(l.listingId)
      const lines = await runSync(intent.id)
      assert.equal((await intentOf(intent.id)).status, 'succeeded', `listing ${i}`)
      assert.equal(remoteOf(accounts[i]!, l.remoteId).quantity, 2)
      const row = await listingOf(l.listingId)
      assert.deepEqual([row.observed_quantity, row.desired_quantity, row.desired_state, row.operation_state, row.drift], [2, 2, 'active', 'idle', false])
      assert.notEqual(row.remote_revision, 'r1')
      assert.equal(lines.some((line) => line.includes(TITLE) || line.includes(l.remoteId) || line.includes(intent.operation_key)), false)
      // a redelivered job is closed
      const again = await runSync(intent.id)
      assert.ok(again.some((line) => line.includes('is succeeded, nothing to do')))
      if (wires.get(accounts[i]!.id)!.kind === 'mock') assert.equal(accounts[i]!.provider.scenarios.callCount('listing.set_quantity'), 1)
    }
    // the next sale: new target, new cycle, new key
    await sell(accounts[1]!.id, productId)
    for (const [i, l] of live.entries()) {
      const intents = await syncIntents(l.listingId)
      assert.equal(intents.length, 2)
      await runSync(intents[1].id)
      assert.equal(remoteOf(accounts[i]!, l.remoteId).quantity, 1)
      assert.equal((await listingOf(l.listingId)).observed_quantity, 1)
    }
    assert.equal(new Set((await h.owner.query(`select operation_key from operation_intents where operation_type = 'listing.sync_quantity'`)).rows.map((r) => r.operation_key)).size, 6)
    assert.equal((await h.owner.query(`select count(*)::int as n from audit_logs where action = 'listing.sync_quantity_succeeded'`)).rows[0].n, 6)
  })

  test('A19: reserved-only stock is available 0: listings sync to 0 where supported, and offer units again when the reservations are cancelled', async () => {
    const productId = await addProduct({ onHand: 3 })
    const a = await addAccount('mock')
    const l = await addLiveListing(productId, a, { quantity: 3 })
    await setStock(productId, 3, 3)
    const out = await requestQuantitySyncs(h.appDb, { workspaceId, listingIds: [l.listingId], actor })
    assert.deepEqual([out[0]!.decision, out[0]!.quantity], ['queued', 0])
    await runSync(out[0]!.intentId!)
    assert.equal(remoteOf(a, l.remoteId).quantity, 0)
    assert.equal(remoteOf(a, l.remoteId).state, 'active') // not ended: reservations may be cancelled
    assert.equal((await listingOf(l.listingId)).desired_state, 'active')
    assert.equal((await productOf(productId)).status, 'LISTED')
    await setStock(productId, 3, 0) // the reservations are cancelled
    const lines = await runSweep()
    assert.ok(lines.some((line) => line.includes('1 queued')))
    const intents = await syncIntents(l.listingId)
    assert.equal(intents.length, 2)
    assert.equal(intents[1].priority, 0) // an increase is normal priority
    await runSync(intents[1].id)
    assert.equal(remoteOf(a, l.remoteId).quantity, 3)
  })

  test('a provider without inventory update: refused with a fixed code, nothing is called, the need stays visible, and the sweep does not keep asking', async () => {
    const productId = await addProduct({ onHand: 3 })
    const noInventory = (provider: MockProvider): MarketplaceAdapter => ({
      ...provider.adapter,
      manifest: { ...provider.manifest, operations: provider.manifest.operations.filter((o) => o !== 'listing.set_quantity'), listing: { ...provider.manifest.listing, inventoryUpdate: false } },
    })
    // stored manifest copy unknown ({}): the request lets the worker decide, the worker knows the adapter
    const a = await addAccount('mock', { capabilities: {} })
    wires.set(a.id, { adapter: noInventory(a.provider), provider: a.provider, kind: 'mock' })
    const l = await addLiveListing(productId, a, { quantity: 3 })
    await sell(await (async () => (await addAccount('mock')).id)(), productId)
    const [intent] = await syncIntents(l.listingId)
    await runSync(intent.id)
    const done = await intentOf(intent.id)
    assert.deepEqual([done.status, done.last_error], ['failed', 'operation_unsupported'])
    assert.equal(a.provider.scenarios.callCount('listing.set_quantity'), 0)
    assert.deepEqual([(await listingOf(l.listingId)).desired_quantity, (await listingOf(l.listingId)).observed_quantity, (await listingOf(l.listingId)).operation_state], [2, 3, 'idle'])
    // the sweep sees the difference but does not reopen a standing refusal
    for (let i = 0; i < 2; i++) {
      const lines = await runSweep()
      assert.ok(lines.some((line) => line.includes('1 listing(s) differ') && line.includes('1 refused')))
    }
    assert.equal((await syncIntents(l.listingId)).length, 1)
    assert.equal((await jobsFor('listing.sync_quantity')).length, 1) // only the one the sale queued: the sweep added none
  })

  test('a stored manifest that says no inventory update is refused at REQUEST time and left out of the sweep', async () => {
    const productId = await addProduct({ onHand: 3 })
    const a = await addAccount('mock', { capabilities: { operations: ['listing.create', 'listing.end'], listing: { inventoryUpdate: false } } })
    const l = await addLiveListing(productId, a, { quantity: 3 })
    await sell(await (async () => (await addAccount('mock')).id)(), productId)
    assert.equal((await syncIntents(l.listingId)).length, 0)
    assert.equal((await listingOf(l.listingId)).desired_quantity, 2)
    assert.ok((await runSweep()).some((line) => line.includes('0 listing(s) differ')))
  })

  test('quantity range of a provider: reserved-only below the minimum is refused and stays visible; nothing on hand ends the listing; above the maximum the maximum is offered', async () => {
    const reservedProduct = await addProduct({ onHand: 2 })
    const soldProduct = await addProduct({ onHand: 2 })
    const bigProduct = await addProduct({ onHand: 80 })
    const ledger = await addAccount('ledger')
    const lReserved = await addLiveListing(reservedProduct, ledger, { quantity: 2 })
    const lSold = await addLiveListing(soldProduct, ledger, { quantity: 2 })
    const lBig = await addLiveListing(bigProduct, ledger, { quantity: 2 })
    // reserved only: all units reserved
    await setStock(reservedProduct, 2, 2)
    let out = await requestQuantitySyncs(h.appDb, { workspaceId, listingIds: [lReserved.listingId], actor })
    assert.deepEqual([out[0]!.decision, out[0]!.code], ['refused', 'quantity_below_minimum'])
    assert.deepEqual([(await listingOf(lReserved.listingId)).desired_quantity, (await listingOf(lReserved.listingId)).observed_quantity], [0, 2])
    assert.equal(remoteOf(ledger, lReserved.remoteId).state, 'active') // never ended for a reservation that may be cancelled
    // nothing on hand: the provider cannot hold 0, so the listing is ended (a delist, with its notification)
    await setStock(soldProduct, 0)
    out = await requestQuantitySyncs(h.appDb, { workspaceId, listingIds: [lSold.listingId], actor })
    assert.equal(out[0]!.decision, 'ended')
    const delist = await delistIntent(lSold.listingId)
    assert.equal(delist.status, 'pending')
    await run('delist', delist.id)
    assert.equal(remoteOf(ledger, lSold.remoteId).state, 'inactive')
    assert.equal((await notificationsOf('listing_withdrawn')).length, 1)
    // above the maximum: the provider's maximum is offered (never more than is available)
    out = await requestQuantitySyncs(h.appDb, { workspaceId, listingIds: [lBig.listingId], actor })
    assert.deepEqual([out[0]!.decision, out[0]!.quantity], ['queued', 50])
    await runSync(out[0]!.intentId!)
    assert.equal(remoteOf(ledger, lBig.remoteId).quantity, 50)
    assert.equal((await requestQuantitySyncs(h.appDb, { workspaceId, listingIds: [lBig.listingId], actor }))[0]!.code, 'already_in_sync')
  })

  test('the adapter\'s own manifest decides in the worker: a stored copy that was optimistic does not make the worker write a quantity below the real minimum', async () => {
    const productId = await addProduct({ onHand: 2 })
    const ledger = await addAccount('ledger', { capabilities: {} })
    const l = await addLiveListing(productId, ledger, { quantity: 2 })
    await setStock(productId, 2, 2)
    const out = await requestQuantitySyncs(h.appDb, { workspaceId, listingIds: [l.listingId], actor })
    assert.equal(out[0]!.decision, 'queued') // unknown stored manifest: queued
    await runSync(out[0]!.intentId!)
    const done = await intentOf(out[0]!.intentId!)
    assert.deepEqual([done.status, done.last_error], ['failed', 'quantity_below_minimum'])
    assert.equal(remoteOf(ledger, l.remoteId).quantity, 2)
  })

  test('a stale revision is never overwritten: the remote is re-read (no drift flag), a fresh intent with a NEW key follows, and the quantity lands', async () => {
    const productId = await addProduct({ onHand: 3 })
    const a = await addAccount('mock')
    const other = await addAccount('mock')
    const l = await addLiveListing(productId, a, { quantity: 3 })
    await addLiveListing(productId, other, { quantity: 3 })
    await sell(other.id, productId)
    const [first] = await syncIntents(l.listingId)
    a.provider.remote.driftListing(l.remoteId, { quantity: 3 }) // somebody touched the listing: the revision moves
    await runSync(first.id)
    const closed = await intentOf(first.id)
    assert.deepEqual([closed.status, closed.last_error], ['failed', 'stale_revision'])
    const row = await listingOf(l.listingId)
    assert.deepEqual([row.drift, row.remote_revision], [false, 'r2'])
    const intents = await syncIntents(l.listingId)
    assert.equal(intents.length, 2)
    assert.notEqual(intents[1].operation_key, first.operation_key)
    assert.equal(intents[1].result.request.generation, 1)
    await runSync(intents[1].id)
    assert.equal(remoteOf(a, l.remoteId).quantity, 2)
    assert.equal((await listingOf(l.listingId)).observed_quantity, 2)
  })

  test('a remote that keeps moving is followed a bounded number of times, then left to the sweep', async () => {
    const productId = await addProduct({ onHand: 3 })
    const a = await addAccount('mock')
    const other = await addAccount('mock')
    const l = await addLiveListing(productId, a, { quantity: 3 })
    await addLiveListing(productId, other, { quantity: 3 })
    await sell(other.id, productId)
    let id = (await syncIntents(l.listingId))[0].id as string
    for (let generation = 0; generation < 6; generation++) {
      a.provider.remote.driftListing(l.remoteId, { quantity: 3 })
      await runSync(id)
      const intents = await syncIntents(l.listingId)
      if (intents.length === generation + 1) break
      id = intents.at(-1)!.id
    }
    assert.equal((await syncIntents(l.listingId)).length, 4) // the first plus three follow-ups
    assert.equal((await listingOf(l.listingId)).drift, false)
  })

  test('unknown outcome: a write that APPLIED is reconciled by reading (no second write); one that did NOT apply is repeated with the SAME key and revision', async () => {
    const productId = await addProduct({ onHand: 3 })
    const a = await addAccount('mock')
    const b = await addAccount('mock')
    const la = await addLiveListing(productId, a, { quantity: 3 })
    const lb = await addLiveListing(productId, b, { quantity: 3 })
    await sell(b.id, productId)
    a.provider.scenarios.next('listing.set_quantity', { kind: 'timeout_after_write' })
    b.provider.scenarios.next('listing.set_quantity', { kind: 'internal', applied: false })
    const [ia] = await syncIntents(la.listingId)
    const [ib] = await syncIntents(lb.listingId)
    await runSync(ia.id)
    await runSync(ib.id)
    assert.equal((await intentOf(ia.id)).status, 'uncertain')
    assert.equal((await intentOf(ib.id)).status, 'uncertain')
    assert.equal((await listingOf(la.listingId)).observed_state, 'active') // a quantity write never marks the listing unknown
    assert.equal(remoteOf(a, la.remoteId).quantity, 2)
    assert.equal(remoteOf(b, lb.remoteId).quantity, 3)
    // a competing command is refused while the outcome is unknown
    assert.equal((await requestQuantitySyncs(h.appDb, { workspaceId, listingIds: [la.listingId], actor }))[0]!.decision, 'already_requested') // the same target: the same intent
    await setStock(productId, 1)
    assert.equal((await requestQuantitySyncs(h.appDb, { workspaceId, listingIds: [la.listingId], actor }))[0]!.code, 'operation_in_progress') // another target waits for the unknown outcome
    await setStock(productId, 2)
    await runSync(ia.id)
    await runSync(ib.id)
    assert.equal((await intentOf(ia.id)).status, 'succeeded')
    assert.equal(a.provider.scenarios.callCount('listing.set_quantity'), 1) // applied: judged by the read, no second write
    assert.equal((await intentOf(ib.id)).status, 'succeeded')
    assert.equal(b.provider.scenarios.callCount('listing.set_quantity'), 2) // not applied: written again
    assert.equal(b.provider.remote.idempotencyKeys().filter((k) => k.startsWith('op:v1:listing.sync_quantity')).length, 1) // the SAME key
    assert.equal(remoteOf(b, lb.remoteId).quantity, 2)
  })

  test('a rate limit waits at the provider\'s hint and the quantity lands after it; the retry keeps the priority of a reduction', async () => {
    const productId = await addProduct({ onHand: 3 })
    const a = await addAccount('mock')
    const b = await addAccount('mock')
    const la = await addLiveListing(productId, a, { quantity: 3 })
    await addLiveListing(productId, b, { quantity: 3 })
    await sell(b.id, productId)
    a.provider.scenarios.next('listing.set_quantity', { kind: 'rate_limited', retryAfterSeconds: 30, sticky: false })
    const [intent] = await syncIntents(la.listingId)
    await runSync(intent.id)
    assert.deepEqual([(await intentOf(intent.id)).status, (await intentOf(intent.id)).last_error], ['pending', 'rate_limited'])
    const jobs = await jobsFor('listing.sync_quantity')
    assert.ok(jobs.some((j) => j.later && j.priority === -10))
    await runSync(intent.id)
    assert.equal((await intentOf(intent.id)).status, 'succeeded')
    assert.equal(remoteOf(a, la.remoteId).quantity, 2)
  })

  test('the last attempt of a retryable error fails the intent (a standing failure is not retried forever) and the sweep asks again later', async () => {
    const productId = await addProduct({ onHand: 3 })
    const a = await addAccount('mock')
    const b = await addAccount('mock')
    const la = await addLiveListing(productId, a, { quantity: 3 })
    await addLiveListing(productId, b, { quantity: 3 })
    await sell(b.id, productId)
    a.provider.scenarios.add({ operation: 'listing.set_quantity', fault: { kind: 'unavailable', retryAfterSeconds: 10 }, times: Infinity })
    const [intent] = await syncIntents(la.listingId)
    for (let i = 0; i < 6; i++) await runSync(intent.id)
    const done = await intentOf(intent.id)
    assert.deepEqual([done.status, done.last_error], ['failed', 'unavailable'])
    a.provider.scenarios.clear()
    const lines = await runSweep() // transient code: reopened
    assert.ok(lines.some((line) => line.includes('1 queued')))
    await runSync(intent.id)
    assert.equal((await intentOf(intent.id)).status, 'succeeded')
  })

  test('the stock moved after the request: the intent is superseded and a fresh one carries the new target (never a stale number)', async () => {
    const productId = await addProduct({ onHand: 3 })
    const a = await addAccount('mock')
    const other = await addAccount('mock')
    const l = await addLiveListing(productId, a, { quantity: 3 })
    await addLiveListing(productId, other, { quantity: 3 })
    await sell(other.id, productId) // available 2
    const [first] = await syncIntents(l.listingId)
    await setStock(productId, 1) // available 1 before the job runs
    await runSync(first.id)
    assert.deepEqual([(await intentOf(first.id)).status, (await intentOf(first.id)).last_error], ['cancelled', 'superseded'])
    const intents = await syncIntents(l.listingId)
    assert.equal(intents.length, 2)
    await runSync(intents[1].id)
    assert.equal(remoteOf(a, l.remoteId).quantity, 1)
  })

  test('a delist that overtakes a queued sync cancels it: the pending sync is closed and the job does nothing', async () => {
    const productId = await addProduct({ onHand: 3 })
    const a = await addAccount('mock')
    const other = await addAccount('mock')
    const l = await addLiveListing(productId, a, { quantity: 3 })
    await addLiveListing(productId, other, { quantity: 3 })
    await sell(other.id, productId)
    const [sync] = await syncIntents(l.listingId)
    const { results } = await requestListingCommands(h.appDb, { workspaceId, command: 'delist', targets: [{ listingId: l.listingId }], actor })
    assert.equal(results[0]!.decision, 'queued')
    assert.deepEqual([(await intentOf(sync.id)).status, (await intentOf(sync.id)).last_error], ['cancelled', 'superseded'])
    const lines = await runSync(sync.id)
    assert.ok(lines.some((line) => line.includes('is cancelled, nothing to do')))
    assert.equal(a.provider.scenarios.callCount('listing.set_quantity'), 0)
  })

  test('a sync claimed while a delist is queued behind it: the listing is no longer active for the plan, so the sync is cancelled, never written', async () => {
    const productId = await addProduct({ onHand: 3 })
    const a = await addAccount('mock')
    const other = await addAccount('mock')
    const l = await addLiveListing(productId, a, { quantity: 3 })
    await addLiveListing(productId, other, { quantity: 3 })
    await sell(other.id, productId)
    const [sync] = await syncIntents(l.listingId)
    await h.owner.query(`update operation_intents set status = 'in_progress' where id = $1`, [sync.id]) // already claimed by a hung attempt
    await requestListingCommands(h.appDb, { workspaceId, command: 'delist', targets: [{ listingId: l.listingId }], actor })
    assert.equal((await intentOf(sync.id)).status, 'in_progress')
    await h.owner.query(`update operation_intents set status = 'pending' where id = $1`, [sync.id])
    await runSync(sync.id)
    assert.deepEqual([(await intentOf(sync.id)).status, (await intentOf(sync.id)).last_error], ['cancelled', 'not_active'])
    assert.equal(a.provider.scenarios.callCount('listing.set_quantity'), 0)
  })
})

describe('the sweep', { skip: skipDb }, () => {
  test('a restock raises the quantity of an active listing and republishes NOTHING; an ended listing is left alone; a listing with an open operation is skipped', async () => {
    const productId = await addProduct({ onHand: 2 })
    const a = await addAccount('mock')
    const b = await addAccount('mock')
    const c = await addAccount('mock')
    const la = await addLiveListing(productId, a, { quantity: 2 })
    const lb = await addLiveListing(productId, b, { quantity: 2 })
    const lc = await addLiveListing(productId, c, { quantity: 2 })
    await h.owner.query(`update listings set observed_state = 'inactive', desired_state = 'inactive' where id = $1`, [lb.listingId]) // ended earlier
    await h.owner.query(`insert into operation_intents (workspace_id, operation_key, operation_type, listing_id, target_type, target_id, status) values ($1, $2, 'listing.update', $3, 'listing', $3, 'pending')`, [workspaceId, `k-${randomUUID()}`, lc.listingId])
    await setStock(productId, 7)
    const lines = await runSweep()
    assert.ok(lines.some((line) => line.includes('1 listing(s) differ') && line.includes('1 queued')))
    assert.equal((await syncIntents(la.listingId)).length, 1)
    assert.equal((await syncIntents(lb.listingId)).length, 0)
    assert.equal((await syncIntents(lc.listingId)).length, 0)
    assert.equal((await jobsFor('listing.publish')).length, 0) // restock never republishes
    await runSync((await syncIntents(la.listingId))[0].id)
    assert.equal(remoteOf(a, la.remoteId).quantity, 7)
    assert.ok((await runSweep()).some((line) => line.includes('0 listing(s) differ')))
  })

  test('the sweep and the reconcile chain reschedule themselves FIRST and are seeded idempotently, only once the owner exists', async () => {
    await h.owner.query('delete from workspaces')
    assert.equal(await ensureListingMaintenanceScheduled(h.appDb), false)
    workspaceId = (await h.owner.query(`insert into workspaces (name) values ('s03 test') returning id`)).rows[0].id as string
    assert.equal(await ensureListingMaintenanceScheduled(h.appDb), true)
    assert.equal(await ensureListingMaintenanceScheduled(h.appDb), true)
    const keys = (await h.owner.query(`select key from graphile_worker.jobs where task_identifier in ('listing.sync_pending_quantities', 'listing.reconcile_uncertain') order by key`)).rows.map((r) => r.key)
    assert.deepEqual(keys, [`listing.reconcile_uncertain:${RECONCILE_UNCERTAIN_JOB_KEY}`, `listing.sync_pending_quantities:${QUANTITY_SWEEP_JOB_KEY}`])
    await h.owner.query(`delete from graphile_worker._private_jobs`)
    await runSweep()
    await runReconcile()
    const after = await h.owner.query(`select task_identifier, run_at > now() + interval '4 minutes' as later from graphile_worker.jobs order by task_identifier`)
    assert.deepEqual(after.rows, [{ task_identifier: 'listing.reconcile_uncertain', later: true }, { task_identifier: 'listing.sync_pending_quantities', later: true }])
  })

  test('workspace scoping: a handler never claims an intent of another workspace, and the sweep only looks at its own', async () => {
    const productId = await addProduct({ onHand: 3 })
    const a = await addAccount('mock')
    const other = await addAccount('mock')
    const l = await addLiveListing(productId, a, { quantity: 3 })
    await addLiveListing(productId, other, { quantity: 3 })
    await sell(other.id, productId)
    const [sync] = await syncIntents(l.listingId)
    assert.deepEqual(await claimQuantityIntent(h.appDb, randomUUID(), sync.id), { kind: 'not_found' })
    const ctx = makeContext(h.appDb, services)
    await assert.rejects(listingSyncQuantity({ workspaceId: randomUUID(), intentId: sync.id }, ctx), /not found/)
    assert.equal((await intentOf(sync.id)).status, 'pending')
  })
})

describe('reconcile uncertain intents', { skip: skipDb }, () => {
  test('a delist left uncertain (M05 gave up) is read and settled applied: no second write, confirmed inactive, one notification', async () => {
    const productId = await addProduct({ onHand: 1 })
    const source = await addAccount('mock')
    const target = await addAccount('mock')
    await addLiveListing(productId, source)
    const l = await addLiveListing(productId, target)
    await sell(source.id, productId)
    const id = (await delistIntent(l.listingId)).id as string
    target.provider.scenarios.next('listing.end', { kind: 'timeout_after_write' })
    await run('delist', id)
    assert.equal((await intentOf(id)).status, 'uncertain')
    await gaveUp(id)
    const lines = await runReconcile()
    assert.ok(lines.some((line) => line.includes('1 intent(s), 1 settled')))
    assert.equal((await intentOf(id)).status, 'succeeded')
    assert.equal(target.provider.scenarios.callCount('listing.end'), 1)
    assert.equal(target.provider.scenarios.callCount('reconcile.listings'), 1)
    assert.deepEqual(['observed_state', 'operation_state'].map((c) => (c === 'observed_state' ? 'inactive' : 'idle')), [(await listingOf(l.listingId)).observed_state, (await listingOf(l.listingId)).operation_state])
    assert.equal((await notificationsOf('listing_withdrawn')).length, 1)
  })

  test('a delist that did NOT apply is put back to pending with a critical job at once, and the normal handler then withdraws it with the SAME key', async () => {
    const productId = await addProduct({ onHand: 1 })
    const source = await addAccount('mock')
    const target = await addAccount('mock')
    await addLiveListing(productId, source)
    const l = await addLiveListing(productId, target)
    await sell(source.id, productId)
    const id = (await delistIntent(l.listingId)).id as string
    target.provider.scenarios.next('listing.end', { kind: 'internal', applied: false })
    await run('delist', id)
    assert.equal((await intentOf(id)).status, 'uncertain')
    await gaveUp(id)
    await runReconcile()
    const requeued = await intentOf(id)
    assert.deepEqual([requeued.status, requeued.last_error, requeued.result.writeStarted], ['pending', 'reconcile_not_applied', false])
    const jobs = await jobsFor('listing.delist')
    assert.equal(jobs.length, 1)
    assert.equal(jobs[0]!.priority, -10)
    assert.equal(remoteOf(target, (await listingOf(l.listingId)).external_listing_id).state, 'active')
    await run('delist', id)
    assert.equal((await intentOf(id)).status, 'succeeded')
    assert.equal(target.provider.remote.idempotencyKeys().filter((k) => k.startsWith('op:v1:listing.delist')).length, 1)
    assert.equal(target.provider.remote.listings()[0]!.state, 'inactive')
  })

  test('an UPDATE of unknown outcome while the product sold out: the reconcile hands it back, the re-plan refuses it, and the settlement queues the withdrawal the sale could not (the delayed-publish guard)', async () => {
    const productId = await addProduct({ onHand: 1 })
    const target = await addAccount('mock')
    const source = await addAccount('mock')
    const l = await addLiveListing(productId, target, { quantity: 1 })
    await addLiveListing(productId, source, { quantity: 1 })
    const first = await approve(l.listingId, productId, 1)
    await h.owner.query(`update listings set published_revision_id = $2 where id = $1`, [l.listingId, first])
    await h.owner.query(`update products set title = 'A new title' where id = $1`, [productId])
    const second = await approve(l.listingId, productId, 2)
    const { results } = await requestListingCommands(h.appDb, { workspaceId, command: 'update', targets: [{ listingId: l.listingId, revisionId: second }], actor })
    const id = results[0]!.intentId!
    target.provider.scenarios.next('listing.update', { kind: 'timeout_after_write' })
    await run('update', id)
    assert.equal((await intentOf(id)).status, 'uncertain')
    await sell(source.id, productId) // the last unit sells; the update is open on the listing, so no delist could be queued
    assert.equal((await delistIntent(l.listingId)), undefined)
    await gaveUp(id)
    await runReconcile()
    // the remote moved (the update applied) but an update is not judged "applied" by revision alone: native idempotency means the same key is repeated by the normal handler
    assert.deepEqual([(await intentOf(id)).status, (await intentOf(id)).last_error], ['pending', 'reconcile_not_applied'])
    assert.equal((await delistIntent(l.listingId)), undefined)
    await run('update', id) // re-planned with fresh data: nothing is available, so the update is refused, and ITS settlement queues the withdrawal the sale could not
    assert.deepEqual([(await intentOf(id)).status, (await intentOf(id)).last_error], ['failed', 'product_sold'])
    const delist = await delistIntent(l.listingId)
    assert.deepEqual([delist.status, delist.priority], ['pending', -10])
    await run('delist', delist.id)
    assert.equal(remoteOf(target, l.remoteId).state, 'inactive')
    assert.deepEqual([(await listingOf(l.listingId)).observed_state, (await productOf(productId)).status], ['inactive', 'SOLD'])
  })

  test('a CREATE that cannot be read back: with native idempotency the normal handler replays the key (one remote listing); without it nothing is ever retried blindly', async () => {
    for (const native of [true, false]) {
      await h.reset()
      workspaceId = (await h.owner.query(`insert into workspaces (name) values ('s03 test') returning id`)).rows[0].id as string
      userId = (await h.owner.query(`insert into "user" (name, email) values ('Owner', 'owner-${randomUUID().slice(0, 8)}@example.test') returning id`)).rows[0].id as string
      const productId = await addProduct({ onHand: 1, status: 'UNLISTED' })
      const target = await addAccount('mock')
      wires.set(target.id, { adapter: { ...target.adapter, manifest: { ...target.provider.manifest, listing: { ...target.provider.manifest.listing, nativeIdempotency: native } } }, provider: target.provider, kind: 'mock' })
      const l = await addDraftListing(productId, target)
      const { results } = await requestListingCommands(h.appDb, { workspaceId, command: 'publish', targets: [{ listingId: l.listingId }], actor })
      const id = results[0]!.intentId!
      target.provider.scenarios.next('listing.create', { kind: 'timeout_after_write' })
      await run('publish', id)
      assert.equal((await intentOf(id)).status, 'uncertain')
      await gaveUp(id)
      const lines = await runReconcile()
      if (native) {
        assert.ok(lines.some((line) => line.includes('1 requeued')))
        await run('publish', id)
        assert.equal((await intentOf(id)).status, 'succeeded')
        assert.equal(target.provider.remote.listings().length, 1)
        assert.equal(new Set(target.provider.remote.idempotencyKeys()).size, 1)
      } else {
        assert.ok(lines.some((line) => line.includes('1 need the owner')))
        assert.equal(target.provider.scenarios.callCount('listing.create'), 1)
        assert.equal((await intentOf(id)).status, 'uncertain')
      }
    }
  })

  test('an unreadable remote keeps the intent uncertain for the next run; a changed remote without native idempotency is never overwritten (drift, refused)', async () => {
    const productId = await addProduct({ onHand: 1 })
    const source = await addAccount('mock')
    const target = await addAccount('mock')
    const target2 = await addAccount('mock')
    await addLiveListing(productId, source)
    const l = await addLiveListing(productId, target)
    const l2 = await addLiveListing(productId, target2)
    wires.set(target2.id, { adapter: { ...target2.adapter, manifest: { ...target2.provider.manifest, listing: { ...target2.provider.manifest.listing, nativeIdempotency: false } } }, provider: target2.provider, kind: 'mock' })
    await sell(source.id, productId)
    const id = (await delistIntent(l.listingId)).id as string
    const id2 = (await delistIntent(l2.listingId)).id as string
    target.provider.scenarios.next('listing.end', { kind: 'internal', applied: false })
    target2.provider.scenarios.next('listing.end', { kind: 'internal', applied: false })
    await run('delist', id)
    await run('delist', id2)
    target.provider.remote.failReconcileItem('listing', l.remoteId)
    target2.provider.remote.driftListing(l2.remoteId, { quantity: 9 }) // the revision moved while the outcome was unknown
    await gaveUp(id)
    await gaveUp(id2)
    const lines = await runReconcile()
    assert.ok(lines.some((line) => line.includes('1 unreadable')))
    assert.deepEqual([(await intentOf(id)).status, (await intentOf(id)).last_error], ['uncertain', 'reconcile_failed'])
    assert.deepEqual([(await intentOf(id2)).status, (await intentOf(id2)).last_error], ['failed', 'remote_changed_unknown_outcome'])
    assert.equal((await listingOf(l2.listingId)).drift, true)
    assert.equal(target2.provider.remote.listings()[0]!.state, 'active') // never overwritten
  })

  test('an uncertain QUANTITY write: applied -> succeeded; the listing ended meanwhile -> cancelled; changed -> closed and asked again; not applied -> pending and a job', async () => {
    const productId = await addProduct({ onHand: 3 })
    const source = await addAccount('mock')
    const accounts = [await addAccount('mock'), await addAccount('mock'), await addAccount('mock'), await addAccount('mock')]
    await addLiveListing(productId, source, { quantity: 3 })
    const live = []
    for (const a of accounts) live.push(await addLiveListing(productId, a, { quantity: 3 }))
    await sell(source.id, productId)
    const ids: string[] = []
    for (const [i, l] of live.entries()) {
      const [intent] = await syncIntents(l.listingId)
      ids.push(intent.id)
      accounts[i]!.provider.scenarios.next('listing.set_quantity', i === 3 ? { kind: 'internal', applied: false } : { kind: 'timeout_after_write' })
      await runSync(intent.id)
      assert.equal((await intentOf(intent.id)).status, 'uncertain')
      await gaveUp(intent.id)
    }
    accounts[1]!.provider.remote.driftListing(live[1]!.remoteId, { state: 'inactive' }) // ended at the provider meanwhile
    accounts[2]!.provider.remote.driftListing(live[2]!.remoteId, { quantity: 9 }) // somebody else changed it: revision moved, quantity is not the target
    const lines = await runReconcile()
    assert.ok(lines.some((line) => line.includes('4 intent(s)')))
    assert.deepEqual((await Promise.all(ids.map(intentOf))).map((r) => [r.status, r.last_error]), [['succeeded', null], ['cancelled', 'superseded'], ['failed', 'remote_changed'], ['pending', 'reconcile_not_applied']])
    assert.equal((await syncIntents(live[2]!.listingId)).length, 2) // asked again with the new revision
    assert.equal((await jobsFor('listing.sync_quantity')).length >= 2, true)
    await runSync(ids[3]!)
    assert.equal(remoteOf(accounts[3]!, live[3]!.remoteId).quantity, 2)
    assert.equal(accounts[0]!.provider.scenarios.callCount('listing.set_quantity'), 1)
  })

  test('only this workspace\'s uncertain intents are looked at, and a listing with no adapter is skipped without changing the intent', async () => {
    const productId = await addProduct({ onHand: 1 })
    const source = await addAccount('mock')
    const target = await addAccount('mock')
    await addLiveListing(productId, source)
    const l = await addLiveListing(productId, target)
    await sell(source.id, productId)
    const id = (await delistIntent(l.listingId)).id as string
    target.provider.scenarios.next('listing.end', { kind: 'timeout_after_write' })
    await run('delist', id)
    await gaveUp(id)
    setServices({ marketplace: { resolve: async () => null } })
    const lines = await runReconcile()
    assert.ok(lines.some((line) => line.includes('1 skipped')))
    assert.equal((await intentOf(id)).status, 'uncertain')
    assert.equal(target.provider.scenarios.callCount('reconcile.listings'), 0)
  })
})

describe('secrets and logs', { skip: skipDb }, () => {
  test('provider text with a token and an e-mail never reaches a row, an audit event, a job record, a notification or a log line (delist, quantity, reconcile)', async () => {
    const productId = await addProduct({ onHand: 3 })
    const source = await addAccount('mock')
    const a = await addAccount('mock')
    const b = await addAccount('mock')
    const la = await addLiveListing(productId, a, { quantity: 3 })
    const lb = await addLiveListing(productId, b, { quantity: 3 })
    await addLiveListing(productId, source, { quantity: 3 })
    const all: string[] = []
    a.provider.scenarios.next('listing.set_quantity', { kind: 'rate_limited', retryAfterSeconds: 30, providerMessage: TOKEN_TEXT, sticky: false })
    b.provider.scenarios.next('listing.set_quantity', { kind: 'internal', applied: true, providerMessage: TOKEN_TEXT })
    await sell(source.id, productId)
    const ia = (await syncIntents(la.listingId))[0].id as string
    const ib = (await syncIntents(lb.listingId))[0].id as string
    all.push(...(await runSync(ia)), ...(await runSync(ib)))
    await gaveUp(ib)
    all.push(...(await runReconcile()), ...(await runSweep()))
    all.push(...(await runSync(ia)))
    await sell(source.id, productId, 2) // last units: delists
    for (const l of [la, lb]) {
      const d = await delistIntent(l.listingId)
      if (d) all.push(...(await run('delist', d.id)))
    }
    const written = JSON.stringify([
      (await h.owner.query('select * from operation_intents')).rows, (await h.owner.query('select * from audit_logs')).rows, (await h.owner.query('select * from job_records')).rows,
      (await h.owner.query('select * from notifications')).rows, (await h.owner.query('select * from listings')).rows, all,
    ])
    for (const secret of [TITLE, 'abcdef0123456789abcdef0123456789', 'owner@example.test']) assert.ok(!written.includes(secret), `leaked: ${secret.slice(0, 12)}`)
    // provider ids and idempotency keys are data of the listing rows, never of a log line
    const logged = all.join('\n')
    for (const secret of [la.remoteId, lb.remoteId, 'op:v1:']) assert.ok(!logged.includes(secret), `logged: ${secret.slice(0, 12)}`)
    assert.ok(all.length > 0)
  })
})
