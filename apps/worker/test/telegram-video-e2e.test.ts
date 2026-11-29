// Telegram VIDEO ingress end to end through the REAL worker (task C09, decision #98; scaffolding of telegram-ingress-e2e.test.ts)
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
import { imageRows, jobsOf, makePng, makeServices, makeVideo, type Harness } from '../test-support/media.ts'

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


const MB20 = 20 * 1024 * 1024
const video = (updateId: number, seed: number, caption: string | undefined, extra: Record<string, unknown> = {}, over: { size?: number; mime?: string | null; bytes?: Buffer } = {}) => {
  const bytes = over.bytes ?? makeVideo('mp4', 1500, seed)
  fake.addVideo(`leak-canary-file-${seed}`, bytes)
  return FakeBotApi.videoMessage(updateId, OWNER, { fileId: `leak-canary-file-${seed}`, size: over.size ?? bytes.length, mime: over.mime }, caption ? { caption } : {}, extra)
}
const imageKinds = async (productId: string) => (await imageRows(h.owner, productId)).map((i) => [i.media_kind, i.upload_state, i.variants.length] as const)

describe('Telegram video ingress through the real worker', { skip: skipDb }, () => {
  test('a captioned video becomes a draft product with a READY video, no derive job, and a "1 video" product_received message', async () => {
    await start()
    fake.push(video(100, 1, 'Brass candle holder\nPrice: 12.50'))
    const product = await until('the product with a stored video', async () => {
      const [p] = await products()
      return p && (await imageRows(h.owner, p.id)).length === 1 ? p : undefined
    }, 40_000)
    await until('the notification to reach sendMessage', async () => (fake.sent.length >= 1 ? true : undefined))
    assert.equal(product.original_title, 'Brass candle holder')
    assert.deepEqual(await imageKinds(product.id), [['video', 'uploaded', 0]])
    assert.match(String(fake.sent[0]!.text), /^Product received: <b>Brass candle holder<\/b> \(P-\d+\), 1 video\./)
    assert.deepEqual(await jobsOf(h.owner, 'media.derive_image'), [], 'no derive job for a video')
    const log = lines.join('\n')
    for (const secret of [FAKE_TOKEN, FAKE_TOKEN.split(':')[1]!, 'leak-canary-file', 'leak-canary-path', 'Brass candle holder', String(OWNER)]) assert.ok(!log.includes(secret), `log leaks ${secret}`)
  })

  test('an album of two photos and one video is ONE product; the notification says "2 photos and 1 video"; photos are derived, the video is not', async () => {
    await start()
    const group = { media_group_id: 'album-1' }
    fake.push(photo(200, 21, 'Mixed lot', group), video(201, 22, undefined, group), photo(202, 23, undefined, group))
    const product = await until('three stored items', async () => {
      const [p] = await products()
      const rows = p ? await imageRows(h.owner, p.id) : []
      return p && rows.length === 3 && rows.filter((r) => r.media_kind === 'image').every((r) => r.upload_state === 'uploaded' && r.variants.length > 0) ? p : undefined
    }, 40_000)
    assert.equal((await products()).length, 1)
    assert.deepEqual((await imageRows(h.owner, product.id)).map((r) => r.media_kind).sort(), ['image', 'image', 'video'])
    assert.equal((await jobsOf(h.owner, 'media.derive_image')).length, 2, 'derivation only for the two photos')
    await until('the product_received message', async () => (fake.sent.some((m) => /Product received/.test(String(m.text))) ? true : undefined))
    assert.match(String(fake.sent.find((m) => /Product received/.test(String(m.text)))!.text), /2 photos and 1 video\./)
  })

  test('/new Title with a video, then /done: one product holding the video (a session accepts video parts)', async () => {
    await start()
    fake.push(FakeBotApi.message(300, OWNER, { text: '/new Walnut shelf' }))
    await until('the open reply', async () => (fake.sent.length >= 1 ? true : undefined))
    fake.push(video(301, 31, undefined))
    await until('the video is recorded', async () => ((await h.owner.query("select count(*)::int as n from telegram_files where media_kind = 'video'")).rows[0].n === 1 ? true : undefined))
    assert.equal((await products()).length, 0)
    fake.push(FakeBotApi.message(302, OWNER, { text: '/done' }))
    const product = await until('the product with its video', async () => {
      const [p] = await products()
      return p && (await imageRows(h.owner, p.id)).length === 1 ? p : undefined
    }, 40_000)
    assert.equal(product.original_title, 'Walnut shelf')
    assert.deepEqual(await imageKinds(product.id), [['video', 'uploaded', 0]])
  })

  test('a video over 20 MiB as declared by Telegram: the owner gets a fixed "larger than 20 MB" reply, nothing is stored, downloaded or created', async () => {
    await start()
    fake.push(video(400, 41, 'Too big', {}, { size: MB20 + 1, bytes: makeVideo('mp4', 1500, 41) }))
    await until('the notice', async () => (fake.sent.length >= 1 ? true : undefined))
    assert.match(String(fake.sent[0]!.text), /larger than 20 MB/)
    await new Promise((r) => setTimeout(r, 800))
    assert.equal((await products()).length, 0)
    assert.equal((await h.owner.query('select count(*)::int as n from telegram_files')).rows[0].n, 0)
    assert.equal(fake.downloadHits, 0)
    assert.equal(fake.sent.length, 1)
    const ring = (await h.owner.query(`select value from settings where key like 'telegram.skipped%' or key like 'telegram.%ring%'`)).rows.map((r) => JSON.stringify(r.value)).join('')
    assert.ok(!ring.includes('leak-canary') && !ring.includes('Too big'))
  })

  test('another video type (mkv announced) gets the fixed notice and an animation / round video is ignored with the fixed content notice', async () => {
    await start()
    fake.push(FakeBotApi.videoMessage(500, OWNER, { fileId: 'leak-canary-file-51', mime: 'video/x-matroska', size: 100 }))
    await until('the unsupported video notice', async () => (fake.sent.length >= 1 ? true : undefined))
    assert.match(String(fake.sent[0]!.text), /MP4, MOV or WebM/)
    fake.push(FakeBotApi.message(501, OWNER, { video_note: { file_id: 'leak-canary-file-52', length: 240, duration: 3 } }))
    await new Promise((r) => setTimeout(r, 1500)) // the notice is rate limited per interval, so only check that nothing was created or downloaded
    assert.equal((await products()).length, 0)
    assert.equal(fake.downloadHits, 0)
  })

  test('a video whose BYTES are not a video (announced as mp4) is accepted at intake and then fails with a fixed code: product without media, no stored file', async () => {
    await start()
    fake.push(video(600, 61, 'Liar', {}, { bytes: Buffer.from('<html><script>alert(1)</script></html>') }))
    await until('the file to fail', async () => ((await h.owner.query("select last_error from telegram_files where download_state = 'failed'")).rows[0]?.last_error ? true : undefined), 40_000)
    assert.equal((await h.owner.query("select last_error from telegram_files")).rows[0].last_error, 'video_unsupported_type')
    const [p] = await products()
    assert.equal((await imageRows(h.owner, p!.id)).length, 0)
    assert.equal((await env.storage.list()).filter((e) => e.key.startsWith('originals/')).length, 0)
  })
})
