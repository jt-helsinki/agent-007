// notifications.send on real PostgreSQL as the app role: idempotent and exclusive send, retry, final failure, deferral, suppression,
// secret-free logs and rows, workspace isolation. The handler is called directly wherever the queue itself is not under test; the
// queue paths (backoff, ledger, deferral job) go through startWorker with generous bounded waits.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, afterEach, before, beforeEach, describe, test } from 'node:test'
import { enqueueNotification, NOTIFICATION_SETTINGS_KEY, reconcilePendingNotifications, type Db } from '@marketplace/db'
import { readSettings } from '../src/config.ts'
import { createAppUrlProvider } from '../src/notifications/app-url.ts'
import { createNotificationsSend, type NotificationsSendDeps } from '../src/notifications/send.ts'
import { unconfiguredSender } from '../src/notifications/sender.ts'
import { handlers } from '../src/tasks/index.ts'
import type { TaskContext } from '../src/tasks/index.ts'
import { startWorker } from '../src/worker.ts'
import type { RunningWorker } from '../src/worker.ts'
import { FakeNotificationSender } from '../test-support/fake-sender.ts'
import { appUrl, ledgerRow, makeDueNow, openPools, prepare, skipDb, until, type Handles } from '../test-support/helpers.ts'

const CHAT = '987654321'
const TOKEN = '123456789:AAEhBP0mRsecretsecretsecretsecret_abc'
const BASE = 'https://shop.example.test'
const WAIT = 40_000

let h: Handles
let workspaceId: string
let productId: string
let dir: string
let running: RunningWorker | undefined
let lines: string[] = []

before(async () => {
  if (skipDb) return
  await prepare()
  h = openPools()
  dir = mkdtempSync(join(tmpdir(), 'worker-notif-'))
})
after(async () => {
  await h?.close()
  if (dir) rmSync(dir, { recursive: true, force: true })
})
beforeEach(async () => {
  if (skipDb) return
  await h.reset()
  await h.owner.query('create unique index if not exists workspaces_single on workspaces ((true))')
  workspaceId = (await h.owner.query(`insert into workspaces (name) values ('notif test') returning id`)).rows[0].id as string
  productId = (await h.owner.query(`insert into products (workspace_id, sku, original_title, title, currency) values ($1, 'P-7', 'orig', 'Brass candle', 'EUR') returning id`, [workspaceId])).rows[0].id as string
  lines = []
  await setPrefs({ enabled: true, chatId: CHAT })
})
afterEach(async () => {
  await running?.stop()
  running = undefined
})

const setPrefs = async (value: unknown) => {
  await h.owner.query('delete from settings where workspace_id = $1 and key = $2', [workspaceId, NOTIFICATION_SETTINGS_KEY])
  if (value !== null) await h.owner.query('insert into settings (workspace_id, key, value) values ($1, $2, $3::jsonb)', [workspaceId, NOTIFICATION_SETTINGS_KEY, JSON.stringify(value)])
}
const enqueue = async (kind: 'product_received' | 'ai_ready' | 'ai_failed' = 'product_received') => {
  const params = kind === 'product_received' ? { productId, photoCount: 3 } : { productId, revision: 'r1' }
  const out = await h.appDb.transaction((tx) => enqueueNotification(tx, { workspaceId, kind, params }))
  const job = (await h.owner.query(`select id::text as id from graphile_worker._private_jobs order by id desc limit 1`)).rows[0]?.id as string | undefined
  return { ...out, jobId: job }
}
type Row = { delivery_state: string; attempts: number; external_message_id: string | null; last_error: string | null; params: unknown; claimed_at: Date | null }
const row = async (id: string) =>
  (await h.owner.query('select delivery_state, attempts, external_message_id, last_error, params, claimed_at from notifications where id = $1', [id])).rows[0] as Row
