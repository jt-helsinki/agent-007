// End to end through the REAL run loop (Graphile Worker on PostgreSQL, app role): Telegram intake -> completion timer -> product ->
// downloads (real FilesystemStorage in a temp dir, fake Telegram file client) -> derivation (real, small fixtures) -> notification (fake
// sender). Nothing is registered by the test except the fakes: the intake-to-queue wiring is the production default.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, afterEach, before, beforeEach, describe, test } from 'node:test'
import { enqueueJob, NOTIFICATION_SETTINGS_KEY, recordIncomingMessage, type IncomingMessage } from '@marketplace/db'
import { readSettings } from '../src/config.ts'
import { createNotificationsSend } from '../src/notifications/send.ts'
import { handlers } from '../src/tasks/index.ts'
import { startWorker, type RunningWorker } from '../src/worker.ts'
import { FakeNotificationSender } from '../test-support/fake-sender.ts'
import { appUrl, newWorkspace, openPools, prepare, skipDb, until, type Handles } from '../test-support/helpers.ts'
import { imageRows, jobsOf, makePng, makeServices, type Harness } from '../test-support/media.ts'

const CHAT = 987654321n
const BASE = 'https://shop.example.test'
const SECRET = 'FILEID-SECRET'
let h: Handles
let workspaceId: string
let dir: string
let env: Harness
let sender: FakeNotificationSender
let running: RunningWorker | undefined
let lines: string[] = []
let update = 1n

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
  workspaceId = await newWorkspace(h.owner)
  dir = mkdtempSync(join(tmpdir(), 'tg-e2e-'))
  env = makeServices(join(dir, 'storage'))
  sender = new FakeNotificationSender()
  lines = []
  update = 1n
  await h.owner.query(`insert into settings (workspace_id, key, value) values ($1, $2, $3::jsonb)`, [workspaceId, NOTIFICATION_SETTINGS_KEY, JSON.stringify({ enabled: true, chatId: String(CHAT) })])
  await h.owner.query(`insert into settings (workspace_id, key, value) values ($1, 'telegram.capture', $2::jsonb)`, [workspaceId, JSON.stringify({ quietMs: 1000 })])
})
afterEach(async () => {
  await running?.stop()
  running = undefined
  rmSync(dir, { recursive: true, force: true })
})

const start = async () => {
  const settings = readSettings({ DATABASE_URL: appUrl as string, HEARTBEAT_FILE: join(dir, 'hb'), WORKER_POLL_INTERVAL_MS: '100', WORKER_CONCURRENCY: '2', WORKER_SHUTDOWN_TIMEOUT_MS: '3000', WORKER_LOCK_WAIT_MS: '0' })
  running = await startWorker({
    settings, version: 'test', services: env.services, log: (line) => lines.push(line),
    handlers: { ...handlers, 'notifications.send': createNotificationsSend({ sender, appUrl: () => BASE, writeRetryMs: 0 }) },
  })
}
const msg = (messageId: number, over: Partial<Omit<IncomingMessage, 'workspaceId'>> = {}): IncomingMessage => ({
  workspaceId, updateId: update++, chatId: CHAT, senderId: 7n, messageId: BigInt(messageId), ...over,
})
const incoming = (m: IncomingMessage) => recordIncomingMessage(h.appDb, m)
const addPhoto = (seed: number) => {
  const fileId = `${SECRET}-${seed}`
  env.fake.add(fileId, makePng(24, 16, seed))
  return [{ fileId, fileUniqueId: `u${seed}` }]
}
const products = async () => (await h.owner.query('select id, status, review_status, original_title, version from products')).rows as Array<{ id: string; status: string; review_status: string; original_title: string; version: number }>
const notifications = async (kind?: string) =>
  (await h.owner.query(`select kind, delivery_state, dedup_key, external_message_id, params from notifications ${kind ? `where kind = '${kind}'` : ''} order by created_at`)).rows as Array<{ kind: string; delivery_state: string; dedup_key: string; external_message_id: string | null; params: unknown }>
