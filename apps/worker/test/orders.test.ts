// Order ingestion in the worker (task S01) on real PostgreSQL as the app role: the poller with the M02 MOCK provider through the real M03 resolver
// (vault, refresh), the durable cursor (restart, overlap, expired cursor, short pages, rate limit), concurrency, matching, the sale through S02 and the
// tasks (`orders.poll_account`, `orders.schedule`). A manual clock, fake keys, no network.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, beforeEach, describe, test } from 'node:test'
import { CredentialVault, Keyring, connectAccount, claimOrdersPoll, readOrdersCursor, type Db } from '@marketplace/db'
import { callOperation, type AccountContext, type MarketplaceAdapter } from '@marketplace/integrations'
import { createManualClock, createMockProvider, type MockProvider } from '@marketplace/integrations/mock'
import { createProviderCatalog, type ProviderCatalog } from '@marketplace/integrations/providers'
import { createAccountAdapterResolver } from '../src/accounts/resolver.ts'
import type { AccountRuntime } from '../src/accounts/runtime.ts'
import type { ListingAdapterResolver } from '../src/listings/resolver.ts'
import { pollAccountOrders, type PollOutcome } from '../src/orders/poll.ts'
import { ORDERS_POLL_SETTING_KEY, ensureOrdersScheduled, ordersPollAccount, ordersQueueName, ordersSchedule } from '../src/tasks/orders.ts'
import type { WorkerServices } from '../src/media/services.ts'
import { FakeTelegramFileClient } from '../src/telegram/fake-file-client.ts'
import { makeContext } from '../test-support/media.ts'
import { openPools, prepare, skipDb, type Handles } from '../test-support/helpers.ts'

const K1 = `k1:${'A'.repeat(43)}=`
const TITLE = 'Secret brass lamp'
const BUYER = 'buyer_private_42'
let h: Handles
let workspaceId: string
let userId: string
let mock: MockProvider
let clock: ReturnType<typeof createManualClock>
let catalog: ProviderCatalog
let vault: CredentialVault
let rt: AccountRuntime
let resolver: ListingAdapterResolver
let codes = 0
let seq = 0
const db = (): Db => h.appDb
const SEC = 1000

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
  workspaceId = (await h.owner.query(`insert into workspaces (name) values ('orders test') returning id`)).rows[0].id as string
  userId = (await h.owner.query(`insert into "user" (name, email) values ('Owner', 'owner-${randomUUID().slice(0, 8)}@example.test') returning id`)).rows[0].id as string
  clock = createManualClock()
  mock = createMockProvider({ clock })
  catalog = createProviderCatalog({ mock })
  vault = new CredentialVault(h.appDb, Keyring.fromEnv(K1))
  rt = { db: h.appDb, vault, catalog, now: () => mock.clock.now() }
  resolver = createAccountAdapterResolver(rt)
})

