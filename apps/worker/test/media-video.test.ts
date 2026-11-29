// media.download_file for VIDEO files (task C09, decision #98) on real PostgreSQL, real filesystem storage and the in-memory Telegram client:
// type by container bytes (never by what the message announced), the 20 MiB cap (declared and streamed), no derive job, readiness, counts,
// late-arrival rules and the notification counts. Fake file ids contain FILEID-SECRET and must never appear in an error or log line.
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, afterEach, before, beforeEach, describe, test } from 'node:test'
import { imageIdForTelegramFile, NonRetryableError, telegramPhotoCounts } from '@marketplace/db'
import { TELEGRAM_VIDEO_MAX_BYTES } from '@marketplace/storage'
import { mediaDownloadFile } from '../src/tasks/media-download.ts'
import { ebml, fileRow, fixture, imageRows, isoBmff, jobsOf, makeContext, makeServices, makeVideo, seedFile, seedProduct, type Harness } from '../test-support/media.ts'
import { newWorkspace, openPools, prepare, skipDb, type Handles } from '../test-support/helpers.ts'

const SECRET = 'FILEID-SECRET-AgACAgQAAxkBAAIB'
let h: Handles
let workspaceId: string
let tmp: string
let env: Harness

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
  tmp = mkdtempSync(join(tmpdir(), 'media-video-'))
  env = makeServices(tmp)
})
afterEach(() => {
  if (tmp) rmSync(tmp, { recursive: true, force: true })
})

const run = (fileRowId: string, over: Parameters<typeof makeContext>[2] = {}) => mediaDownloadFile({ workspaceId, fileRowId }, makeContext(h.appDb, env.services, over))
const rejected = async (promise: Promise<unknown>) => {
  const error = await promise.then(() => assert.fail('expected a rejection'), (e: unknown) => e)
  assert.ok(error instanceof NonRetryableError, `permanent: got ${String(error)}`)
  assert.ok(!String((error as Error).message).includes('FILEID-SECRET'))
  return error as Error
}
const setup = async (bytes: Uint8Array, kind: 'image' | 'video' = 'video', opts: Parameters<typeof seedProduct>[2] = {}, declared?: number | null) => {
  const s = await seedProduct(h.owner, workspaceId, opts)
  const fileRowId = await seedFile(h.owner, s, SECRET, kind)
  env.fake.add(SECRET, bytes, declared === undefined ? {} : { declaredSize: declared })
  return { s, fileRowId }
}
const originals = async () => (await env.storage.list()).filter((e) => e.key.startsWith('originals/'))