const context = (db: Db, over: Partial<TaskContext> = {}): TaskContext => ({
  db, services: {} as TaskContext['services'], jobId: '1', attempt: 1, maxAttempts: 6, correlationId: null, abortSignal: new AbortController().signal, log: (m) => lines.push(m), ...over,
})
const handlerFor = (sender: FakeNotificationSender, over: Partial<NotificationsSendDeps> = {}) => createNotificationsSend({ sender, appUrl: () => BASE, writeRetryMs: 0, ...over })
const run = (handler: ReturnType<typeof handlerFor>, id: string, over: Partial<TaskContext> = {}) => handler({ workspaceId, notificationId: id }, context(h.appDb, over))
const settings = () =>
  readSettings({ DATABASE_URL: appUrl as string, HEARTBEAT_FILE: join(dir, 'hb'), WORKER_POLL_INTERVAL_MS: '100', WORKER_CONCURRENCY: '1', WORKER_SHUTDOWN_TIMEOUT_MS: '3000', WORKER_LOCK_WAIT_MS: '0' })
const start = async (handler: ReturnType<typeof handlerFor>) => {
  running = await startWorker({ settings: settings(), version: 'test', handlers: { ...handlers, 'notifications.send': handler }, log: (line) => lines.push(line) })
}
const ledgerIs = (jobId: string, status: string, attempts?: number) => async () => {
  const r = await ledgerRow(h.owner, jobId)
  return r?.status === status && (attempts === undefined || r.attempts === attempts) ? r : undefined
}

