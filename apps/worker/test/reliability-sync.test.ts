// Task S06 with the M02 mock provider behind the real vault-backed resolver, on real PostgreSQL as the app role: the shared rate-limit policy (honour, escalate,
// per-account isolation, no attempt spent), stale sync detection and its ONE alert per account and episode (N12), and the crash/replay matrix of the critical flows.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, beforeEach, describe, test } from 'node:test'
import { CredentialVault, Keyring, ORDERS_POLL_SETTING, enqueueJob, enqueueNotification, listRetries, purgeOrphanCredentials, readOrdersCursor, readRateLimit, readSyncHealth, runCommitSale, type Db } from '@marketplace/db'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { checkAccountHealthNow } from '../src/accounts/health.ts'
import { refreshAccountCredential } from '../src/accounts/refresh.ts'
import { readSettings } from '../src/config.ts'
import { handlers } from '../src/tasks/index.ts'
import { startWorker, type RunningWorker } from '../src/worker.ts'
import { reconcileAccount } from '../src/reconcile/run.ts'
import { createNotificationsSend } from '../src/notifications/send.ts'
import { pollAccountOrders } from '../src/orders/poll.ts'
import { alertStaleSync, resetStaleSyncWarmupForTests } from '../src/reliability/stale-sync.ts'
import { listingDelist } from '../src/tasks/listing-commands.ts'
import { ORDERS_POLL_SETTING_KEY, ordersPollAccount, ordersSchedule } from '../src/tasks/orders.ts'
import { FakeNotificationSender } from '../test-support/fake-sender.ts'
import { appUrl, openPools, prepare, skipDb, until, type Handles } from '../test-support/helpers.ts'
import { makeContext } from '../test-support/media.ts'
import { K1, MIN, SEC, createWorld, type World } from '../test-support/reliability.ts'

let h: Handles
let w: World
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
  w = await createWorld(h)
  resetStaleSyncWarmupForTests(0)
})

const poll = (accountId: string, over: { random?: () => number } = {}) =>
  pollAccountOrders({ db: w.db(), resolver: w.resolver, now: () => w.mock.clock.now(), random: over.random ?? (() => 0) }, { workspaceId: w.workspaceId, accountId })
const limit = (op: 'orders.list' | 'listing.list' | 'listing.end', seconds: number) => w.mock.scenarios.next(op, { kind: 'rate_limited', retryAfterSeconds: seconds, sticky: false })
const causedBy = (e: unknown) => /simulated crash/.test(String((e as { cause?: Error }).cause?.message ?? (e as Error).message))
const calls = (op: Parameters<World['mock']['scenarios']['callCount']>[0]) => w.mock.scenarios.callCount(op)
const notifications = async (kind = 'sync_stale') => (await h.owner.query(`select * from notifications where kind = $1 order by created_at, id`, [kind])).rows
const health = () => readSyncHealth(w.db(), w.workspaceId, w.mock.clock.now())
const stateOf = async (accountId: string, scope: 'orders' | 'reconcile' = 'orders') => (await health()).find((r) => r.accountId === accountId && r.scope === scope)