async function connected(over: { enabled?: boolean } = {}) {
  const accountId = randomUUID()
  const scope = { providerKey: 'mock', externalAccountId: `new-${accountId}`, region: 'EU', environment: 'mock' as const, credentialRef: null, grantedScopes: [] }
  const adapter = catalog.get('mock')!.create(vault.forAccount({ workspaceId, accountId }))
  const grant = await callOperation(adapter, 'auth.complete', { accountId, scope, now: () => mock.clock.now() }, { code: `mock-code-${(codes += 1)}`, state: 'S'.repeat(32), redirectUri: 'https://app.example.test/api/oauth/callback', codeVerifier: 'V'.repeat(43) })
  assert.ok(grant.ok)
  const now = mock.clock.now()
  await connectAccount(h.appDb, {
    workspaceId, actor: { type: 'user', userId }, attempt: { accountId, reconnect: false, providerKey: 'mock', environment: 'mock', region: 'EU', label: null },
    grant: { credentialRef: grant.value.credentialRef, externalAccountId: grant.value.externalAccountId, region: grant.value.region, grantedScopes: grant.value.grantedScopes, accessExpiresAt: new Date(grant.value.accessExpiresAt!) },
    manifest: JSON.parse(JSON.stringify(mock.manifest)), displayName: 'Mock', health: { status: 'healthy', reason: null, checkedAt: now }, now,
  })
  if (over.enabled !== false) await h.owner.query('update marketplace_accounts set enabled = true where id = $1', [accountId])
  return accountId
}
async function product(stock: number, accountId: string, externalListingId: string | null = 'EXT-1') {
  const productId = (await h.owner.query(`insert into products (workspace_id, sku, original_title, currency, on_hand, status) values ($1, $2, $3, 'EUR', $4, 'LISTED') returning id`, [workspaceId, `SKU-${++seq}`, TITLE, stock])).rows[0].id as string
  await h.owner.query(`insert into listings (workspace_id, product_id, account_id, external_listing_id, observed_state, desired_state) values ($1, $2, $3, $4, 'active', 'active')`, [workspaceId, productId, accountId, externalListingId])
  return productId
}
/** Seeds a paid mock order for the marketplace listing `listing` and moves the clock one second (every order gets its own modification instant). */
function seed(over: { listing?: string | null; quantity?: number; payment?: 'pending' | 'paid'; id?: string } = {}) {
  clock.advance(SEC)
  const at = mock.clock.now().toISOString()
  const pending = over.payment === 'pending'
  return mock.remote.seedOrder({
    ...(over.id ? { externalOrderId: over.id } : {}), payment: over.payment ?? 'paid', paidAt: pending ? null : at, placedAt: at, updatedAt: at, buyer: { ref: BUYER, countryCode: 'DE' },
    lines: [{ externalLineId: `L-${++seq}`, externalListingId: over.listing === undefined ? 'EXT-1' : over.listing, sku: 'SKU-X', title: TITLE, quantity: over.quantity ?? 1, unitPrice: { minor: '2000', currency: 'EUR' } }],
    total: { minor: String(2000 * (over.quantity ?? 1)), currency: 'EUR' },
  })
}
const poll = (accountId: string, extra: { maxPages?: number; pageLimit?: number; resolver?: ListingAdapterResolver | null; ws?: string } = {}): Promise<PollOutcome> =>
  pollAccountOrders({ db: db(), resolver: extra.resolver === undefined ? resolver : extra.resolver, now: () => mock.clock.now(), random: () => 0 }, { workspaceId: extra.ws ?? workspaceId, accountId, ...(extra.maxPages ? { maxPages: extra.maxPages } : {}), ...(extra.pageLimit ? { pageLimit: extra.pageLimit } : {}) })
const count = async (table: string, where = 'true') => (await h.owner.query(`select count(*)::int as n from ${table} where ${where}`)).rows[0].n as number
const onHand = async (productId: string) => (await h.owner.query('select on_hand from products where id = $1', [productId])).rows[0].on_hand as number
const cursor = (accountId: string) => readOrdersCursor(db(), workspaceId, accountId)
const kinds = (o: PollOutcome) => o.kind

/** A resolver whose adapter records the `orders.list` inputs and can hold a call. */
function spyResolver(gate?: { entered: () => void; wait: Promise<void> }) {
  const inputs: unknown[] = []
  const spy: ListingAdapterResolver = {
    async resolve(info) {
      const r = await resolver.resolve(info)
      if (!r) return null
      const adapter = new Proxy(r.adapter, {
        get(target, prop, receiver) {
          if (prop === 'listOrders') {
            return async (ctx: AccountContext, input: unknown) => {
              inputs.push(structuredClone(input))
              if (gate) {
                gate.entered()
                await gate.wait
              }
              return (target as MarketplaceAdapter).listOrders!(ctx, input as never)
            }
          }
          return Reflect.get(target, prop, receiver)
        },
      }) as MarketplaceAdapter
      return { adapter, ctx: r.ctx }
    },
  }
  return { spy, inputs }
}
const deferred = () => {
  let release!: () => void
  const promise = new Promise<void>((resolve) => (release = resolve))
  return { promise, release }
}