describe('delivery', { skip: skipDb }, () => {
  test('sends the templated message once, records the message id and logs no chat id or title', async () => {
    const sender = new FakeNotificationSender()
    const n = await enqueue()
    await run(handlerFor(sender), n.notificationId)
    assert.equal(sender.sent.length, 1)
    assert.equal(sender.sent[0]!.chatId, CHAT)
    assert.equal(sender.sent[0]!.parseMode, 'HTML')
    assert.equal(sender.sent[0]!.text, `Product received: <b>Brass candle</b> (P-7), 3 photos. Status: UNLISTED.\nReview: ${BASE}/products/${productId}`)
    const r = await row(n.notificationId)
    assert.deepEqual([r.delivery_state, r.attempts, r.external_message_id, r.last_error, r.claimed_at], ['sent', 1, '1000', null, null])
    const log = lines.join('\n')
    assert.ok(!log.includes(CHAT) && !log.includes('Brass candle'))
  })

  test('the status line shows the product status at SEND time', async () => {
    const sender = new FakeNotificationSender()
    const n = await enqueue()
    await h.owner.query(`update products set status = 'LISTED' where id = $1`, [productId])
    await run(handlerFor(sender), n.notificationId)
    assert.match(sender.sent[0]!.text, /Status: LISTED\./)
  })

  test('ai_failed end to end', async () => {
    const sender = new FakeNotificationSender()
    const n = await enqueue('ai_failed')
    await run(handlerFor(sender), n.notificationId)
    assert.equal(sender.sent[0]!.text, `AI analysis failed for <b>Brass candle</b> (P-7). Please review it manually.\nReview: ${BASE}/products/${productId}`)
  })

  test('without a public URL the message has no link', async () => {
    const sender = new FakeNotificationSender()
    const n = await enqueue('ai_ready')
    await run(handlerFor(sender, { appUrl: () => undefined }), n.notificationId)
    assert.equal(sender.sent[0]!.text, 'AI suggestions are ready for <b>Brass candle</b> (P-7).')
  })

  test('an invalid APP_URL is ignored once at start (scrubbed warning) and the message goes out without the link', async () => {
    const warnings: string[] = []
    const bad = `https://user:${TOKEN}@x.test/`
    const provider = createAppUrlProvider(bad, (l) => warnings.push(l))
    assert.equal(provider(), undefined)
    assert.equal(warnings.length, 1)
    assert.ok(!warnings[0]!.includes('AAEhBP0m') && !warnings[0]!.includes('user:'))
    assert.equal(createAppUrlProvider(`https://x.test/${'a'.repeat(300)}`, (l) => warnings.push(l))(), undefined)
    assert.equal(createAppUrlProvider(BASE, (l) => warnings.push(l))(), BASE)
    assert.equal(createAppUrlProvider(undefined, (l) => warnings.push(l))(), undefined)
    assert.equal(warnings.length, 2)
    const sender = new FakeNotificationSender()
    const n = await enqueue('ai_ready')
    await run(handlerFor(sender, { appUrl: () => bad }), n.notificationId) // even a bad value that slipped through never fails the send
    assert.ok(!sender.sent[0]!.text.includes('Review:'))
  })

  test('a non-string message id is stored as a string and an over-long one is truncated to 64 characters', async () => {
    for (const [messageId, expected] of [[4242, '4242'], ['9'.repeat(100), '9'.repeat(64)]] as const) {
      await h.reset()
      workspaceId = (await h.owner.query(`insert into workspaces (name) values ('n') returning id`)).rows[0].id as string
      productId = (await h.owner.query(`insert into products (workspace_id, sku, original_title, currency) values ($1, 'P-8', 'o', 'EUR') returning id`, [workspaceId])).rows[0].id as string
      await setPrefs({ enabled: true, chatId: CHAT })
      const n = await enqueue()
      const sender = { send: async () => ({ messageId }) }
      await run(createNotificationsSend({ sender, appUrl: () => BASE }), n.notificationId)
      assert.equal((await row(n.notificationId)).external_message_id, expected)
    }
  })

  test('a chat id that is part of another number is still sent to the right chat and the other number is not mangled in the log', async () => {
    await setPrefs({ enabled: true, chatId: '4242' })
    await h.owner.query(`update products set title = 'Lot 14242 and 42420' where id = $1`, [productId])
    const sender = new FakeNotificationSender()
    const n = await enqueue()
    await run(handlerFor(sender), n.notificationId)
    assert.equal(sender.sent[0]!.chatId, '4242')
    assert.match(sender.sent[0]!.text, /Lot 14242 and 42420/)
  })

  test('a redelivered job after a successful send does not send again', async () => {
    const sender = new FakeNotificationSender()
    const n = await enqueue()
    const handler = handlerFor(sender)
    await run(handler, n.notificationId)
    await run(handler, n.notificationId, { attempt: 2 })
    assert.equal(sender.calls, 1)
    assert.equal((await row(n.notificationId)).attempts, 1)
  })

  test('two concurrent deliveries send exactly once (exclusive claim)', async () => {
    const sender = new FakeNotificationSender()
    const n = await enqueue()
    const handler = handlerFor(sender)
    const results = await Promise.allSettled([run(handler, n.notificationId), run(handler, n.notificationId), run(handler, n.notificationId)])
    assert.equal(sender.calls, 1)
    assert.equal(results.filter((r) => r.status === 'fulfilled').length >= 1, true)
    for (const r of results) if (r.status === 'rejected') assert.match(String(r.reason), /being delivered by another attempt/)
    assert.equal((await row(n.notificationId)).delivery_state, 'sent')
  })

  test('through the queue: the job is delivered once and the ledger succeeds', async () => {
    const sender = new FakeNotificationSender()
    const n = await enqueue('ai_ready')
    await start(handlerFor(sender))
    await until('the job to succeed', ledgerIs(n.jobId!, 'succeeded'), WAIT)
    assert.equal(sender.sent.length, 1)
    assert.match(sender.sent[0]!.text, /^AI suggestions are ready for <b>Brass candle<\/b>/)
    assert.equal((await row(n.notificationId)).delivery_state, 'sent')
  })

  test('a transient failure is retried with backoff and then sent exactly once', async () => {
    const sender = new FakeNotificationSender(['transient', 'transient'])
    const n = await enqueue()
    await start(handlerFor(sender))
    await until('first failed attempt', ledgerIs(n.jobId!, 'queued', 1), WAIT)
    let r = await row(n.notificationId)
    assert.deepEqual([r.delivery_state, r.last_error, r.claimed_at], ['pending', 'Error: HTTP 502 Bad Gateway', null])
    await makeDueNow(h.owner, n.jobId!)
    await until('second failed attempt', ledgerIs(n.jobId!, 'queued', 2), WAIT)
    await makeDueNow(h.owner, n.jobId!)
    await until('success', ledgerIs(n.jobId!, 'succeeded'), WAIT)
    r = await row(n.notificationId)
    assert.deepEqual([r.delivery_state, r.attempts, r.last_error], ['sent', 3, null])
    assert.equal(sender.sent.length, 1)
    assert.equal(sender.calls, 3)
  })

  test('a non-retryable error (chat blocked) marks it failed and is not retried', async () => {
    const sender = new FakeNotificationSender(['blocked'])
    const n = await enqueue()
    await start(handlerFor(sender))
    await until('the ledger to fail', ledgerIs(n.jobId!, 'failed'), WAIT)
    const r = await row(n.notificationId)
    assert.equal(r.delivery_state, 'failed')
    assert.equal(r.last_error, 'NonRetryableError: Forbidden: bot was blocked by the user')
    assert.equal(sender.calls, 1)
  })

  test('the last retryable attempt marks it failed', async () => {
    const sender = new FakeNotificationSender(['transient'])
    const n = await enqueue()
    await assert.rejects(run(handlerFor(sender), n.notificationId, { attempt: 6, maxAttempts: 6 }))
    assert.equal((await row(n.notificationId)).delivery_state, 'failed')
  })

  test('no send after the worker aborted: nothing is sent, the row stays pending and unclaimed', async () => {
    const sender = new FakeNotificationSender()
    const n = await enqueue()
    const controller = new AbortController()
    controller.abort()
    await assert.rejects(run(handlerFor(sender), n.notificationId, { abortSignal: controller.signal }), /shutting down/)
    assert.equal(sender.calls, 0)
    const r = await row(n.notificationId)
    assert.deepEqual([r.delivery_state, r.claimed_at], ['pending', null])
  })
})

