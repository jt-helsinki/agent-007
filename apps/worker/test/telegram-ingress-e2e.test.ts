// Telegram ingress end to end through the REAL worker (task C01): the LOCAL fake Bot API delivers an update; the real poller persists it;
// the real Graphile loop creates the product; the REAL file client downloads from the fake file endpoint; the image is derived; the REAL
// sender posts the product_received message to the fake sendMessage endpoint. No real network and no real token anywhere.
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, afterEach, before, beforeEach, describe, test } from 'node:test'
import { NOTIFICATION_SETTINGS_KEY, TELEGRAM_OFFSET_KEY } from '@marketplace/db'
import { readSettings } from '../src/config.ts'
import { startWorker, type RunningWorker } from '../src/worker.ts'
import { FAKE_TOKEN, FakeBotApi } from '../test-support/fake-bot-api.ts'
import { appUrl, newWorkspace, openPools, prepare, skipDb, until, type Handles } from '../test-support/helpers.ts'
import { imageRows, jobsOf, makePng, makeServices, type Harness } from '../test-support/media.ts'

const OWNER = 7100200300 // a canary: it must not appear in any log line or stored error
const BASE = 'https://shop.example.test'
let h: Handles
let fake: FakeBotApi
let dir: string
let env: Harness
let running: RunningWorker | undefined
let lines: string[] = []

before(async () => {
  fake = await FakeBotApi.start()
  if (skipDb) return
  await prepare()
  h = openPools()
})
after(async () => {
  await fake.close()
  await h?.close()
})
beforeEach(async () => {
  if (skipDb) return
  await h.reset()
  await newWorkspace(h.owner)
  await h.owner.query(`insert into settings (workspace_id, key, value) select id, 'telegram.capture', '{"quietMs": 1000}'::jsonb from workspaces`)
  dir = mkdtempSync(join(tmpdir(), 'tg-ingress-'))
  env = makeServices(join(dir, 'storage'))
  for (const arr of [fake.updates, fake.sent, fake.getUpdatesRequests, fake.calls]) arr.length = 0
  fake.files.clear()
  fake.script.clear()
  fake.downloadHits = 0
  fake.holdCapMs = 150
  lines = []
})
afterEach(async () => {
  await running?.stop()
  running = undefined
  rmSync(dir, { recursive: true, force: true })
})

const start = async (extra: Record<string, string> = {}) => {
  process.env.APP_URL = BASE
  const settings = readSettings({
    DATABASE_URL: appUrl as string, HEARTBEAT_FILE: join(dir, 'hb'), WORKER_POLL_INTERVAL_MS: '100', WORKER_CONCURRENCY: '2', WORKER_SHUTDOWN_TIMEOUT_MS: '3000', WORKER_LOCK_WAIT_MS: '0',
    TELEGRAM_BOT_TOKEN: FAKE_TOKEN, TELEGRAM_ALLOWED_USER_IDS: String(OWNER), TELEGRAM_MODE: 'polling', TELEGRAM_API_BASE: fake.url, ...extra,
  })
  // the REAL Telegram file client and sender come from the settings: only storage and derivation are given
  const { telegramFiles: _unused, ...services } = env.services
  running = await startWorker({ settings, version: 'test', services, log: (line) => lines.push(line), telegramTuning: { poller: { longPollSeconds: 1, minEmptyPollMs: 20 } } })
}
const photo = (updateId: number, seed: number, caption: string | undefined, extra: Record<string, unknown> = {}) => {
  fake.addFile(`leak-canary-file-${seed}`, { path: `photos/leak-canary-path-${seed}.png`, bytes: makePng(24, 16, seed) })
  return FakeBotApi.message(updateId, OWNER, { photo: [{ file_id: `leak-canary-file-${seed}`, file_unique_id: `U${seed}`, width: 24, height: 16, file_size: 2000 }], ...(caption ? { caption } : {}) }, extra)
}
const products = async () => (await h.owner.query('select id, status, original_title from products')).rows as Array<{ id: string; status: string; original_title: string }>
const ready = (n: number) => async () => {
  const [p] = await products()
  return p && (await imageRows(h.owner, p.id)).filter((i) => i.upload_state === 'uploaded' && i.variants.length > 0).length === n ? p : undefined
}