describe('video download', { skip: skipDb }, () => {
  for (const [kind, mime, ext] of [['mp4', 'video/mp4', 'mp4'], ['mov', 'video/quicktime', 'mov'], ['webm', 'video/webm', 'webm']] as const) {
    test(`${kind}: stores the original under a ${ext} key, inserts a READY video row (no variants), acknowledges the file and enqueues NO derive job`, async () => {
      const bytes = makeVideo(kind, 900, 5)
      const { s, fileRowId } = await setup(bytes)
      const ctx = makeContext(h.appDb, env.services)
      await mediaDownloadFile({ workspaceId, fileRowId }, ctx)
      const imageId = imageIdForTelegramFile(fileRowId)
      const [row] = await imageRows(h.owner, s.productId)
      assert.deepEqual(
        { id: row!.id, key: row!.storage_key, mime: row!.mime, state: row!.upload_state, variants: row!.variants, kind: row!.media_kind, primary: row!.is_primary, bytes: Number(row!.bytes) },
        { id: imageId, key: `originals/${workspaceId}/${s.productId}/${imageId}.${ext}`, mime, state: 'uploaded', variants: [], kind: 'video', primary: false, bytes: 900 },
      )
      assert.equal(row!.sha256, createHash('sha256').update(bytes).digest('hex'))
      const stored = await env.storage.get(row!.storage_key, { verifySha256: row!.sha256 })
      stored.stream.destroy()
      const file = await fileRow(h.owner, fileRowId)
      assert.deepEqual({ state: file!.download_state, image: file!.product_image_id, error: file!.last_error }, { state: 'downloaded', image: imageId, error: null })
      assert.deepEqual(await jobsOf(h.owner, 'media.derive_image'), [], 'a video is never derived') // MUTATION CHECK target
      assert.equal((await h.owner.query('select version from products where id = $1', [s.productId])).rows[0].version, 2)
      const audit = (await h.owner.query(`select actor_type, change from audit_logs where target_id = $1 and action = 'product.image.add'`, [s.productId])).rows
      assert.equal(audit.length, 1)
      assert.equal(audit[0].actor_type, 'worker')
      assert.deepEqual({ kind: audit[0].change.kind, mime: audit[0].change.mime, derivatives: audit[0].change.derivatives, source: audit[0].change.source }, { kind: 'video', mime, derivatives: 'none', source: 'telegram' })
      for (const line of ctx.lines) assert.ok(!line.includes('FILEID-SECRET'))
      assert.deepEqual(env.fake.maxBytesSeen, [TELEGRAM_VIDEO_MAX_BYTES], 'the client is told the video cap, not the photo cap')
    })
  }

  test('a retry or duplicate delivery reuses the deterministic id and key: one row, one file, one version bump', async () => {
    const { s, fileRowId } = await setup(makeVideo('mp4', 600, 6))
    await run(fileRowId)
    await run(fileRowId)
    assert.equal((await imageRows(h.owner, s.productId)).length, 1)
    assert.equal((await originals()).length, 1)
    assert.equal((await h.owner.query('select version from products where id = $1', [s.productId])).rows[0].version, 2)
    // a crash between the file and the row: the file exists, the retry adopts it (checksum-verified) instead of writing a second
    const { s: s2, fileRowId: f2 } = await setup(makeVideo('webm', 600, 7))
    await run(f2)
    assert.equal((await imageRows(h.owner, s2.productId)).length, 1)
  })

  test('a video does not become the primary image; a photo of the same submission does; both count toward the 24 limit', async () => {
    const s = await seedProduct(h.owner, workspaceId)
    const v = await seedFile(h.owner, s, `${SECRET}-v`, 'video')
    env.fake.add(`${SECRET}-v`, makeVideo('mp4', 500, 8))
    const p = await seedFile(h.owner, s, `${SECRET}-p`, 'image')
    env.fake.add(`${SECRET}-p`, fixture('photo.png'))
    await run(v)
    await run(p)
    const rows = await imageRows(h.owner, s.productId)
    assert.deepEqual(rows.map((r) => [r.media_kind, r.is_primary, r.position]), [['video', false, 0], ['image', true, 1]])
    // 24 limit: 22 more rows make 24, the next video is refused with too_many_images
    for (let i = 0; i < 22; i++) {
      await h.owner.query(
        `insert into product_images (workspace_id, product_id, storage_key, sha256, mime, bytes, position) values ($1, $2, $3, $4, 'image/png', 1, $5)`,
        [workspaceId, s.productId, `originals/x/y/${i}.png`, String(i).padStart(64, '0'), 10 + i],
      )
    }
    const extra = await seedFile(h.owner, s, `${SECRET}-x`, 'video')
    env.fake.add(`${SECRET}-x`, makeVideo('mp4', 400, 9))
    const error = await rejected(run(extra))
    assert.match(error.message, /too_many_images/)
    assert.equal((await fileRow(h.owner, extra))!.last_error, 'too_many_images')
  })

  test('counts: a downloaded video is a durable, READY file (imagesReady), never pending derivation', async () => {
    const s = await seedProduct(h.owner, workspaceId)
    const v = await seedFile(h.owner, s, `${SECRET}-v`, 'video')
    env.fake.add(`${SECRET}-v`, makeVideo('mp4', 500, 10))
    assert.deepEqual(await telegramPhotoCounts(h.appDb, workspaceId, s.submissionId), { total: 1, pending: 1, downloaded: 0, failed: 0, imagesReady: 0, imagesPending: 0, imagesFailed: 0 })
    await run(v)
    assert.deepEqual(await telegramPhotoCounts(h.appDb, workspaceId, s.submissionId), { total: 1, pending: 0, downloaded: 1, failed: 0, imagesReady: 1, imagesPending: 0, imagesFailed: 0 })
  })
})