describe('polling', { skip: skipDb }, () => {
  test('ingests every order, advances the watermark to the newest modification instant, and a repeat poll changes nothing', async () => {
    const accountId = await connected()
    const productId = await product(10, accountId)
    seed(); seed(); seed()
    const first = await poll(accountId)
    assert.equal(first.kind, 'completed')
    assert.deepEqual(first.kind === 'completed' && [first.pages, first.orders, first.ingested], [1, 3, 3])
    assert.equal(await count('customer_orders'), 3)
    assert.equal(await count('order_lines'), 3)
    assert.equal(await count('incoming_events'), 3)
    assert.equal(await onHand(productId), 7)
    assert.equal(await count('inventory_movements', `reason = 'sale'`), 3)
    const newest = mock.remote.orders().at(-1)!.updatedAt
    const c = (await cursor(accountId))!
    assert.equal(c.state.watermark, newest)
    assert.equal(c.state.scan, null)
    assert.equal(c.state.claim, null)
    assert.ok(c.lastSyncedAt)

    const again = await poll(accountId)
    assert.equal(again.kind, 'completed')
    assert.deepEqual(again.kind === 'completed' && [again.ingested, again.duplicates], [0, 3]) // overlap window re-read
    assert.equal(await count('customer_orders'), 3)
    assert.equal(await count('incoming_events'), 3)
    assert.equal(await count('financial_entries'), 3)
    assert.equal(await onHand(productId), 7)
    assert.equal(await count('inventory_movements', `reason = 'sale'`), 3)
  })

  test('a new scan starts the overlap before the watermark and re-reads a late change without duplicates', async () => {
    const accountId = await connected()
    await product(10, accountId)
    const { spy, inputs } = spyResolver()
    const a = seed(); seed()
    await poll(accountId, { resolver: spy })
    const watermark = (await cursor(accountId))!.state.watermark!
    clock.advance(30 * SEC)
    mock.remote.touchOrder(a) // an old order changes again
    const r = await poll(accountId, { resolver: spy })
    assert.equal(r.kind, 'completed')
    const since = (inputs.at(-1) as { updatedSince: string }).updatedSince
    assert.equal(since, new Date(Date.parse(watermark) - 600 * SEC).toISOString())
    assert.equal(await count('customer_orders'), 2)
    assert.equal(await count('incoming_events'), 3) // the touched order is a new VERSION: one more event, no second order
    assert.equal(await count('order_lines'), 2)
  })

  test('the first scan starts at the connection time minus the overlap, not at the beginning of history', async () => {
    const accountId = await connected()
    await product(10, accountId)
    const { spy, inputs } = spyResolver()
    seed()
    await poll(accountId, { resolver: spy })
    const connectedAt = (await h.owner.query('select connected_at from marketplace_accounts where id = $1', [accountId])).rows[0].connected_at as Date
    assert.equal((inputs[0] as { updatedSince: string }).updatedSince, new Date(connectedAt.getTime() - 600 * SEC).toISOString())
  })

  test('page cap with continuation: the cursor survives a "restart" (a new run reads on from the stored cursor) and nothing is skipped or doubled', async () => {
    const accountId = await connected()
    const productId = await product(20, accountId)
    for (let i = 0; i < 5; i++) seed()
    const { spy, inputs } = spyResolver()
    const first = await poll(accountId, { resolver: spy, maxPages: 1, pageLimit: 2 })
    assert.equal(first.kind, 'continues')
    assert.equal(await count('customer_orders'), 2)
    const mid = (await cursor(accountId))!
    assert.ok(mid.state.scan?.cursor)
    assert.equal(mid.state.watermark, null, 'the watermark moves only when a scan completes')
    assert.equal(mid.state.claim, null)
    // a fresh run (new process, new objects) continues with the stored provider cursor
    const second = await poll(accountId, { resolver: spy, maxPages: 1, pageLimit: 2 })
    assert.equal(second.kind, 'continues')
    assert.equal((inputs[1] as { page: { cursor: string } }).page.cursor, mid.state.scan!.cursor)
    const third = await poll(accountId, { resolver: spy, maxPages: 5, pageLimit: 2 })
    assert.equal(third.kind, 'completed')
    assert.equal(await count('customer_orders'), 5)
    assert.equal(await count('incoming_events'), 5)
    assert.equal(await onHand(productId), 15)
    assert.equal((await cursor(accountId))!.state.scan, null)
    assert.equal((await cursor(accountId))!.state.watermark, mock.remote.orders().at(-1)!.updatedAt)
  })

  test('an expired page cursor re-scans from the start of the scan: every order is stored, none skipped, none doubled', async () => {
    const accountId = await connected()
    await product(20, accountId)
    for (let i = 0; i < 5; i++) seed()
    assert.equal((await poll(accountId, { maxPages: 1, pageLimit: 2 })).kind, 'continues')
    mock.scenarios.next('orders.list', { kind: 'cursor_expired' })
    const r = await poll(accountId, { maxPages: 10, pageLimit: 2 })
    assert.equal(r.kind, 'completed')
    assert.equal(mock.scenarios.fired.filter((f) => f.kind === 'cursor_expired').length, 1)
    assert.equal(await count('customer_orders'), 5)
    assert.equal(await count('incoming_events'), 5)
    assert.equal((await cursor(accountId))!.state.scan, null)
    // a provider that expires the cursor again right away does not loop: the run fails with the cursor unmoved
    for (let i = 0; i < 3; i++) seed()
    assert.equal((await poll(accountId, { maxPages: 1, pageLimit: 2 })).kind, 'continues')
    mock.scenarios.add({ operation: 'orders.list', fault: { kind: 'cursor_expired' }, times: Infinity })
    const stuck = await poll(accountId, { maxPages: 10, pageLimit: 2 })
    assert.equal(stuck.kind, 'failed')
    assert.equal(stuck.kind === 'failed' && stuck.code, 'conflict')
  })

  test('short pages (the provider returns fewer than asked, with a cursor) are followed to the end', async () => {
    const accountId = await connected()
    const productId = await product(20, accountId)
    for (let i = 0; i < 5; i++) seed()
    mock.scenarios.add({ operation: 'orders.list', fault: { kind: 'short_page', size: 1 }, times: Infinity })
    const r = await poll(accountId, { maxPages: 10 })
    assert.equal(r.kind, 'completed')
    assert.equal(r.kind === 'completed' && r.pages, 5)
    assert.equal(await count('customer_orders'), 5)
    assert.equal(await onHand(productId), 15)
    const cut = await poll(accountId, { maxPages: 2 })
    assert.equal(cut.kind === 'completed' || cut.kind === 'continues', true)
  })

  test('duplicate delivery inside a page creates no second row and no second sale', async () => {
    const accountId = await connected()
    const productId = await product(5, accountId)
    seed(); seed()
    mock.scenarios.add({ operation: 'orders.list', fault: { kind: 'duplicate_order_delivery' }, times: Infinity })
    const r = await poll(accountId)
    assert.equal(r.kind, 'completed')
    assert.deepEqual(r.kind === 'completed' && [r.orders, r.ingested, r.duplicates], [3, 2, 1])
    assert.equal(await count('customer_orders'), 2)
    assert.equal(await count('incoming_events'), 2)
    assert.equal(await onHand(productId), 3)
  })
})

