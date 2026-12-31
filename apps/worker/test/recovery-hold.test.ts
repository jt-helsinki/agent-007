// Recovery hold and the J6 flow (task H03) on real PostgreSQL as the app role, driving the M02 MOCK provider through `callOperation`. No real provider,
// no network, no credentials. While recovery mode is on NOTHING is written to the marketplace; reads still run; resume releases the held commands.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, beforeEach, describe, test } from 'node:test'
import { listings, products, readMaterialContent, readRecoveryMode, recoveryChecklist, requestListingCommands, requestQuantitySyncs, resumeRecovery, startRecoveryMode } from '@marketplace/db'
import { buildListingPayload, payloadHash, payloadToJson } from '@marketplace/domain'
import type { MarketplaceAdapter } from '@marketplace/integrations'
import { createMockProvider, type MockProvider } from '@marketplace/integrations/mock'
import { eq } from 'drizzle-orm'
import type { WorkerServices } from '../src/media/services.ts'
import { listingDelist, listingPublish, listingUpdate } from '../src/tasks/listing-commands.ts'
import type { ListingAdapterResolver } from '../src/listings/resolver.ts'
import { executeQuantitySync } from '../src/listings/quantity.ts'
import { reconcileAccount } from '../src/reconcile/run.ts'
import { pollAccountOrders } from '../src/orders/poll.ts'
import { RECOVERY_HOLD_MS } from '../src/recovery/hold.ts'
import { FakeTelegramFileClient } from '../src/telegram/fake-file-client.ts'
import { makeContext } from '../test-support/media.ts'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { appUrl, openPools, prepare, skipDb, type Handles } from '../test-support/helpers.ts'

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
  workspaceId = (await h.owner.query(`insert into workspaces (name) values ('listing test') returning id`)).rows[0].id as string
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
const jobsLater = async (task: string) => (await h.owner.query(`select run_at > now() + interval '30 seconds' as later from graphile_worker.jobs where task_identifier = $1 order by id`, [task])).rows as { later: boolean }[]
const WRITES = ['listing.create', 'listing.update', 'listing.end', 'listing.relist', 'listing.set_price', 'listing.set_quantity'] as const
const writeCalls = () => WRITES.map((op) => mock.scenarios.callCount(op))
/** Write calls seen so far at the moment the test starts to count (a publish before recovery began is not a write during it). */
let baseWrites = [0, 0, 0, 0, 0, 0]
const noWrites = () => assert.deepEqual(writeCalls(), baseWrites)
const startRecovery = () => startRecoveryMode(h.appDb, { workspaceId, actor })
const resume = () => resumeRecovery(h.appDb, { workspaceId, actor, confirmed: true })
const setRecoverySetting = (value: unknown) => h.owner.query(`insert into settings (workspace_id, key, value) values ($1, 'recovery.mode', $2::jsonb) on conflict (workspace_id, key) do update set value = excluded.value`, [workspaceId, JSON.stringify(value)])
/** The account counts for the resume gate: connected (has a credential reference) and able to list orders. */
const connect = (accountId: string) => h.owner.query(`update marketplace_accounts set credential_ref = 'cred-test', capabilities = '{"orders":{"polling":true}}'::jsonb where id = $1`, [accountId])
async function publishedBeforeRecovery(): Promise<Seed> {
  const s = await seed({ stock: 3 })
  const { results } = await request('publish', [s.listingId])
  await run('publish', results[0]!.intentId!)
  assert.equal((await listingOf(s.listingId)).observed_state, 'active')
  baseWrites = writeCalls()
  return s
}