describe('the shared rate-limit policy', { skip: skipDb }, () => {
  test('a limited account waits (hint honoured), does not call the provider while it waits, and does not make another account wait', async () => {
    const a = await w.connected()
    const b = await w.connected()
    limit('orders.list', 40)
    const first = await poll(a)
    assert.deepEqual(first.kind === 'retry_later' && [first.seconds, first.code], [40, 'rate_limited'])
    const afterLimit = calls('orders.list')
    const other = await poll(b)
    assert.equal(other.kind, 'completed', 'account B is not held back by A')
    assert.equal(calls('orders.list'), afterLimit + 1)
    const gated = await poll(a)
    assert.deepEqual(gated.kind === 'retry_later' && [gated.waiting, gated.seconds], [true, 40])
    assert.equal(calls('orders.list'), afterLimit + 1, 'the provider was not called for the waiting account')
    assert.equal((await readRateLimit(w.db(), w.workspaceId, a))?.consecutive, 1, 'a gated poll is not another limit')
    assert.equal(await readRateLimit(w.db(), w.workspaceId, b), null)
    w.clock.advance(41 * SEC)
    assert.equal((await poll(a)).kind, 'completed')
    assert.equal(await readRateLimit(w.db(), w.workspaceId, a), null, 'a success clears the state')
  })

  test('limits in a row escalate (x2 each time) with jitter only ever added, and the unavailable code is kept', async () => {
    const a = await w.connected()
    const seconds: number[] = []
    for (let i = 0; i < 3; i++) {
      limit('orders.list', 20)
      const r = await poll(a)
      assert.equal(r.kind, 'retry_later')
      if (r.kind === 'retry_later') seconds.push(r.seconds)
      w.clock.advance((seconds.at(-1)! + 1) * SEC)
    }
    assert.deepEqual(seconds, [20, 40, 80])
    w.mock.scenarios.next('orders.list', { kind: 'unavailable' })
    const down = await poll(a, { random: () => 0.999 })
    assert.equal(down.kind, 'retry_later')
    assert.equal((await readRateLimit(w.db(), w.workspaceId, a))?.code, 'unavailable')
    assert.equal((await readRateLimit(w.db(), w.workspaceId, a))?.consecutive, 4)
    if (down.kind === 'retry_later') assert.ok(down.seconds >= 480 && down.seconds <= 580, `the fourth wait is 8x the 60 s default plus at most 20 % jitter: ${down.seconds}`)
  })

  test('a rate-limited poll job finishes normally (no attempt spent), queues its follow-up at the policy time and leaves a deferred event in the retry ledger', async () => {
    const a = await w.connected()
    const job = await h.appDb.transaction((tx) => enqueueJob(tx, { workspaceId: w.workspaceId, task: 'orders.poll_account', payload: { workspaceId: w.workspaceId, accountId: a }, queueName: `orders:${a}`, jobKey: `orders-poll:${a}`, entity: { type: 'marketplace_account', id: a } }))
    limit('orders.list', 90)
    await ordersPollAccount({ workspaceId: w.workspaceId, accountId: a }, makeContext(w.db(), w.services(), { jobId: job.queueJobId, attempt: 1, maxAttempts: 3 }))
    const [event] = await listRetries(w.db(), { workspaceId: w.workspaceId, queueJobId: job.queueJobId })
    assert.deepEqual([event?.outcome, event?.reasonCode, event?.accountId, event?.attempt], ['deferred', 'rate_limited', a, 1])
    const [next] = await w.queued('orders.poll_account')
    assert.ok(next && (() => { const wait = (next.run_at.getTime() - w.mock.clock.now().getTime()) / 1000; return wait >= 88 && wait <= 110 })(), 'the follow-up is due at the policy time: the hint of 90 s plus at most 20 % jitter')
    assert.equal((await h.owner.query('select attempts from job_records where queue_job_id = $1', [job.queueJobId])).rows[0].attempts, 0, 'the attempt budget is not spent')
    // the immediate re-run is a waiting poll: another deferred event with the fixed code sync_waiting
    await ordersPollAccount({ workspaceId: w.workspaceId, accountId: a }, makeContext(w.db(), w.services(), { jobId: job.queueJobId, attempt: 1, maxAttempts: 3 }))
    const events = await listRetries(w.db(), { workspaceId: w.workspaceId, accountId: a })
    assert.deepEqual(events.map((e) => e.reasonCode), ['sync_waiting', 'rate_limited'])
  })

  test('a rate-limited delist (the critical command) backs off by the policy, escalates on the next limit and never touches another account', async () => {
    const a = await w.connected()
    const b = await w.connected()
    const first = await w.liveProduct(1, a)
    const other = await w.liveListing(first.productId, b, 1)
    await sale(a, first.productId) // the last unit: the listing on the OTHER account must be withdrawn
    const intent = (await h.owner.query(`select i.id, j.queue_job_id from operation_intents i join job_records j on j.operation_intent_id = i.id where i.operation_type = 'listing.delist' and i.listing_id = $1`, [other.listingId])).rows[0]
    assert.ok(intent)
    const run = () => listingDelist({ workspaceId: w.workspaceId, intentId: intent.id }, makeContext(w.db(), w.services(), { jobId: intent.queue_job_id, attempt: 1, maxAttempts: 8 }))
    limit('listing.end', 30)
    await run()
    const s1 = (await readRateLimit(w.db(), w.workspaceId, b))!
    assert.equal(s1.consecutive, 1)
    assert.equal(await readRateLimit(w.db(), w.workspaceId, a), null)
    const [job1] = await w.queued('listing.delist')
    const wait1 = (job1!.run_at.getTime() - Date.now()) / 1000
    assert.ok(wait1 >= 28 && wait1 <= 37, `hint 30 s plus at most 20 % jitter: ${wait1}`)
    assert.equal(job1!.priority, -10, 'the follow-up of a delist stays critical')
    limit('listing.end', 30)
    await run()
    assert.equal((await readRateLimit(w.db(), w.workspaceId, b))!.consecutive, 2)
    const [job2] = await w.queued('listing.delist')
    const wait2 = (job2!.run_at.getTime() - Date.now()) / 1000
    assert.ok(wait2 >= 58 && wait2 <= 73, `the second limit in a row waits about twice as long: ${wait2}`)
    const events = await listRetries(w.db(), { workspaceId: w.workspaceId, accountId: b })
    assert.deepEqual(events.map((e) => [e.outcome, e.reasonCode, e.jobType]), [['deferred', 'rate_limited', 'listing.delist'], ['deferred', 'rate_limited', 'listing.delist']])
    await run() // the provider answers now: the listing is withdrawn and the state is cleared
    assert.equal(w.remoteState(other.remoteId), 'inactive')
    assert.equal(await readRateLimit(w.db(), w.workspaceId, b), null)
  })

  test('a rate-limited reconciliation records the wait, does not call the provider again while it lasts, and does not delay another account', async () => {
    const a = await w.connected()
    const b = await w.connected()
    const job = (accountId: string) => ({ workspaceId: w.workspaceId, accountId })
    const ctx = () => makeContext(w.db(), w.services())
    limit('listing.list', 30)
    assert.deepEqual(await reconcileAccount(job(a), ctx()), { code: 'rate_limited', status: 'failed' })
    const callsAfter = calls('listing.list')
    assert.equal((await readRateLimit(w.db(), w.workspaceId, a))?.code, 'rate_limited')
    assert.deepEqual(await reconcileAccount(job(a), ctx()), { code: 'rate_limited', status: 'failed' })
    assert.equal(calls('listing.list'), callsAfter, 'no provider call while the account waits')
    assert.equal((await reconcileAccount(job(b), ctx())).code, 'ok', 'another account is not affected')
  })
})