const productsReady = (n: number) => async () => {
  const [p] = await products()
  return p && (await imageRows(h.owner, p.id)).filter((i) => i.upload_state === 'uploaded' && i.variants.length > 0).length === n ? p : undefined
}
const sentCount = (n: number) => async () => (sender.sent.length >= n ? true : undefined)
const originals = async () => (await env.storage.list()).filter((e) => e.key.startsWith('originals/'))
const noSecrets = async () => {
  assert.ok(!lines.join('\n').includes(SECRET), 'a Telegram file id reached the logs')
  assert.ok(!lines.join('\n').includes(String(CHAT)), 'a chat id reached the logs')
  // the free-text error columns carry fixed codes only: no file id, chat id or caption fragment
  const errors = (await h.owner.query(`select last_error from telegram_files union all select last_error from notifications union all select last_error from job_records`)).rows.map((r) => String(r.last_error ?? ''))
  for (const e of errors) assert.ok(!e.includes('FILEID') && !e.includes(String(CHAT)) && !/caption/i.test(e), `last_error leaks: ${e}`)
}
/** Waits until no job is queued or running, then a moment more, so "nothing was sent" is asserted after the system settled. */
const settle = async () => {
  await until('all jobs finished', async () => (await h.owner.query(`select count(*)::int as n from job_records where status in ('queued', 'running') and job_type not in ('storage.sweep_tmp', 'storage.delete_orphans', 'reports.sweep_exports', 'reports.run_schedules')`)).rows[0].n === 0 || undefined, 40_000)
  await new Promise((r) => setTimeout(r, 800))
}