describe('recovery hold', { skip: skipDb }, () => {
  beforeEach(() => {
    baseWrites = [0, 0, 0, 0, 0, 0]
  })

  test('a publish is held: nothing reaches the marketplace, the attempt is not spent, the job comes back later, and it runs once recovery is resumed', async () => {
    const s = await seed()
    const { results } = await request('publish', [s.listingId])
    const intentId = results[0]!.intentId!
    await startRecovery()
    const lines = await run('publish', intentId)
    assert.ok(lines.some((l) => l.includes('held, external writes are off')))
    noWrites()
    assert.equal(mock.remote.listings().length, 0)
    const intent = await intentOf(intentId)
    assert.equal(intent.status, 'pending')
    assert.equal(intent.attempts, 0)
    assert.equal((await listingOf(s.listingId)).observed_state, 'unknown')
    assert.ok((await jobsLater('listing.publish')).some((j) => j.later), 'the same job is queued again later')
    assert.equal(RECOVERY_HOLD_MS, 300_000)
    // held again and again: still nothing, still no attempt spent
    await run('publish', intentId)
    await run('publish', intentId)
    noWrites()
    assert.equal((await intentOf(intentId)).attempts, 0)

    assert.equal((await resume()).ok, true)
    await run('publish', intentId)
    assert.equal(mock.scenarios.callCount('listing.create'), 1)
    assert.equal(mock.remote.listings().length, 1)
    assert.equal((await intentOf(intentId)).status, 'succeeded')
  })

  test('a delist is held too, and the listing stays as it was until resume', async () => {
    const s = await publishedBeforeRecovery()
    const { results } = await request('delist', [s.listingId])
    await startRecovery()
    await run('delist', results[0]!.intentId!)
    noWrites()
    assert.equal((await listingOf(s.listingId)).observed_state, 'active')
    assert.equal(mock.remote.listings()[0]!.state, 'active')
    await resume()
    await run('delist', results[0]!.intentId!)
    assert.equal(mock.scenarios.callCount('listing.end'), 1)
    assert.equal((await listingOf(s.listingId)).observed_state, 'inactive')
  })

  test('a quantity sync is held and sends nothing', async () => {
    const s = await publishedBeforeRecovery()
    await h.owner.query(`update products set on_hand = 1 where id = $1`, [s.productId]).catch(() => undefined)
    const client = await h.owner.connect()
    try {
      await client.query('begin')
      await client.query(`select set_config('app.stock_write', 'on', true)`)
      await client.query('update products set on_hand = 1 where id = $1', [s.productId])
      await client.query('commit')
    } finally {
      client.release()
    }
    await startRecovery()
    const out = await requestQuantitySyncs(h.appDb, { workspaceId, listingIds: [s.listingId], actor })
    const intentId = out[0]!.intentId!
    assert.ok(intentId, `a sync was queued (${out[0]!.code})`)
    const ctx = makeContext(h.appDb, services)
    await executeQuantitySync({ workspaceId, intentId }, ctx)
    assert.ok(ctx.lines.some((l) => l.includes('held, external writes are off')))
    noWrites()
    assert.equal((await intentOf(intentId)).status, 'pending')
    assert.equal((await intentOf(intentId)).attempts, 0)
    await resume()
    await executeQuantitySync({ workspaceId, intentId }, makeContext(h.appDb, services))
    assert.equal(mock.scenarios.callCount('listing.set_quantity'), 1)
  })

  test('FAIL SAFE: a damaged setting holds, and only an explicit `active: false` lets writes through', async () => {
    const s = await seed()
    const { results } = await request('publish', [s.listingId])
    await setRecoverySetting('garbage')
    await run('publish', results[0]!.intentId!)
    noWrites()
    await setRecoverySetting({ active: false, since: null })
    await run('publish', results[0]!.intentId!)
    assert.equal(mock.scenarios.callCount('listing.create'), 1)
  })

  test('READS keep running while writes are off: the order poll and the reconciliation are the way recovery finds out what happened', async () => {
    const s = await publishedBeforeRecovery()
    await connect(s.accountId)
    await startRecovery()
    const poll = await pollAccountOrders({ db: h.appDb, resolver: services.marketplace! }, { workspaceId, accountId: s.accountId })
    assert.notEqual(poll.kind, 'skipped')
    const ctx = makeContext(h.appDb, services)
    const outcome = await reconcileAccount({ workspaceId, accountId: s.accountId }, ctx)
    assert.equal(outcome.status, 'succeeded')
    noWrites()
  })
})