describe('failures leave the cursor where it was', { skip: skipDb }, () => {
  test('a rate limit in the middle of a run: the stored page stays, the cursor is that page, the outcome carries the wait', async () => {
    const accountId = await connected()
    await product(20, accountId)
    for (let i = 0; i < 4; i++) seed()
    mock.scenarios.add({ operation: 'orders.list', fault: { kind: 'rate_limited', retryAfterSeconds: 45, sticky: false }, calls: [2] })
    const r = await poll(accountId, { pageLimit: 2, maxPages: 10 })
    assert.equal(r.kind, 'retry_later')
    assert.deepEqual(r.kind === 'retry_later' && [r.seconds, r.code, r.pages, r.orders], [45, 'rate_limited', 1, 2])
    assert.equal(await count('customer_orders'), 2)
    const c = (await cursor(accountId))!
    assert.ok(c.state.scan?.cursor)
    assert.equal(c.state.watermark, null)
    assert.equal(c.state.claim, null, 'the claim is released')
    const early = await poll(accountId, { pageLimit: 2, maxPages: 10 })
    assert.deepEqual(early.kind === 'retry_later' && [early.waiting, early.code, early.seconds], [true, 'rate_limited', 45], 'S06: still inside the wait, the provider is not called')
    clock.advance(46 * SEC)
    const done = await poll(accountId, { pageLimit: 2, maxPages: 10 })
    assert.equal(done.kind, 'completed')
    assert.equal(await count('customer_orders'), 4)
  })

  test('an outage on the first call changes nothing; an unexpected provider failure is a fixed code, not text', async () => {
    const accountId = await connected()
    await product(5, accountId)
    seed()
    mock.scenarios.next('orders.list', { kind: 'unavailable' })
    const out = await poll(accountId)
    assert.equal(out.kind, 'retry_later')
    assert.equal(await count('customer_orders'), 0)
    assert.equal((await cursor(accountId))!.state.watermark, null)
    clock.advance(61 * SEC) // S06: the account is inside its rate-limit wait (60 s without a hint) until then; the provider is not called during it
    mock.scenarios.next('orders.list', { kind: 'internal', providerMessage: `token=secret1234567890 ${BUYER}` })
    const bad = await poll(accountId)
    assert.deepEqual(bad.kind === 'failed' && bad.code, 'internal')
    assert.doesNotMatch(JSON.stringify(bad), /secret1234567890|buyer_private/)
  })

  test('auth_expired: the resolver refreshes once and the poll goes on; a refused refresh stops the poll with the cursor unmoved (M03 marks the account)', async () => {
    const accountId = await connected()
    await product(5, accountId)
    seed()
    mock.scenarios.next('orders.list', { kind: 'auth_expired' })
    const ok = await poll(accountId)
    assert.equal(ok.kind, 'completed')
    assert.equal(mock.scenarios.callCount('auth.refresh'), 1)
    assert.equal(await count('customer_orders'), 1)

    seed()
    mock.scenarios.add({ operation: 'orders.list', fault: { kind: 'auth_expired' }, times: Infinity })
    mock.scenarios.next('auth.refresh', { kind: 'auth_expired' })
    const before = (await cursor(accountId))!.state.watermark
    const refused = await poll(accountId)
    assert.equal(refused.kind, 'auth_expired')
    assert.equal((await cursor(accountId))!.state.watermark, before)
    assert.equal(await count('customer_orders'), 1)
    assert.equal((await h.owner.query('select health from marketplace_accounts where id = $1', [accountId])).rows[0].health, 'reauth_required')
  })

  test('a transient database failure while storing a page leaves the cursor unadvanced and the next run stores the rest', async () => {
    const accountId = await connected()
    await product(20, accountId)
    seed(); seed(); seed()
    // make the second order's insert fail like a lost connection would: the poll throws, nothing is acknowledged
    let n = 0
    const flaky = new Proxy(db(), {
      get(target, prop, receiver) {
        if (prop === 'transaction') return (fn: never, config: never) => (++n === 2 ? Promise.reject(Object.assign(new Error('connection lost'), { code: '08006' })) : (target as Db).transaction(fn, config))
        return Reflect.get(target, prop, receiver)
      },
    }) as Db
    await assert.rejects(() => pollAccountOrders({ db: flaky, resolver, now: () => mock.clock.now() }, { workspaceId, accountId }), /connection lost/)
    assert.equal((await cursor(accountId))!.state.watermark, null)
    assert.equal((await cursor(accountId))!.state.claim, null, 'the claim is released even when the run throws')
    const r = await poll(accountId)
    assert.equal(r.kind, 'completed')
    assert.equal(await count('customer_orders'), 3)
    assert.equal(await count('incoming_events'), 3)
  })
})