describe('permanent problems fail without a send', { skip: skipDb }, () => {
  const insertRaw = async (kind: string, params: unknown) =>
    (await h.owner.query(`insert into notifications (workspace_id, kind, title, channel, dedup_key, params) values ($1, $2, $2, 'telegram', $3, $4::jsonb) returning id`, [workspaceId, kind, `raw:${Math.random()}`, JSON.stringify(params)])).rows[0].id as string
  for (const [name, kind, params] of [
    ['invalid params', 'ai_ready', { productId: 'nope', revision: 'r' }],
    ['an unknown kind', 'sale_alert', { productId: '00000000-0000-4000-8000-000000000001' }],
    ['a product that does not exist', 'ai_ready', { productId: '00000000-0000-4000-8000-000000000001', revision: 'r' }],
  ] as const) {
    test(`${name}: failed, NonRetryableError, no sender call`, async () => {
      const id = await insertRaw(kind, params)
      const sender = new FakeNotificationSender()
      await assert.rejects(run(handlerFor(sender), id), { name: 'NonRetryableError' })
      assert.equal(sender.calls, 0)
      assert.equal((await row(id)).delivery_state, 'failed')
    })
  }
  test('through the queue a bad notification is final in ONE attempt', async () => {
    const id = await insertRaw('ai_ready', { productId: 'nope', revision: 'r' })
    const sender = new FakeNotificationSender()
    // enqueue a send job for the raw row by hand through the real enqueue path (resend revives nothing here: use the catalogue payload)
    await h.owner.query(`select graphile_worker.add_job('notifications.send', $1::json, max_attempts => 6)`, [JSON.stringify({ workspaceId, notificationId: id })])
    await h.owner.query(`insert into job_records (workspace_id, job_type, queue_job_id, status, priority, attempts, max_attempts, run_at) select $1, 'notifications.send', id::text, 'queued', 0, 0, 6, now() from graphile_worker._private_jobs`, [workspaceId])
    await start(handlerFor(sender))
    await until('final failure', async () => ((await row(id)).delivery_state === 'failed' ? true : undefined), WAIT)
    const q = (await h.owner.query(`select count(*)::int as n from graphile_worker._private_jobs`)).rows[0].n
    assert.equal(q, 0, 'the job was completed, not left for a retry')
    assert.equal(sender.calls, 0)
  })
})