describe('J6: restore, keep writes off, fetch overlap orders, reconcile, resume', { skip: skipDb }, () => {
  beforeEach(() => {
    baseWrites = [0, 0, 0, 0, 0, 0]
  })

  test('the whole flow on the mock provider: no write while off, no duplicate listing, resume only when the checklist is done and confirmed', async () => {
    const s = await publishedBeforeRecovery()
    await connect(s.accountId)
    const before = mock.remote.listings().length
    // the owner asked for a withdrawal and a publish elsewhere while the data was being restored: both are held
    const delist = (await request('delist', [s.listingId])).results[0]!.intentId!
    await startRecovery()
    await run('delist', delist)
    noWrites()

    // not ready yet: nothing fetched, nothing reconciled
    const first = await recoveryChecklist(h.appDb, workspaceId)
    assert.equal(first.ready, false)
    assert.deepEqual(first.blockers, ['orders_not_scanned:1', 'reconcile_not_run:1'])
    assert.deepEqual(await resumeRecovery(h.appDb, { workspaceId, actor, confirmed: true }), { ok: false, reason: 'not_ready', blockers: first.blockers })

    // fetch (the poll starts from the stored watermark minus the overlap), then reconcile
    const poll = await pollAccountOrders({ db: h.appDb, resolver: services.marketplace! }, { workspaceId, accountId: s.accountId })
    assert.equal(poll.kind, 'completed')
    assert.equal((await reconcileAccount({ workspaceId, accountId: s.accountId }, makeContext(h.appDb, services))).status, 'succeeded')
    noWrites()
    const second = await recoveryChecklist(h.appDb, workspaceId)
    assert.deepEqual(second.blockers, [], 'every account fetched and reconciled, nothing open')

    // ready, but still off until the owner confirms
    assert.deepEqual(await resumeRecovery(h.appDb, { workspaceId, actor, confirmed: false }), { ok: false, reason: 'not_confirmed', blockers: [] })
    await run('delist', delist)
    noWrites()
    assert.equal((await resume()).ok, true)

    // after resume the held withdrawal goes out exactly once, and nothing was duplicated
    await run('delist', delist)
    assert.equal(mock.scenarios.callCount('listing.end'), 1)
    assert.equal(mock.scenarios.callCount('listing.create'), baseWrites[0], 'no create after the publish that happened before recovery')
    assert.equal(mock.remote.listings().length, before)
    assert.equal((await h.owner.query(`select count(*)::int as n from listings where product_id = $1 and account_id = $2`, [s.productId, s.accountId])).rows[0].n, 1, 'one listing row per product and account')
    const externalId = (await listingOf(s.listingId)).external_listing_id
    assert.equal(mock.remote.listings().filter((l) => l.ref.listingId === externalId).length, 1, 'one remote listing for it')
    assert.equal((await readRecoveryMode(h.appDb, workspaceId)).active, false)
  })
})

describe('recovery hold: the last-moment check, other statuses, update', { skip: skipDb }, () => {
  beforeEach(() => {
    baseWrites = [0, 0, 0, 0, 0, 0]
  })
  /** A resolver that switches recovery mode on while the attempt is between its first check and its write (the real race). */
  const startsRecoveryWhileResolving = (): ListingAdapterResolver => ({
    resolve: async (account) => {
      await startRecovery()
      return { adapter, ctx: { ...mock.context(), accountId: account.id } }
    },
  })

  test('a publish that began before recovery is still held at the last moment: nothing is sent, the attempt is given back, the job comes again', async () => {
    const s = await seed()
    const intentId = (await request('publish', [s.listingId])).results[0]!.intentId!
    setServices({ marketplace: startsRecoveryWhileResolving() })
    const lines = await run('publish', intentId)
    assert.ok(lines.some((l) => l.includes('held, external writes are off')))
    noWrites()
    const intent = await intentOf(intentId)
    assert.deepEqual([intent.status, intent.attempts], ['pending', 0])
    assert.ok((await jobsLater('listing.publish')).some((j) => j.later))
  })

  test('a quantity sync that began before recovery is still held at the last moment', async () => {
    const s = await publishedBeforeRecovery()
    const client = await h.owner.connect()
    try {
      await client.query('begin')
      await client.query(`select set_config('app.stock_write', 'on', true)`)
      await client.query('update products set on_hand = 1 where id = $1', [s.productId])
      await client.query('commit')
    } finally {
      client.release()
    }
    const intentId = (await requestQuantitySyncs(h.appDb, { workspaceId, listingIds: [s.listingId], actor }))[0]!.intentId!
    setServices({ marketplace: startsRecoveryWhileResolving() })
    const ctx = makeContext(h.appDb, services)
    await executeQuantitySync({ workspaceId, intentId }, ctx)
    assert.ok(ctx.lines.some((l) => l.includes('held, external writes are off')))
    noWrites()
    const intent = await intentOf(intentId)
    assert.deepEqual([intent.status, intent.attempts], ['pending', 0])
  })

  test('an update is held too', async () => {
    const s = await publishedBeforeRecovery()
    await h.owner.query(`update products set title = 'A new title' where id = $1`, [s.productId])
    const revisionId = await approve(s.listingId, s.productId, 2)
    const { results } = await requestListingCommands(h.appDb, { workspaceId, command: 'update', targets: [{ listingId: s.listingId, revisionId }], actor })
    const intentId = results[0]!.intentId!
    await startRecovery()
    await run('update', intentId)
    noWrites()
    assert.equal((await intentOf(intentId)).status, 'pending')
    await resume()
    await run('update', intentId)
    assert.equal(mock.scenarios.callCount('listing.update'), baseWrites[1]! + 1)
  })

  test('an intent whose earlier attempt may have written keeps that fact through a hold: it goes back as uncertain, never as a clean pending', async () => {
    const s = await seed()
    const intentId = (await request('publish', [s.listingId])).results[0]!.intentId!
    // an attempt that died after claiming: in progress with an expired lease
    const owner = await h.owner.connect()
    try {
      await owner.query('set session_replication_role = replica') // the updated_at trigger would make the lease look fresh
      await owner.query(`update operation_intents set status = 'in_progress', attempts = 1, updated_at = now() - interval '1 hour' where id = $1`, [intentId])
    } finally {
      await owner.query('reset session_replication_role')
      owner.release()
    }
    await startRecovery()
    await run('publish', intentId)
    noWrites()
    const held = await intentOf(intentId)
    assert.deepEqual([held.status, held.attempts], ['uncertain', 1])
    // and once more: an uncertain intent stays uncertain
    await run('publish', intentId)
    assert.deepEqual([(await intentOf(intentId)).status, (await intentOf(intentId)).attempts], ['uncertain', 1])
  })
})