describe('Telegram intake to notification, through the real worker', { skip: skipDb }, () => {
  test('a single photo with a caption becomes an UNLISTED draft with a derived image and ONE product_received message', async () => {
    await start()
    const outcome = await incoming(msg(1, { caption: 'Brass candle holder', files: addPhoto(1) }))
    assert.equal(outcome.outcome, 'recorded')
    const product = await until('the product to be created and its image derived', productsReady(1), 40_000)
    await until('the notification to be sent', sentCount(1))
    assert.equal(product.status, 'UNLISTED')
    assert.equal(product.original_title, 'Brass candle holder')
    const [image] = await imageRows(h.owner, product.id)
    assert.equal(image!.upload_state, 'uploaded')
    assert.ok(image!.variants.length > 0)
    assert.equal((await originals()).length, 1)
    // the ledger shows the chain, each step once and succeeded
    for (const task of ['telegram.finalise_submission', 'media.download_file', 'media.derive_image', 'notifications.send']) {
      const rows = await jobsOf(h.owner, task)
      assert.ok(rows.length >= 1 && rows.every((r) => r.status === 'succeeded'), `${task}: ${JSON.stringify(rows)}`)
    }
    assert.equal((await jobsOf(h.owner, 'media.download_file')).length, 1)
    // exactly one message, rendered with the product, the photo count and the review link
    await new Promise((r) => setTimeout(r, 600))
    assert.equal(sender.sent.length, 1)
    assert.match(sender.sent[0]!.text, /^Product received: <b>Brass candle holder<\/b> \(.+\), 1 photo\./)
    assert.ok(sender.sent[0]!.text.includes(`Review: ${BASE}/products/${product.id}`))
    const [n] = await notifications()
    assert.deepEqual({ kind: n!.kind, state: n!.delivery_state, key: n!.dedup_key }, { kind: 'product_received', state: 'sent', key: `product_received:${product.id}` })
    await noSecrets()
  })

  test('an album of 3 parts arriving out of order with one duplicate: one product, three images, one message', async () => {
    await start()
    const parts = [msg(13, { mediaGroupId: 'alb', files: addPhoto(3) }), msg(11, { mediaGroupId: 'alb', files: addPhoto(1) }), msg(12, { mediaGroupId: 'alb', caption: 'Vase set', files: addPhoto(2) })]
    for (const m of parts) await incoming(m)
    const duplicate = await incoming(parts[1]!) // Telegram redelivers an update
    assert.equal(duplicate.outcome, 'duplicate')
    const product = await until('three derived images', productsReady(3), 40_000)
    await until('the notification to be sent', sentCount(1))
    assert.equal((await products()).length, 1)
    assert.equal(product.original_title, 'Vase set')
    assert.equal((await jobsOf(h.owner, 'media.download_file')).length, 3)
    assert.equal((await originals()).length, 3)
    await new Promise((r) => setTimeout(r, 600))
    assert.equal(sender.sent.length, 1)
    assert.match(sender.sent[0]!.text, /, 3 photos\./)
    await noSecrets()
  })

  test('a late part after finalisation: attached to a draft; held back with a needs-confirmation message for an approved product', async () => {
    await start()
    await incoming(msg(21, { mediaGroupId: 'late', caption: 'Lamp', files: addPhoto(1) }))
    const product = await until('the product with one image', productsReady(1), 40_000)
    await until('the received message', sentCount(1))

    // draft: the late part is attached and derived; no second "received"
    const attached = await incoming(msg(22, { mediaGroupId: 'late', files: addPhoto(2) }))
    assert.equal(attached.outcome, 'late_attached')
    await until('the second image', productsReady(2), 40_000)
    assert.equal((await products()).length, 1)

    // approved: held back, the seller is asked
    await h.owner.query(`update products set review_status = 'approved' where id = $1`, [product.id])
    const held = await incoming(msg(23, { mediaGroupId: 'late', files: addPhoto(3) }))
    assert.equal(held.outcome, 'late_needs_confirmation')
    await until('the needs-confirmation message', sentCount(2))
    const [file] = (await h.owner.query(`select f.download_state, f.last_error, f.product_image_id from telegram_files f join telegram_messages m on m.id = f.message_id where m.message_id = 23`)).rows
    assert.deepEqual({ ...file }, { download_state: 'failed', last_error: 'late_needs_confirmation', product_image_id: null })
    assert.equal((await imageRows(h.owner, product.id)).length, 2)
    assert.match(sender.sent[1]!.text, /^A photo or video arrived for <b>Lamp<\/b>.*not added automatically.*product page in the app/)
    assert.equal((await notifications('late_needs_confirmation')).length, 1)
    assert.equal((await notifications('product_received')).length, 1)
    assert.equal((await jobsOf(h.owner, 'media.download_file')).length, 2) // the held-back file never had a job
    await noSecrets()
  })

  test('an /add session whose product is approved before it closes: the files are held back and the seller is told, nothing is dropped silently', async () => {
    const [{ id: productId }] = (await h.owner.query(`insert into products (workspace_id, sku, original_title, currency) values ($1, 'P-9', 'Chair', 'EUR') returning id`, [workspaceId])).rows
    await start()
    const started = await incoming(msg(30, { text: '/add P-9' }))
    assert.equal(started.outcome, 'command')
    await incoming(msg(31, { files: addPhoto(1) }))
    await h.owner.query(`update products set review_status = 'approved' where id = $1`, [productId])
    await incoming(msg(32, { text: '/done' }))
    await until('the needs-confirmation message', sentCount(1), 40_000)
    const files = (await h.owner.query(`select download_state, last_error, product_image_id from telegram_files`)).rows
    assert.deepEqual(files.map((f) => ({ ...f })), [{ download_state: 'failed', last_error: 'late_needs_confirmation', product_image_id: null }])
    assert.equal((await imageRows(h.owner, productId)).length, 0)
    assert.match(sender.sent[0]!.text, /^A photo or video arrived for <b>Chair<\/b>/)
    await noSecrets()
  })

  test('the same /add session on a draft product attaches and derives', async () => {
    const [{ id: productId }] = (await h.owner.query(`insert into products (workspace_id, sku, original_title, currency) values ($1, 'P-8', 'Table', 'EUR') returning id`, [workspaceId])).rows
    await start()
    await incoming(msg(40, { text: '/add P-8' }))
    await incoming(msg(41, { files: addPhoto(1) }))
    await incoming(msg(42, { text: '/done' }))
    await until('the derived image', async () => (await imageRows(h.owner, productId)).filter((i) => i.upload_state === 'uploaded').length === 1 || undefined, 40_000)
    await settle()
    assert.equal(sender.sent.length, 0)
    await noSecrets()
  })

  test('an /add session of 3 held-back files for an ARCHIVED product (closed after /add): one message, files failed as product_closed', async () => {
    const [{ id: productId }] = (await h.owner.query(`insert into products (workspace_id, sku, original_title, currency) values ($1, 'P-5', 'Shelf', 'EUR') returning id`, [workspaceId])).rows
    await start()
    await incoming(msg(50, { text: '/add P-5' }))
    for (const i of [51, 52, 53]) await incoming(msg(i, { files: addPhoto(i) }))
    await h.owner.query(`update products set archived_at = now() where id = $1`, [productId])
    await incoming(msg(54, { text: '/done' }))
    await until('the message', sentCount(1), 40_000)
    await settle()
    assert.equal(sender.sent.length, 1)
    const files = (await h.owner.query(`select download_state, last_error from telegram_files`)).rows
    assert.deepEqual(files.map((f) => ({ ...f })), [1, 2, 3].map(() => ({ download_state: 'failed', last_error: 'product_closed' })))
    assert.equal((await notifications('late_needs_confirmation')).length, 1)
    await noSecrets()
  })

  test('needs_title: no title, one message, a text reply gives the title and the product follows (the title request is not repeated)', async () => {
    await start()
    await incoming(msg(60, { files: addPhoto(1) }))
    await until('the title request', sentCount(1), 40_000)
    assert.match(sender.sent[0]!.text, /no title yet/)
    assert.equal((await products()).length, 0)
    await incoming(msg(61, { text: 'Oak side table' }))
    const product = await until('the product with its image', productsReady(1), 40_000)
    assert.equal(product.original_title, 'Oak side table')
    await until('the received message', sentCount(2))
    await settle()
    assert.equal(sender.sent.length, 2)
    assert.match(sender.sent[1]!.text, /^Product received: <b>Oak side table<\/b>/)
    assert.equal((await notifications('needs_title')).length, 1)
    await noSecrets()
  })

  test('redelivered notifications.send and media.download_file jobs change nothing (no second message, image or download)', async () => {
    await start()
    await incoming(msg(70, { caption: 'Mirror', files: addPhoto(1) }))
    const product = await until('the product with its image', productsReady(1), 40_000)
    await until('the message', sentCount(1))
    await settle()
    const [n] = (await h.owner.query(`select id from notifications`)).rows
    const [f] = (await h.owner.query(`select id from telegram_files`)).rows
    const callsBefore = env.fake.calls
    await h.appDb.transaction(async (tx) => {
      await enqueueJob(tx, { workspaceId, task: 'notifications.send', payload: { workspaceId, notificationId: n.id as string } })
      await enqueueJob(tx, { workspaceId, task: 'media.download_file', payload: { workspaceId, fileRowId: f.id as string } })
    })
    await until('the redelivered jobs ran', async () => (await h.owner.query(`select count(*)::int as n from job_records where status in ('queued', 'running') and job_type not in ('storage.sweep_tmp', 'storage.delete_orphans', 'reports.sweep_exports', 'reports.run_schedules')`)).rows[0].n === 0 || undefined, 40_000)
    await settle()
    assert.equal(sender.sent.length, 1)
    assert.equal(env.fake.calls, callsBefore, 'no second download')
    assert.equal((await imageRows(h.owner, product.id)).length, 1)
    assert.equal((await originals()).length, 1)
    assert.equal((await jobsOf(h.owner, 'notifications.send')).length, 2)
    await noSecrets()
  })
})