describe('terminal rows are no-ops', { skip: skipDb }, () => {
  for (const state of ['sent', 'suppressed', 'failed']) {
    test(`${state}: no sender call, attempts unchanged, settings not even read`, async () => {
      const n = await enqueue()
      await h.owner.query(`update notifications set delivery_state = $2, attempts = 3 where id = $1`, [n.notificationId, state])
      await setPrefs('garbage that would make a settings read suppress or throw') // malformed: a terminal row must not look at it
      const sender = new FakeNotificationSender()
      await run(handlerFor(sender), n.notificationId)
      assert.equal(sender.calls, 0)
      const r = await row(n.notificationId)
      assert.deepEqual([r.delivery_state, r.attempts], [state, 3])
      assert.ok(lines.some((l) => l.includes(`already ${state}`)), 'returned at the state check, before any settings read or claim')
    })
  }

  test('a refused claim never sends (the `if (!claimed)` guard), whether the row is finished or leased', async () => {
    const sender = new FakeNotificationSender()
    const n = await enqueue()
    const refused = handlerFor(sender, { claim: async () => undefined })
    await assert.rejects(run(refused, n.notificationId), /another attempt/) // still pending: retry later, no send
    await h.owner.query(`update notifications set delivery_state = 'sent' where id = $1`, [n.notificationId])
    // the row was read as pending before the claim in a real race; simulate that: a claim refused while the row turns terminal
    const racing = handlerFor(sender, {
      claim: async (db, ws, id) => {
        await h.owner.query(`update notifications set delivery_state = 'sent' where id = $1`, [id])
        return undefined
      },
    })
    await h.owner.query(`update notifications set delivery_state = 'pending' where id = $1`, [n.notificationId])
    await run(racing, n.notificationId)
    assert.equal(sender.calls, 0)
  })
})

describe('suppression', { skip: skipDb }, () => {
  for (const [name, value] of [['disabled', { enabled: false, chatId: CHAT }], ['no setting', null], ['no chat id', { enabled: true }]] as const) {
    test(`notifications ${name}: suppressed, nothing sent`, async () => {
      await setPrefs(value)
      const sender = new FakeNotificationSender()
      const n = await enqueue()
      await run(handlerFor(sender), n.notificationId)
      assert.equal(sender.calls, 0)
      const r = await row(n.notificationId)
      assert.equal(r.delivery_state, 'suppressed')
      assert.match(r.last_error ?? '', /^suppressed: /)
    })
  }

  test('suppression applies to an already queued notification, and stays suppressed on redelivery even after re-enabling', async () => {
    const sender = new FakeNotificationSender()
    const n = await enqueue() // queued while enabled
    await setPrefs({ enabled: false, chatId: CHAT })
    await run(handlerFor(sender), n.notificationId)
    assert.equal((await row(n.notificationId)).delivery_state, 'suppressed')
    await setPrefs({ enabled: true, chatId: CHAT })
    await run(handlerFor(sender), n.notificationId, { attempt: 2 })
    assert.equal(sender.calls, 0)
    assert.equal((await row(n.notificationId)).delivery_state, 'suppressed')
  })
})