describe('Telegram ingress through the real worker', { skip: skipDb }, () => {
  test('a captioned photo from the owner becomes a draft product with a derived image and a product_received message sent via the Bot API', async () => {
    await start()
    fake.push(photo(100, 1, 'Brass candle holder\nPrice: 12.50'))
    const product = await until('the product with a derived image', ready(1), 40_000)
    await until('the notification to reach sendMessage', async () => (fake.sent.length >= 1 ? true : undefined))
    assert.equal(product.status, 'UNLISTED')
    assert.equal(product.original_title, 'Brass candle holder')
    assert.equal(fake.downloadHits, 1, 'the file came from the fake file endpoint')
    // notifications.telegram was seeded from the first accepted message's chat, and the message went to that chat
    assert.deepEqual((await h.owner.query(`select value from settings where key = $1`, [NOTIFICATION_SETTINGS_KEY])).rows[0].value, { enabled: true, chatId: String(OWNER) })
    assert.equal(fake.sent[0]!.chat_id, OWNER)
    assert.equal(fake.sent[0]!.parse_mode, 'HTML')
    assert.match(String(fake.sent[0]!.text), /^Product received: <b>Brass candle holder<\/b>/)
    assert.ok(String(fake.sent[0]!.text).includes(`${BASE}/products/${product.id}`))
    await new Promise((r) => setTimeout(r, 500))
    assert.equal(fake.sent.length, 1)
    for (const task of ['telegram.finalise_submission', 'media.download_file', 'media.derive_image', 'notifications.send']) {
      const rows = await jobsOf(h.owner, task)
      assert.ok(rows.length >= 1 && rows.every((r) => r.status === 'succeeded'), task)
    }
    assert.equal((await h.owner.query(`select value from settings where key = $1`, [TELEGRAM_OFFSET_KEY])).rows[0].value.next, 101)
    // nothing secret in the logs
    const log = lines.join('\n')
    assert.ok(lines.some((l) => l.includes('telegram poller started')) && lines.some((l) => l.includes('notifications.telegram created')), 'the expected fixed-code lines exist')
    for (const secret of [FAKE_TOKEN, FAKE_TOKEN.split(':')[1]!, 'leak-canary-file', 'leak-canary-path', 'Brass candle holder', String(OWNER)]) assert.ok(!log.includes(secret), `log leaks ${secret}`)
    const errors = (await h.owner.query(`select last_error from telegram_files union all select last_error from notifications union all select last_error from job_records`)).rows.map((r) => String(r.last_error ?? ''))
    for (const e of errors) assert.ok(!e.includes(FAKE_TOKEN.split(':')[1]!) && !e.includes('leak-canary') && !e.includes(String(OWNER)), 'a stored error leaks')
  })

  test('C07: /new Title, three single photos taken one by one and /done give ONE product with three derived images (fixed replies, nothing logged)', async () => {
    await start()
    fake.push(FakeBotApi.message(300, OWNER, { text: '/new Brass candle holder' }))
    await until('the open reply', async () => (fake.sent.length >= 1 ? true : undefined))
    assert.match(String(fake.sent[0]!.text), /New product started/)
    fake.push(photo(301, 11, undefined), photo(302, 12, undefined), photo(303, 13, undefined))
    await until('all three photos stored', async () => ((await h.owner.query('select count(*)::int as n from telegram_files')).rows[0].n === 3 ? true : undefined))
    await new Promise((r) => setTimeout(r, 6000)) // past the 4 s lone-photo window: a session must NOT have created anything
    assert.equal((await products()).length, 0)
    fake.push(FakeBotApi.message(304, OWNER, { text: '/done' }))
    const product = await until('one product with three derived images', ready(3), 40_000)
    assert.equal(product.original_title, 'Brass candle holder')
    assert.equal((await products()).length, 1)
    assert.equal((await h.owner.query('select count(*)::int as n from telegram_submissions')).rows[0].n, 1)
    await until('the product_received message', async () => (fake.sent.some((m) => /Product received/.test(String(m.text))) ? true : undefined))
    const log = lines.join('\n')
    for (const secret of [FAKE_TOKEN, 'Brass candle holder', String(OWNER), 'leak-canary']) assert.ok(!log.includes(secret), `log leaks ${secret}`)
  })

  test('an unauthorised sender, a group and a stranger produce nothing: no product, no download, no reply', async () => {
    await start()
    fake.push(
      FakeBotApi.message(200, 999, { photo: [{ file_id: 'FID-X', width: 5, height: 5 }], caption: 'Stolen' }),
      FakeBotApi.message(201, OWNER, { photo: [{ file_id: 'FID-X', width: 5, height: 5 }], caption: 'Group' }, { chat: { id: -100555, type: 'supergroup' } }),
      FakeBotApi.message(202, 999, { text: '/help' }),
    )
    await until('the offset moved past them', async () => (((await h.owner.query(`select value from settings where key = $1`, [TELEGRAM_OFFSET_KEY])).rows[0]?.value?.next ?? 0) >= 203 ? true : undefined))
    await new Promise((r) => setTimeout(r, 1500))
    assert.equal((await products()).length, 0)
    assert.equal((await h.owner.query('select count(*)::int as n from telegram_messages')).rows[0].n, 0)
    assert.equal(fake.downloadHits, 0)
    assert.equal(fake.sent.length, 0)
    assert.equal(fake.calls.filter((c) => c.method === 'getFile').length, 0)
  })

  test('a long poll in flight does not hold up shutdown: a clean stop well inside the bound', async () => {
    fake.holdCapMs = 30_000
    await start()
    await until('a long poll is open', async () => (fake.openLongPolls === 1 ? true : undefined))
    const began = Date.now()
    const result = await running!.stop()
    running = undefined
    assert.equal(result.clean, true)
    assert.ok(Date.now() - began < 3000, `stopped in ${Date.now() - began} ms`)
  })

  test('without a token the worker polls nothing and keeps the unconfigured behaviour', async () => {
    const settings = readSettings({ DATABASE_URL: appUrl as string, HEARTBEAT_FILE: join(dir, 'hb'), WORKER_POLL_INTERVAL_MS: '100', WORKER_SHUTDOWN_TIMEOUT_MS: '3000', WORKER_LOCK_WAIT_MS: '0' })
    assert.equal(settings.telegram, undefined)
    running = await startWorker({ settings, version: 'test', services: env.services, log: (line) => lines.push(line) })
    await new Promise((r) => setTimeout(r, 600))
    assert.equal(fake.calls.length, 0)
    assert.ok(!lines.some((l) => l.includes('telegram poller')))
  })
})