describe('stale sync (N12)', { skip: skipDb }, () => {
  test('one alert per account and episode: a stale account is alerted once, never again, and a new episode after a success alerts once more', async () => {
    const a = await w.connected({ name: 'Shop A' })
    const b = await w.connected({ name: 'Shop B' })
    w.clock.advance(5 * MIN) // two poll intervals are 4 minutes
    assert.equal((await poll(a)).kind, 'completed')
    assert.equal((await stateOf(a))?.state, 'ok')
    const stale = await stateOf(b)
    assert.deepEqual([stale?.state, stale?.lastSuccessAt, stale?.ageSeconds], ['stale', null, 300])
    assert.equal((await stateOf(b, 'reconcile'))?.state, 'ok', 'reconciliation runs hourly: its threshold is 2 hours')
    const now = () => w.mock.clock.now()
    assert.deepEqual(await alertStaleSync(w.db(), w.workspaceId, now()), { stale: 1, alertsCreated: 1, providerDelayed: 0 })
    assert.deepEqual(await alertStaleSync(w.db(), w.workspaceId, now()), { stale: 1, alertsCreated: 0, providerDelayed: 0 }, 'a repeat of the same episode creates nothing')
    w.clock.advance(MIN)
    assert.equal((await alertStaleSync(w.db(), w.workspaceId, now())).alertsCreated, 0)
    const rows = await notifications()
    assert.equal(rows.length, 1)
    assert.deepEqual([rows[0].severity, rows[0].entity_type, rows[0].entity_id, rows[0].params.accountId, rows[0].params.syncScope], ['critical', 'marketplace_account', b, b, 'orders'])
    assert.match(rows[0].dedup_key, new RegExp(`^sync_stale:${b}:orders-\\d+$`))
    assert.doesNotMatch(JSON.stringify(rows[0]), /Shop B|Shop A/, 'no name or text is stored')
    assert.equal((await w.queued('notifications.send'))[0]!.priority, -10, 'the alert is sent with critical priority')

    // B recovers: no stale state, no alert. Then 10 quiet minutes: BOTH are stale (A for the first time, B for the second episode).
    assert.equal((await poll(b)).kind, 'completed')
    assert.equal((await stateOf(b))?.state, 'ok')
    w.clock.advance(10 * MIN)
    assert.equal((await alertStaleSync(w.db(), w.workspaceId, now())).alertsCreated, 2)
    assert.equal((await notifications()).length, 3, 'one for A, two for B (two episodes)')
    assert.equal(new Set((await notifications()).map((n) => n.dedup_key)).size, 3)
    assert.equal((await alertStaleSync(w.db(), w.workspaceId, now())).alertsCreated, 0)
  })

  test('provider latency is not our stale: a rate-limited or unavailable provider is shown as such, never alerted, until its wait and one interval of grace are over', async () => {
    const a = await w.connected()
    w.clock.advance(5 * MIN)
    limit('orders.list', 600)
    assert.equal((await poll(a)).kind, 'retry_later')
    let s = await stateOf(a)
    assert.deepEqual([s?.state, s?.cause], ['provider_delay', 'rate_limited'])
    assert.deepEqual(await alertStaleSync(w.db(), w.workspaceId, w.mock.clock.now()), { stale: 0, alertsCreated: 0, providerDelayed: 1 })
    w.clock.advance(650 * SEC) // past the wait, inside the 120 s grace for the retried poll
    assert.equal((await stateOf(a))?.state, 'provider_delay')
    w.clock.advance(100 * SEC) // grace over and still nothing succeeded: now it is ours
    s = await stateOf(a)
    assert.deepEqual([s?.state, s?.cause], ['stale', null])
    assert.equal((await alertStaleSync(w.db(), w.workspaceId, w.mock.clock.now())).alertsCreated, 1)

    const b = await w.connected()
    w.clock.advance(5 * MIN)
    w.mock.scenarios.next('orders.list', { kind: 'unavailable' })
    assert.equal((await poll(b)).kind, 'retry_later')
    const down = await stateOf(b)
    assert.deepEqual([down?.state, down?.cause], ['provider_delay', 'unavailable'])
  })

  test('the threshold is configurable (internal setting sync.stale), an invalid value falls back to two poll intervals, and the poll interval setting moves the default', async () => {
    assert.equal(ORDERS_POLL_SETTING, ORDERS_POLL_SETTING_KEY, 'the db and the worker name the poll interval setting alike')
    const a = await w.connected()
    const put = (key: string, value: unknown) => h.owner.query(`insert into settings (workspace_id, key, value) values ($1, $2, $3::jsonb) on conflict (workspace_id, key) do update set value = excluded.value`, [w.workspaceId, key, JSON.stringify(value)])
    await put('sync.stale', { ordersSeconds: 900 })
    w.clock.advance(5 * MIN)
    assert.deepEqual([(await stateOf(a))?.state, (await stateOf(a))?.thresholdSeconds], ['ok', 900])
    w.clock.advance(11 * MIN)
    assert.equal((await stateOf(a))?.state, 'stale')
    await put('sync.stale', { ordersSeconds: 5 }) // below the minimum: ignored
    assert.equal((await stateOf(a))?.thresholdSeconds, 240)
    await put('orders.poll', { intervalSeconds: 300 })
    assert.equal((await stateOf(a))?.thresholdSeconds, 600, 'two poll intervals of the configured interval')
    await put('sync.stale', { reconcileSeconds: 1800 })
    assert.equal((await stateOf(a, 'reconcile'))?.thresholdSeconds, 1800)
  })

  test('disabled and disconnected accounts are not judged; an account that needs a reconnect is stale and says so', async () => {
    await w.connected({ enabled: false })
    const gone = await w.connected()
    await h.owner.query('update marketplace_accounts set disconnected_at = now(), credential_ref = null where id = $1', [gone])
    const reauth = await w.connected()
    await h.owner.query(`update marketplace_accounts set health = 'reauth_required' where id = $1`, [reauth])
    w.clock.advance(10 * MIN)
    const rows = await health()
    assert.deepEqual([...new Set(rows.map((r) => r.accountId))], [reauth])
    assert.equal(rows.find((r) => r.scope === 'orders')?.needsReconnect, true)
    assert.equal(rows.find((r) => r.scope === 'orders')?.state, 'stale')
  })

  test('the alert waits for the warm-up after a worker start (the polls that fix it have not had their turn), then fires', async () => {
    await w.connected()
    w.clock.advance(10 * MIN)
    resetStaleSyncWarmupForTests(Date.now())
    assert.deepEqual(await alertStaleSync(w.db(), w.workspaceId, w.mock.clock.now(), 120_000), { stale: 0, alertsCreated: 0, providerDelayed: 0, warmingUp: true })
    assert.equal((await notifications()).length, 0)
    resetStaleSyncWarmupForTests(Date.now() - 121_000)
    assert.equal((await alertStaleSync(w.db(), w.workspaceId, w.mock.clock.now(), 120_000)).alertsCreated, 1)
  })

  test('orders.schedule runs the check each interval and logs counts only; the alert message names the account (read at send time, escaped) and nothing else', async () => {
    const a = await w.connected({ name: 'Lamps & <Co>' })
    w.clock.advance(10 * MIN)
    const ctx = makeContext(w.db(), w.services())
    await ordersSchedule({}, ctx)
    assert.match(ctx.lines.join('\n'), /sync health: 1 stale, 1 new alert\(s\), 0 provider-delayed/)
    assert.doesNotMatch(ctx.lines.join('\n'), /Lamps/)
    await h.owner.query(`insert into settings (workspace_id, key, value) values ($1, 'notifications.telegram', '{"enabled":true,"chatId":"555"}')`, [w.workspaceId])
    const [n] = await notifications()
    const sender = new FakeNotificationSender()
    const send = createNotificationsSend({ sender, appUrl: () => 'https://app.example.test', writeRetryMs: 0 })
    await send({ workspaceId: w.workspaceId, notificationId: n.id }, makeContext(w.db(), w.services()))
    assert.equal(sender.sent.length, 1)
    assert.match(sender.sent[0]!.text, /Order sync for <b>Lamps &amp; &lt;Co&gt;<\/b> has not succeeded/)
    assert.doesNotMatch(sender.sent[0]!.text, new RegExp(`${a}|buyer|order #|Secret`))
    // the reconcile wording
    const made = await h.appDb.transaction((tx) => enqueueNotification(tx, { workspaceId: w.workspaceId, kind: 'sync_stale', severity: 'critical', params: { accountId: a, syncScope: 'reconcile', revision: 'reconcile-1' } }))
    await send({ workspaceId: w.workspaceId, notificationId: made.notificationId }, makeContext(w.db(), w.services()))
    assert.match(sender.sent[1]!.text, /The listing check for <b>Lamps &amp; &lt;Co&gt;<\/b>/)
    // the account of another workspace is never named
    await assert.rejects(() => h.appDb.transaction((tx) => enqueueNotification(tx, { workspaceId: w.workspaceId, kind: 'sync_stale', params: { accountId: randomUUID(), syncScope: 'orders', revision: 'orders-1' } })), /does not exist in this workspace/)
  })
})