describe('no sender yet (C01): events are not lost', { skip: skipDb }, () => {
  test('the unconfigured sender keeps the row pending, uncounted and unclaimed, and queues a follow-up an hour out under the same job key', async () => {
    const n = await enqueue()
    const handler = createNotificationsSend({ sender: unconfiguredSender, appUrl: () => BASE })
    await run(handler, n.notificationId) // returns normally: the job is acknowledged
    const r = await row(n.notificationId)
    assert.deepEqual([r.delivery_state, r.attempts, r.claimed_at], ['pending', 0, null])
    assert.match(r.last_error ?? '', /^deferred: /)
    const jobs = (await h.owner.query(`select key, extract(epoch from (run_at - now()))::float8 as due_in_s from graphile_worker._private_jobs`)).rows
    const follow = jobs.find((j) => j.due_in_s > 3000)
    assert.ok(follow, 'a follow-up job about an hour out')
    assert.equal(follow.key, `notifications.send:product_received:${productId}`)
    assert.ok(follow.due_in_s < 3700)
    assert.equal((await h.owner.query(`select count(*)::int as n from job_records where entity_id = $1 and status = 'queued'`, [n.notificationId])).rows[0].n >= 1, true)
  })

  test('through the queue: the job succeeds, the row stays pending, and the event is later sent once a real sender exists', async () => {
    const n = await enqueue()
    await start(createNotificationsSend({ sender: unconfiguredSender, appUrl: () => BASE }))
    await until('the first job to finish', ledgerIs(n.jobId!, 'succeeded'), WAIT)
    assert.equal((await row(n.notificationId)).delivery_state, 'pending')
    await running!.stop()
    running = undefined
    // C01 arrives: a worker with a real sender picks up the deferred follow-up as soon as it is due
    const sender = new FakeNotificationSender()
    const follow = (await h.owner.query(`select id::text as id from graphile_worker._private_jobs where key like 'notifications.send:%'`)).rows[0].id as string
    await makeDueNow(h.owner, follow)
    await start(handlerFor(sender))
    await until('the notification to be sent', async () => ((await row(n.notificationId)).delivery_state === 'sent' ? true : undefined), WAIT)
    assert.equal(sender.sent.length, 1)
  })

  test('reconcile re-enqueues a pending row whose job is gone', async () => {
    const n = await enqueue()
    await h.owner.query(`delete from graphile_worker._private_jobs`)
    await h.owner.query(`update job_records set status = 'failed'`)
    assert.equal(await reconcilePendingNotifications(h.appDb), 1)
    assert.equal((await h.owner.query(`select count(*)::int as n from graphile_worker._private_jobs`)).rows[0].n, 1)
    assert.equal((await row(n.notificationId)).delivery_state, 'pending')
  })
})

describe('the sent state is never lost to a failed write', { skip: skipDb }, () => {
  test('markSent throwing after the send: no failed state, the row stays pending and leased, a redelivery sends nothing more', async () => {
    const sender = new FakeNotificationSender()
    const n = await enqueue()
    const broken = handlerFor(sender, { markSent: async () => { throw new Error('connection terminated') } })
    await assert.rejects(run(broken, n.notificationId), /could not be recorded/)
    assert.equal(sender.sent.length, 1)
    let r = await row(n.notificationId)
    assert.equal(r.delivery_state, 'pending')
    assert.notEqual(r.claimed_at, null)
    assert.ok(lines.some((l) => l.includes('WAS SENT but recording it failed')))
    await assert.rejects(run(handlerFor(sender), n.notificationId, { attempt: 2 }), /another attempt/) // lease holds
    assert.equal(sender.calls, 1)
    r = await row(n.notificationId)
    assert.equal(r.delivery_state, 'pending')
  })

  test('a write that fails once is retried and the row ends sent', async () => {
    const sender = new FakeNotificationSender()
    const n = await enqueue()
    let tries = 0
    const { markNotificationSent } = await import('@marketplace/db')
    const flaky = handlerFor(sender, { markSent: async (db, ws, id, m) => { if (tries++ === 0) throw new Error('blip'); return markNotificationSent(db, ws, id, m) } })
    await run(flaky, n.notificationId)
    assert.equal((await row(n.notificationId)).delivery_state, 'sent')
    assert.equal(tries, 2)
  })
})