describe('one poller per account', { skip: skipDb }, () => {
  test('a second poll while the first is inside the provider call is busy and does nothing; the first completes', async () => {
    const accountId = await connected()
    await product(5, accountId)
    seed()
    const entered = deferred()
    const gate = deferred()
    const { spy } = spyResolver({ entered: entered.release, wait: gate.promise })
    const first = poll(accountId, { resolver: spy })
    await entered.promise
    assert.equal((await poll(accountId)).kind, 'busy')
    assert.equal((await poll(accountId)).kind, 'busy')
    gate.release()
    assert.equal((await first).kind, 'completed')
    assert.equal(await count('customer_orders'), 1)
    // after the lease runs out (a crashed poller) another run takes over
    await claimOrdersPoll(db(), { workspaceId, accountId, now: mock.clock.now() })
    assert.equal((await poll(accountId)).kind, 'busy')
    clock.advance(6 * 60 * SEC)
    assert.equal((await poll(accountId)).kind, 'completed')
  })

  test('many concurrent polls end with exactly one copy of everything', async () => {
    const accountId = await connected()
    const productId = await product(10, accountId)
    seed(); seed(); seed()
    const results = await Promise.all([1, 2, 3, 4, 5].map(() => poll(accountId)))
    assert.ok(results.every((r) => r.kind === 'completed' || r.kind === 'busy'))
    assert.ok(results.some((r) => r.kind === 'completed'))
    assert.equal(await count('customer_orders'), 3)
    assert.equal(await count('incoming_events'), 3)
    assert.equal(await onHand(productId), 7)
  })
})