describe('crash and replay of the critical flows', { skip: skipDb }, () => {
  const arm = (name: string) => h.owner.query(`insert into settings (workspace_id, key, value) values ($1, $2, 'true'::jsonb) on conflict do nothing`, [w.workspaceId, `s06.${name}`])
  const disarm = (name: string) => h.owner.query(`delete from settings where key = $1`, [`s06.${name}`])
  async function crashTrigger(table: string, key: string, when = 'true') {
    await h.owner.query(`create or replace function s06_crash_${key}() returns trigger language plpgsql as $$ begin if ${when} and exists (select 1 from settings where key = 's06.${key}') then raise exception 's06 simulated crash'; end if; return new; end $$`)
    await h.owner.query(`drop trigger if exists s06_crash_${key} on ${table}`)
    await h.owner.query(`create trigger s06_crash_${key} before ${table === 'sync_cursors' ? 'update' : 'insert'} on ${table} for each row execute function s06_crash_${key}()`)
  }
  const cleanup = async () => {
    await h.owner.query('drop trigger if exists s06_crash_sale on inventory_movements')
    await h.owner.query('drop trigger if exists s06_crash_cursor on sync_cursors')
    await h.owner.query('drop function if exists s06_crash_sale()')
    await h.owner.query('drop function if exists s06_crash_cursor()')
  }
  beforeEach(cleanup)
  after(async () => {
    if (!skipDb) await cleanup()
  })

  test('order ingested but the sale not committed (crash inside the ingest transaction): nothing is half stored, the cursor stays, and the replay stores one order and one movement', async () => {
    const a = await w.connected()
    const { productId, remoteId } = await w.liveProduct(3, a)
    w.seed({ listing: remoteId })
    await crashTrigger('inventory_movements', 'sale')
    await arm('sale')
    await assert.rejects(() => poll(a), causedBy)
    assert.equal(await w.count('customer_orders'), 0, 'the order and its sale commit together or not at all')
    assert.equal(await w.count('incoming_events'), 0)
    assert.equal(await w.count('inventory_movements'), 0)
    const c = (await readOrdersCursor(w.db(), w.workspaceId, a))!
    assert.deepEqual([c.state.watermark, c.state.claim, c.lastSyncedAt], [null, null, null], 'the cursor did not move and the lease was released')
    await disarm('sale')
    assert.equal((await poll(a)).kind, 'completed')
    assert.equal(await w.count('customer_orders'), 1)
    assert.equal(await w.count('inventory_movements', `reason = 'sale'`), 1)
    assert.equal(await w.onHand(productId), 2)
    const again = await poll(a)
    assert.deepEqual(again.kind === 'completed' && [again.ingested, again.duplicates], [0, 1])
    assert.equal(await w.count('customer_orders'), 1)
    assert.equal(await w.count('inventory_movements', `reason = 'sale'`), 1)
    assert.equal(await w.ledgerSum(productId), -1)
  })

  test('poll page stored but the cursor not advanced (crash before the cursor write): the replay re-reads the page, stores no second order or movement, and the cursor ends correct', async () => {
    const a = await w.connected()
    const { productId, remoteId } = await w.liveProduct(5, a)
    w.seed({ listing: remoteId })
    w.seed({ listing: remoteId })
    await crashTrigger('sync_cursors', 'cursor', 'NEW.last_synced_at is distinct from OLD.last_synced_at')
    await arm('cursor')
    await assert.rejects(() => poll(a), causedBy)
    assert.equal(await w.count('customer_orders'), 2, 'the orders were stored before the cursor write')
    assert.equal(await w.count('inventory_movements', `reason = 'sale'`), 2)
    const c = (await readOrdersCursor(w.db(), w.workspaceId, a))!
    assert.deepEqual([c.state.watermark, c.lastSyncedAt], [null, null], 'the cursor stayed where it was')
    await disarm('cursor')
    const replay = await poll(a)
    assert.deepEqual(replay.kind === 'completed' && [replay.orders, replay.ingested, replay.duplicates], [2, 0, 2])
    assert.equal(await w.count('customer_orders'), 2)
    assert.equal(await w.count('inventory_movements', `reason = 'sale'`), 2)
    assert.equal(await w.onHand(productId), 3)
    const after = (await readOrdersCursor(w.db(), w.workspaceId, a))!
    assert.equal(after.state.watermark, w.mock.remote.orders().at(-1)!.updatedAt)
    assert.ok(after.lastSyncedAt)
  })

  test('sale committed but the delist job never claimed (worker down): a worker that starts later runs it ONCE, critical first, and a second start does nothing more', async () => {
    const a = await w.connected()
    const b = await w.connected()
    const mine = await w.liveProduct(1, a)
    const other = await w.liveListing(mine.productId, b, 1)
    const { result } = await sale(a, mine.productId)
    assert.equal(result.status, 'committed')
    const [job] = await w.queued('listing.delist')
    assert.deepEqual([job?.priority, job?.queue_name, job?.locked_at], [-10, `acct:${b}`, null], 'queued, critical, on the account queue, not claimed')
    assert.equal(calls('listing.end'), 0)
    const dir = mkdtempSync(join(tmpdir(), 'worker-s06-crash-'))
    let worker: RunningWorker | undefined
    try {
      const settings = readSettings({ DATABASE_URL: appUrl as string, HEARTBEAT_FILE: join(dir, 'hb'), WORKER_POLL_INTERVAL_MS: '100', WORKER_CONCURRENCY: '1', WORKER_SHUTDOWN_TIMEOUT_MS: '3000', WORKER_LOCK_WAIT_MS: '0' })
      worker = await startWorker({ settings, version: 'test', handlers, services: { marketplace: w.resolver, accounts: w.rt }, log: () => undefined })
      await until('the delist ran', async () => w.remoteState(other.remoteId) === 'inactive' || undefined)
      await until('the job finished', async () => (await h.owner.query(`select status from job_records where job_type = 'listing.delist'`)).rows[0]?.status === 'succeeded' || undefined)
      await worker.stop()
      worker = await startWorker({ settings, version: 'test', handlers, services: { marketplace: w.resolver, accounts: w.rt }, log: () => undefined }) // the restart
      await new Promise((resolve) => setTimeout(resolve, 500))
    } finally {
      await worker?.stop()
      rmSync(dir, { recursive: true, force: true })
    }
    assert.equal(calls('listing.end'), 1, 'exactly one delist effect')
    assert.equal(await w.count('inventory_movements', `reason = 'sale'`), 1, 'exactly one stock movement')
  })

  test('delist applied remotely but the result not saved: (a) timeout_after_write settles from a read of the remote without a second end call, (b) a crash right after the call does too', async () => {
    const a = await w.connected()
    const b = await w.connected()
    const mine = await w.liveProduct(1, a)
    const other = await w.liveListing(mine.productId, b, 1)
    await sale(a, mine.productId)
    const intentId = (await h.owner.query(`select id from operation_intents where operation_type = 'listing.delist' and listing_id = $1`, [other.listingId])).rows[0].id as string
    const run = (resolver = w.resolver) => listingDelist({ workspaceId: w.workspaceId, intentId }, makeContext(w.db(), w.services({ marketplace: resolver })))
    // (a)
    w.mock.scenarios.next('listing.end', { kind: 'timeout_after_write' })
    await run()
    assert.equal(w.remoteState(other.remoteId), 'inactive', 'the write DID happen')
    assert.equal((await h.owner.query('select status from operation_intents where id = $1', [intentId])).rows[0].status, 'uncertain')
    await run() // the replay: read the remote, find it done
    assert.equal((await h.owner.query('select status from operation_intents where id = $1', [intentId])).rows[0].status, 'succeeded')
    assert.equal(calls('listing.end'), 1, 'one end call in total')
    await run() // a further redelivery is a no-op
    assert.equal(calls('listing.end'), 1)
  })

  test('(b) the process dies after the provider applied the delist and before the result was saved: after the lease the replay reads the remote, settles once and never ends it twice', async () => {
    const a = await w.connected()
    const b = await w.connected()
    const mine = await w.liveProduct(1, a)
    const other = await w.liveListing(mine.productId, b, 1)
    await sale(a, mine.productId)
    const intentId = (await h.owner.query(`select id from operation_intents where operation_type = 'listing.delist' and listing_id = $1`, [other.listingId])).rows[0].id as string
    await h.owner.query(`create or replace function s06_crash_settle() returns trigger language plpgsql as $$ begin if NEW.status = 'succeeded' and exists (select 1 from settings where key = 's06.settle') then raise exception 's06 simulated crash'; end if; return new; end $$`)
    await h.owner.query('drop trigger if exists s06_crash_settle on operation_intents')
    await h.owner.query('create trigger s06_crash_settle before update on operation_intents for each row execute function s06_crash_settle()')
    try {
      await arm('settle')
      await assert.rejects(() => listingDelist({ workspaceId: w.workspaceId, intentId }, makeContext(w.db(), w.services())), causedBy)
      await disarm('settle')
      assert.equal(w.remoteState(other.remoteId), 'inactive', 'the provider applied it')
      assert.equal((await h.owner.query('select status from operation_intents where id = $1', [intentId])).rows[0].status, 'in_progress', 'the crashed attempt left its claim')
      // a retry inside the lease is refused (never two attempts at once)
      await assert.rejects(() => listingDelist({ workspaceId: w.workspaceId, intentId }, makeContext(w.db(), w.services())), /leased by another attempt/)
      await h.owner.query('alter table operation_intents disable trigger operation_intents_set_updated_at')
      await h.owner.query(`update operation_intents set updated_at = now() - interval '1 hour' where id = $1`, [intentId])
      await h.owner.query('alter table operation_intents enable trigger operation_intents_set_updated_at')
      await listingDelist({ workspaceId: w.workspaceId, intentId }, makeContext(w.db(), w.services()))
      assert.equal((await h.owner.query('select status from operation_intents where id = $1', [intentId])).rows[0].status, 'succeeded')
      assert.equal(calls('listing.end'), 1, 'one end call in total')
      assert.equal((await h.owner.query('select observed_state from listings where id = $1', [other.listingId])).rows[0].observed_state, 'inactive')
    } finally {
      await h.owner.query('drop trigger if exists s06_crash_settle on operation_intents')
      await h.owner.query('drop function if exists s06_crash_settle()')
    }
  })

  test('refresh token rotated but not committed: the account keeps its working credential, the claim is released, the replay commits one new credential and the orphan is purged', async () => {
    const a = await w.connected()
    class CrashVault extends CredentialVault {
      override async has(): Promise<boolean> {
        throw new Error('simulated crash after the rotation')
      }
    }
    w.clock.advance(56 * MIN) // near expiry (the token lives an hour)
    const before = (await h.owner.query('select credential_ref from marketplace_accounts where id = $1', [a])).rows[0].credential_ref as string
    const crashing = { ...w.rt, vault: new CrashVault(h.appDb, Keyring.fromEnv(K1)) }
    await assert.rejects(() => refreshAccountCredential(crashing, { workspaceId: w.workspaceId, accountId: a, force: false }), /simulated crash/)
    const row = (await h.owner.query('select credential_ref, refresh_claim from marketplace_accounts where id = $1', [a])).rows[0]
    assert.deepEqual([row.credential_ref, row.refresh_claim], [before, null], 'still the old credential, claim released')
    assert.equal((await h.owner.query('select count(*)::int as n from marketplace_credentials')).rows[0].n, 2, 'the rotated blob the adapter stored is an orphan for now')
    const old = await w.vault.get({ workspaceId: w.workspaceId, accountId: a }, before)
    assert.ok(old.accessToken, 'the old credential is still readable and valid')
    assert.equal(await refreshAccountCredential(w.rt, { workspaceId: w.workspaceId, accountId: a, force: false }), 'refreshed')
    const after = (await h.owner.query('select credential_ref, refresh_claim from marketplace_accounts where id = $1', [a])).rows[0]
    assert.notEqual(after.credential_ref, before)
    assert.equal(after.refresh_claim, null)
    assert.equal(await purgeOrphanCredentials(w.db(), new Date(Date.now() + 60_000)), 1, 'the orphan of the crashed attempt goes')
    assert.deepEqual((await h.owner.query('select ref from marketplace_credentials')).rows.map((r) => r.ref), [after.credential_ref])
    assert.deepEqual(await checkAccountHealthNow(w.rt, { workspaceId: w.workspaceId, accountId: a }), { kind: 'recorded', status: 'healthy' })
  })
})

/** A paid order line of one unit of the product on the account, then THE sale path (`runCommitSale`). */
async function sale(accountId: string, productId: string, quantity = 1) {
  const lineId = await w.orderLine(accountId, productId, quantity)
  return { lineId, result: await runCommitSale(w.db() as Db, { workspaceId: w.workspaceId, orderLineId: lineId }) }
}