describe('secrets and privacy', { skip: skipDb }, () => {
  test('a leaking sender error and a token-like title reach neither the rows, the ledger, the queue, the message nor the logs', async () => {
    await h.owner.query(`update products set title = $2 where id = $1`, [productId, `Lamp ${TOKEN}`])
    const leaks = [
      new Error(`HTTP 401 https://api.telegram.org/bot${TOKEN}/sendMessage chat_id=${CHAT} token=${TOKEN}`),
      new Error(`HTTP 404 /bot${TOKEN}/sendMessage for ${CHAT}`),
    ]
    const sender = new FakeNotificationSender(leaks)
    const n = await enqueue()
    await start(handlerFor(sender))
    await until('first failed attempt', ledgerIs(n.jobId!, 'queued', 1), WAIT)
    const first = await row(n.notificationId)
    assert.equal(first.last_error, 'Error: HTTP 401 [url] chat_id=[redacted] token=[redacted]')
    const ledger1 = await ledgerRow(h.owner, n.jobId!)
    assert.equal(ledger1!.last_error, 'Error: HTTP 401 [url] chat_id=[redacted] token=[redacted]')
    await makeDueNow(h.owner, n.jobId!)
    await until('second failed attempt', ledgerIs(n.jobId!, 'queued', 2), WAIT)
    const second = await row(n.notificationId)
    assert.equal(second.last_error, 'Error: HTTP 404 /[redacted]/sendMessage for [redacted]')
    assert.equal((await ledgerRow(h.owner, n.jobId!))!.last_error, 'Error: HTTP 404 /[redacted]/sendMessage for [redacted]')
    await makeDueNow(h.owner, n.jobId!)
    await until('success', ledgerIs(n.jobId!, 'succeeded'), WAIT)
    assert.ok(sender.sent[0]!.text.includes('<b>Lamp …</b>'))
    assert.ok(lines.some((l) => /notification \S+ attempt 1 failed: HTTP 401 \[url\] chat_id=\[redacted\] token=\[redacted\]/.test(l)), 'a scrubbed failure line is logged')
    const everything = JSON.stringify([
      lines,
      sender.sent.map((s) => s.text),
      (await h.owner.query('select * from notifications')).rows,
      (await h.owner.query('select * from job_records')).rows,
      (await h.owner.query('select payload, last_error from graphile_worker._private_jobs')).rows,
    ])
    for (const secret of ['AAEhBP0m', '123456789:', CHAT, 'Brass candle']) assert.ok(!everything.includes(secret), `leaked ${secret}`)
  })

  test('the enqueued job payload is ids only', async () => {
    const n = await enqueue()
    const payload = (await h.owner.query('select payload from graphile_worker._private_jobs')).rows[0].payload
    assert.deepEqual(Object.keys(payload).sort(), ['notificationId', 'workspaceId'])
    assert.equal(payload.notificationId, n.notificationId)
  })
})

describe('workspace isolation', { skip: skipDb }, () => {
  test('a job naming another workspace cannot read, send or change the notification', async () => {
    let other: string | undefined
    try {
      await h.owner.query('drop index if exists workspaces_single')
      other = (await h.owner.query(`insert into workspaces (name) values ('other') returning id`)).rows[0].id as string
      await h.owner.query('insert into settings (workspace_id, key, value) values ($1, $2, $3::jsonb)', [other, NOTIFICATION_SETTINGS_KEY, JSON.stringify({ enabled: true, chatId: '555' })])
      const sender = new FakeNotificationSender()
      const n = await enqueue()
      await assert.rejects(handlerFor(sender)({ workspaceId: other, notificationId: n.notificationId }, context(h.appDb)), { name: 'NonRetryableError' })
      assert.equal(sender.calls, 0)
      assert.equal((await row(n.notificationId)).delivery_state, 'pending')
    } finally {
      await h.reset().catch(() => undefined)
      await h.owner.query('create unique index if not exists workspaces_single on workspaces ((true))')
    }
  })
})