describe('matching and stock', { skip: skipDb }, () => {
  test('an unmatched order is stored without stock and a later poll matches it once the listing has its marketplace id', async () => {
    const accountId = await connected()
    const productId = await product(5, accountId, null)
    seed({ listing: 'EXT-LATE' })
    const first = await poll(accountId)
    assert.equal(first.kind, 'completed')
    assert.equal(await count('order_lines', 'product_id is null'), 1)
    assert.equal(await onHand(productId), 5)
    await h.owner.query(`update listings set external_listing_id = 'EXT-LATE' where product_id = $1`, [productId])
    clock.advance(SEC)
    const second = await poll(accountId)
    assert.equal(second.kind === 'completed' && second.rematched, 1)
    assert.equal(await count('order_lines', 'product_id is null'), 0)
    assert.equal(await onHand(productId), 4)
    assert.equal(await count('inventory_movements', `reason = 'sale'`), 1)
    await poll(accountId)
    assert.equal(await onHand(productId), 4)
  })

  test('two orders for the last unit end to end: one sale, one conflict, both orders stored, nothing negative', async () => {
    const accountId = await connected()
    const productId = await product(1, accountId)
    seed(); seed()
    assert.equal((await poll(accountId)).kind, 'completed')
    assert.equal(await count('customer_orders'), 2)
    assert.equal(await onHand(productId), 0)
    assert.equal(await count('inventory_movements', `reason = 'sale'`), 1)
    assert.equal(await count('order_conflicts', `status = 'open'`), 1)
    assert.equal(await count('notifications', `kind = 'order_conflict'`), 1)
    await poll(accountId)
    assert.equal(await count('order_conflicts'), 1)
  })

  test('a pending order waits, then paid takes the unit; a later cancellation restocks nothing', async () => {
    const accountId = await connected()
    const productId = await product(3, accountId)
    const id = seed({ payment: 'pending', id: 'ORD-P' })
    await poll(accountId)
    assert.equal(await onHand(productId), 3)
    clock.advance(SEC)
    const at = mock.clock.now().toISOString()
    mock.remote.seedOrder({ ...mock.remote.orders().find((o) => o.externalOrderId === id)!, payment: 'paid', paidAt: at, updatedAt: at })
    await poll(accountId)
    assert.equal(await onHand(productId), 2)
    clock.advance(SEC)
    mock.remote.seedOrder({ ...mock.remote.orders().find((o) => o.externalOrderId === id)!, cancellation: 'cancelled', payment: 'refunded', updatedAt: mock.clock.now().toISOString() })
    await poll(accountId)
    assert.equal(await onHand(productId), 2)
    assert.equal(await count('inventory_movements', `reason in ('cancellation', 'return_restock')`), 0)
    assert.equal(await count('customer_orders'), 1)
    assert.equal((await h.owner.query('select cancellation_state, payment_state from customer_orders')).rows[0].cancellation_state, 'cancelled')
  })

  test('nothing leaks: no title or buyer reference in events, audit, jobs or notifications', async () => {
    const accountId = await connected()
    await product(1, accountId)
    seed(); seed()
    await poll(accountId)
    for (const table of ['incoming_events', 'audit_logs', 'notifications', 'job_records', 'graphile_worker.jobs', 'sync_cursors', 'financial_entries']) {
      const text = JSON.stringify((await h.owner.query(`select * from ${table}`)).rows)
      assert.ok(!text.includes(TITLE) && !text.includes(BUYER), table)
    }
  })
})