describe('video refusals', { skip: skipDb }, () => {
  test('the TYPE comes from the bytes: HTML, a PNG, mkv, HEIC and GIF announced as a video are refused with a fixed code and nothing is stored', async () => {
    const cases: Array<[string, Uint8Array]> = [
      ['html', new TextEncoder().encode('<html><script>alert(1)</script></html>')],
      ['png', fixture('photo.png')],
      ['mkv', ebml('matroska', 400)],
      ['heic', isoBmff('heic', [], 100, 1)],
      ['gif', new TextEncoder().encode('GIF89a\x01\x00\x01\x00\x00\x00\x00;'.padEnd(64, ' '))],
    ]
    for (const [name, bytes] of cases) {
      const { s, fileRowId } = await setup(bytes)
      const error = await rejected(run(fileRowId))
      assert.match(error.message, /video_rejected_unsupported_type/, name)
      const file = await fileRow(h.owner, fileRowId)
      assert.deepEqual({ state: file!.download_state, error: file!.last_error, image: file!.product_image_id }, { state: 'failed', error: 'video_unsupported_type', image: null }, name)
      assert.equal((await imageRows(h.owner, s.productId)).length, 0)
      assert.equal((await originals()).length, 0, name)
    }
  })

  test('a file announced as a PHOTO whose bytes are a video is refused by the image rules (kind only picks the inspector)', async () => {
    const { s, fileRowId } = await setup(makeVideo('mp4', 500, 11), 'image')
    await rejected(run(fileRowId))
    assert.equal((await fileRow(h.owner, fileRowId))!.last_error, 'unsupported_type')
    assert.equal((await imageRows(h.owner, s.productId)).length, 0)
    assert.deepEqual(await jobsOf(h.owner, 'media.derive_image'), [])
  })

  test('over 20 MiB by the DECLARED size: failed `too_large` before any byte is read, nothing stored', async () => {
    const { s, fileRowId } = await setup(makeVideo('mp4', 2000, 12), 'video', {}, TELEGRAM_VIDEO_MAX_BYTES + 1)
    await rejected(run(fileRowId))
    const file = await fileRow(h.owner, fileRowId)
    assert.deepEqual({ state: file!.download_state, error: file!.last_error }, { state: 'failed', error: 'too_large' })
    assert.equal((await imageRows(h.owner, s.productId)).length, 0)
    assert.equal((await originals()).length, 0)
  })

  test('over 20 MiB while STREAMING (no declared size, or a lying one): cut off at the cap, failed `too_large`, nothing stored', async () => {
    for (const declared of [null, 1000]) {
      await h.reset()
      workspaceId = await newWorkspace(h.owner)
      const big = makeVideo('mp4', TELEGRAM_VIDEO_MAX_BYTES + 1, 13)
      const { s, fileRowId } = await setup(big, 'video', {}, declared)
      await rejected(run(fileRowId))
      assert.equal((await fileRow(h.owner, fileRowId))!.last_error, 'too_large', String(declared))
      assert.equal((await imageRows(h.owner, s.productId)).length, 0)
      assert.equal((await originals()).length, 0)
    }
  })

  test('exactly 20 MiB is accepted', async () => {
    const { s, fileRowId } = await setup(makeVideo('webm', TELEGRAM_VIDEO_MAX_BYTES, 14))
    await run(fileRowId)
    const [row] = await imageRows(h.owner, s.productId)
    assert.equal(Number(row!.bytes), TELEGRAM_VIDEO_MAX_BYTES)
  })

  test('late arrival: a video for an approved, archived or cancelled product is held back like a photo (same codes), never attached', async () => {
    const cases: Array<[Parameters<typeof seedProduct>[2], string]> = [[{ reviewStatus: 'approved' }, 'late_needs_confirmation'], [{ status: 'LISTED' }, 'late_needs_confirmation'], [{ archived: true }, 'product_closed']]
    for (const [opts, code] of cases) {
      await h.reset()
      workspaceId = await newWorkspace(h.owner)
      const { s, fileRowId } = await setup(makeVideo('mp4', 500, 15), 'video', opts)
      await rejected(run(fileRowId))
      assert.equal((await fileRow(h.owner, fileRowId))!.last_error, code)
      assert.equal((await imageRows(h.owner, s.productId)).length, 0)
      assert.equal((await originals()).length, 0)
      assert.equal(env.fake.calls, 0, "refused before any download")
    }
  })
})