describe('recovery commands (dist/recovery.js source, run as the app role)', { skip: skipDb }, () => {
  const cli = new URL('../src/recovery/cli.ts', import.meta.url).pathname
  const exec = promisify(execFile)
  const cmd = async (...args: string[]) => {
    try {
      const r = await exec('node', [cli, ...args], { env: { ...process.env, DATABASE_URL: appUrl! } })
      return { code: 0, out: r.stdout + r.stderr }
    } catch (e) {
      const x = e as { code: number; stdout: string; stderr: string }
      return { code: x.code, out: x.stdout + x.stderr }
    }
  }
  const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/

  test('usage errors exit 2; fetch and resume refuse while recovery is off', async () => {
    for (const args of [[], ['bogus'], ['status', '--confirm'], ['on', '--confirm'], ['resume', '--nope']]) assert.equal((await cmd(...args)).code, 2, args.join(' '))
    const off = await cmd('status')
    assert.equal(off.code, 0)
    assert.match(off.out, /recovery mode: off/)
    const fetchOff = await cmd('fetch')
    assert.equal(fetchOff.code, 1)
    assert.match(fetchOff.out, /not on/)
    assert.equal((await cmd('resume', '--confirm')).code, 1)
  })

  test('on is idempotent; fetch queues the order poll and the reconciliation per connected account; resume needs the checklist AND the flag; no id is printed', async () => {
    const s = await seed()
    await connect(s.accountId)
    const first = await cmd('on')
    assert.equal(first.code, 0)
    assert.match(first.out, /is ON/)
    assert.match((await cmd('on')).out, /already on/)

    const fetched = await cmd('fetch')
    assert.equal(fetched.code, 0)
    assert.match(fetched.out, /1 account/)
    const tasks = (await h.owner.query(`select task_identifier from graphile_worker.jobs where task_identifier in ('orders.poll_account', 'listing.reconcile_account') order by 1`)).rows.map((r) => r.task_identifier)
    assert.deepEqual(tasks, ['listing.reconcile_account', 'orders.poll_account'])

    const notConfirmed = await cmd('resume')
    assert.equal(notConfirmed.code, 1)
    assert.match(notConfirmed.out, /refused: add --confirm/)
    const notReady = await cmd('resume', '--confirm')
    assert.equal(notReady.code, 1)
    assert.match(notReady.out, /checklist is not complete \(orders_not_scanned:1, reconcile_not_run:1\)/)
    assert.equal((await readRecoveryMode(h.appDb, workspaceId)).active, true)

    const status = await cmd('status')
    assert.match(status.out, /account 1\/1: orders not_scanned, reconciliation not_run/)
    for (const out of [first.out, fetched.out, notConfirmed.out, notReady.out, status.out]) assert.doesNotMatch(out, UUID)
  })
})