describe('what is skipped', { skip: skipDb }, () => {
  test('unknown or other-workspace account, disabled, disconnected, no resolver, and a provider without orders: fixed codes, nothing called', async () => {
    const accountId = await connected()
    seed()
    assert.deepEqual(await poll(randomUUID()), { kind: 'skipped', code: 'account_missing' })
    assert.deepEqual(await poll(accountId, { ws: randomUUID() }), { kind: 'skipped', code: 'account_missing' })
    assert.deepEqual(await poll(accountId, { resolver: null }), { kind: 'skipped', code: 'adapter_unavailable' })
    await h.owner.query('update marketplace_accounts set enabled = false where id = $1', [accountId])
    assert.deepEqual(await poll(accountId), { kind: 'skipped', code: 'account_disabled' })
    await h.owner.query('update marketplace_accounts set enabled = true, credential_ref = null where id = $1', [accountId])
    assert.deepEqual(await poll(accountId), { kind: 'skipped', code: 'account_disconnected' })
    assert.equal(mock.scenarios.callCount('orders.list'), 0)

    const ledgerCatalog = createProviderCatalog()
    const ledgerRt = { ...rt, catalog: ledgerCatalog }
    const ledgerAccount = (await h.owner.query(
      `insert into marketplace_accounts (workspace_id, provider_key, display_name, external_account_id, environment, credential_ref, enabled) values ($1, 'mock_ledger', 'Ledger', 'led-1', 'mock', 'mock-vault:led:v1', true) returning id`, [workspaceId])).rows[0].id as string
    const out = await pollAccountOrders({ db: db(), resolver: createAccountAdapterResolver(ledgerRt), now: () => mock.clock.now() }, { workspaceId, accountId: ledgerAccount })
    assert.deepEqual(out, { kind: 'skipped', code: 'orders_unsupported' })
    assert.equal(await count('sync_cursors'), 0)
  })
})

describe('the tasks', { skip: skipDb }, () => {
  const services = (): WorkerServices => ({ storage: null, sweepTmp: null, telegramFiles: new FakeTelegramFileClient(), derive: async () => { throw new Error('not used') }, accounts: rt, marketplace: resolver })
  const jobs = async (task: string) => (await h.owner.query(`select queue_name, key, run_at from graphile_worker.jobs where task_identifier = $1 order by key`, [task])).rows

  test('orders.poll_account runs the poll with the log of fixed words and counts only', async () => {
    const accountId = await connected()
    await product(5, accountId)
    seed()
    const ctx = makeContext(db(), services())
    await ordersPollAccount({ workspaceId, accountId }, ctx)
    assert.equal(await count('customer_orders'), 1)
    assert.match(ctx.lines.join('\n'), /orders poll: completed 1 page\(s\), 1 order\(s\)/)
    assert.doesNotMatch(ctx.lines.join('\n'), new RegExp(`${TITLE}|${BUYER}`))
  })

  test('a page cap queues the next run at once; a rate limit queues one at the advised time without failing; an unexpected failure throws', async () => {
    const accountId = await connected()
    await product(30, accountId)
    for (let i = 0; i < 60; i++) seed()
    mock.scenarios.add({ operation: 'orders.list', fault: { kind: 'short_page', size: 1 }, times: Infinity })
    const ctx = makeContext(db(), services())
    await ordersPollAccount({ workspaceId, accountId }, ctx) // DEFAULT 10 pages of 1: more remain
    assert.match(ctx.lines.join('\n'), /continues/)
    let queued = await jobs('orders.poll_account')
    assert.equal(queued.length, 1)
    assert.equal(queued[0].queue_name, ordersQueueName(accountId))

    mock.scenarios.clear()
    mock.scenarios.next('orders.list', { kind: 'rate_limited', retryAfterSeconds: 90, sticky: false })
    await ordersPollAccount({ workspaceId, accountId }, makeContext(db(), services()))
    queued = await jobs('orders.poll_account')
    assert.equal(queued.length, 1, 'one pending poll per account (job key)')
    const dueIn = (new Date(queued[0].run_at).getTime() - mock.clock.now().getTime()) / 1000
    // S06: the shared policy honours the hint and only ADDS jitter (up to 20 %): 90 .. 108 s (this used to be exactly the hint)
    assert.ok(dueIn >= 88 && dueIn <= 110, `due in ${dueIn} s`)

    clock.advance(120 * SEC) // out of the account's wait
    mock.scenarios.next('orders.list', { kind: 'internal' })
    await assert.rejects(() => ordersPollAccount({ workspaceId, accountId }, makeContext(db(), services())), /orders poll: internal/)
  })

  test('orders.schedule queues a poll per enabled, connected, orders-capable account on its own queue and reschedules itself by the configured interval', async () => {
    const a = await connected()
    const b = await connected()
    const off = await connected({ enabled: false })
    const reauth = await connected()
    await h.owner.query(`update marketplace_accounts set health = 'reauth_required' where id = $1`, [reauth])
    const ctx = makeContext(db(), services())
    await ordersSchedule({}, ctx)
    const polls = await jobs('orders.poll_account')
    assert.deepEqual(polls.map((j) => j.queue_name).sort(), [ordersQueueName(a), ordersQueueName(b)].sort())
    assert.ok(!polls.some((j) => j.queue_name === ordersQueueName(off) || j.queue_name === ordersQueueName(reauth)))
    const next = (await jobs('orders.schedule'))[0]
    assert.ok(Math.abs((new Date(next.run_at).getTime() - mock.clock.now().getTime()) / 1000 - 120) < 3)
    assert.match(ctx.lines.join('\n'), /2 poll\(s\) queued, 1 account\(s\) skipped \(every 120 s\)/)
    // a second run does not double the pending polls
    await ordersSchedule({}, makeContext(db(), services()))
    assert.equal((await jobs('orders.poll_account')).length, 2)
    assert.equal((await jobs('orders.schedule')).length, 1)
    // the interval is a setting, bounded
    await h.owner.query(`insert into settings (workspace_id, key, value) values ($1, $2, '{"intervalSeconds": 300}'::jsonb)`, [workspaceId, ORDERS_POLL_SETTING_KEY])
    await ordersSchedule({}, makeContext(db(), services()))
    const slow = (await jobs('orders.schedule'))[0]
    assert.ok(Math.abs((new Date(slow.run_at).getTime() - mock.clock.now().getTime()) / 1000 - 300) < 3)
  })

  test('the schedule is seeded once and only after the owner exists', async () => {
    await h.owner.query('delete from workspaces')
    assert.equal(await ensureOrdersScheduled(db()), false)
    workspaceId = (await h.owner.query(`insert into workspaces (name) values ('again') returning id`)).rows[0].id as string
    assert.equal(await ensureOrdersScheduled(db()), true)
    assert.equal(await ensureOrdersScheduled(db()), true)
    assert.equal((await jobs('orders.schedule')).length, 1)
  })
})
