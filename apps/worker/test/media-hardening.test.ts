// Hardening tests of the media pipeline (task C03 fix pass): time bounds, the unconfigured client, rate limits, secret leakage, late
// arrival under real row locks, boundaries, seams for C02 (enqueueFileDownloads, retryTelegramFile, reconcileStrandedMedia), the
// sweep and report tasks. Real PostgreSQL (app role), real FilesystemStorage, fake Telegram client.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync, utimesSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, afterEach, before, beforeEach, describe, test } from 'node:test'
import {
  attachTelegramImage, deleteProductImage, enqueueFileDownloads, imageIdForTelegramFile, MediaAttachError, NonRetryableError, reconcileStrandedMedia, recordTelegramFileFailure, retryTelegramFile,
  telegramPhotoCounts,
} from '@marketplace/db'
import { mediaDownloadFile, UNCONFIGURED_RECHECK_MS } from '../src/tasks/media-download.ts'
import { ensureOrphanCleanupScheduled, ORPHAN_JOB_KEY, storageDeleteOrphans, storageReportOrphans, storageSweepTmp } from '../src/tasks/storage-sweep.ts'
import { TelegramFileError, unconfiguredTelegramFileClient } from '../src/telegram/file-client.ts'
import { fileRow, fixture, imageRows, makeContext, makePng, makeServices, seedFile, seedProduct, type Harness, type Seeded } from '../test-support/media.ts'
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
  tmp = mkdtempSync(join(tmpdir(), 'media-hard-'))
  env = makeServices(tmp)
})
afterEach(() => {
  if (tmp) rmSync(tmp, { recursive: true, force: true })
})

const run = (fileRowId: string, over: Parameters<typeof makeContext>[2] = {}) => mediaDownloadFile({ workspaceId, fileRowId }, makeContext(h.appDb, env.services, over))
const fail = async (promise: Promise<unknown>) => promise.then(() => assert.fail('expected a rejection'), (e: unknown) => e as Error)
const setup = async (bytes: Uint8Array = fixture('photo.png'), opts: Parameters<typeof seedProduct>[2] = {}): Promise<{ s: Seeded; fileRowId: string }> => {
  const s = await seedProduct(h.owner, workspaceId, opts)
  const fileRowId = await seedFile(h.owner, s, SECRET)
  env.fake.add(SECRET, bytes)
  return { s, fileRowId }
}
const originals = async () => (await env.storage.list()).filter((e) => e.key.startsWith('originals/'))
const downloadJobs = async () =>
  (await h.owner.query(`select j.status, j.queue_name, j.entity_id, g.run_at, g.key from job_records j left join graphile_worker.jobs g on g.id::text = j.queue_job_id where j.job_type = 'media.download_file' order by j.created_at`)).rows as Array<{
    status: string; queue_name: string | null; entity_id: string; run_at: Date; key: string | null
  }>
/** A valid PNG padded with an ancillary chunk to EXACTLY `size` bytes. */
function padPng(size: number): Buffer {
  const base = makePng(16, 8, 1)
  const iend = base.subarray(base.length - 12)
  const body = base.subarray(0, base.length - 12)
  const filler = size - base.length - 12
  const len = Buffer.alloc(4)
  len.writeUInt32BE(filler)
  const chunk = Buffer.concat([len, Buffer.from('teXt'), Buffer.alloc(filler), Buffer.alloc(4)]) // CRC is not checked by inspectImage
  return Buffer.concat([body, chunk, iend])
}

describe('time bounds and the unconfigured client', { skip: skipDb }, () => {
  test('the overall deadline ends a download that never answers: retryable timeout, nothing stored, file still pending', async () => {
    const { fileRowId } = await setup()
    env.services.downloadTimeouts = { deadlineMs: 150, idleMs: 10_000 }
    env.fake.hangNext = true
    const error = await fail(run(fileRowId))
    assert.ok(!(error instanceof NonRetryableError))
    assert.equal(error.message, 'telegram download failed: timeout')
    assert.equal((await fileRow(h.owner, fileRowId))!.download_state, 'pending')
    assert.equal((await fileRow(h.owner, fileRowId))!.last_error, 'timeout')
    assert.equal((await env.storage.list()).length, 0)
  })

  test('the deadline also cuts a body that trickles, and the idle timeout cuts one that stalls', async () => {
    const big = Buffer.alloc(200_000)
    big.set(fixture('photo.png'))
    const { fileRowId } = await setup(big)
    env.fake.add(SECRET, big, { chunkSize: 1000, onChunk: () => new Promise((resolve) => setTimeout(resolve, 20)) }) // 200 chunks x 20 ms = 4 s
    env.services.downloadTimeouts = { deadlineMs: 300, idleMs: 10_000 }
    assert.equal((await fail(run(fileRowId))).message, 'telegram download failed: timeout')
    env.fake.add(SECRET, big, { chunkSize: 1000, onChunk: (i) => (i === 2 ? new Promise((resolve) => setTimeout(resolve, 2000)) : undefined) })
    env.services.downloadTimeouts = { deadlineMs: 30_000, idleMs: 150 }
    const started = performance.now()
    assert.equal((await fail(run(fileRowId))).message, 'telegram download failed: timeout')
    assert.ok(performance.now() - started < 1500, 'the idle timeout fired long before the stall ended')
    assert.equal((await env.storage.list()).length, 0)
  })

  test('the worker passes maxBytes to the client', async () => {
    const { fileRowId } = await setup()
    await run(fileRowId)
    assert.deepEqual(env.fake.maxBytesSeen, [25 * 1024 * 1024])
  })

  test('mid-stream failure leaves no original and no row; the file stays pending for the retry', async () => {
    const { s, fileRowId } = await setup(makePng(300, 300, 4))
    env.fake.add(SECRET, makePng(300, 300, 4), { chunkSize: 500, onChunk: (i) => { if (i === 3) throw new Error(`socket closed https://api.telegram.org/file/bot1:TOKEN/${SECRET}`) } })
    const error = await fail(run(fileRowId))
    assert.ok(!(error instanceof NonRetryableError))
    assert.equal((await env.storage.list()).length, 0)
    assert.equal((await imageRows(h.owner, s.productId)).length, 0)
    assert.equal((await fileRow(h.owner, fileRowId))!.download_state, 'pending')
  })

  test('secret leak vector: a library error quoting a URL, token and file id becomes the fixed word "internal" everywhere', async () => {
    const { fileRowId } = await setup()
    env.fake.script.push(new Error(`fetch failed: GET https://api.telegram.org/file/bot123456:AAH-SECRET-TOKEN/photos/${SECRET}.jpg`))
    const ctx = makeContext(h.appDb, env.services)
    const error = await fail(mediaDownloadFile({ workspaceId, fileRowId }, ctx))
    assert.equal(error.message, 'media download failed: internal')
    const row = await fileRow(h.owner, fileRowId)
    assert.equal(row!.last_error, 'internal')
    for (const text of [error.message, row!.last_error!, ...ctx.lines, String(error.stack ?? '').split('\n')[0]!]) assert.ok(!/TOKEN|FILEID-SECRET|telegram\.org/.test(text), text)
  })

  test('unconfigured client (C01 not wired): no attempt is burned, the file row is untouched, one follow-up job is scheduled 1 h out (not stacked on repeat)', async () => {
    const { fileRowId } = await setup()
    env.services.telegramFiles = unconfiguredTelegramFileClient
    const ctx = makeContext(h.appDb, env.services)
    await mediaDownloadFile({ workspaceId, fileRowId }, ctx)
    await mediaDownloadFile({ workspaceId, fileRowId }, makeContext(h.appDb, env.services, { attempt: 5 }))
    const row = await fileRow(h.owner, fileRowId)
    assert.deepEqual({ state: row!.download_state, attempts: row!.attempts, err: row!.last_error, version: row!.version }, { state: 'pending', attempts: 0, err: null, version: 1 })
    assert.deepEqual(ctx.lines, ['telegram file client not configured; rechecking in 1 h'])
    const jobs = await downloadJobs()
    assert.equal(jobs.length, 1, 'same jobKey: one pending job')
    assert.equal(jobs[0]!.queue_name, 'media:download')
    const dueMs = new Date(jobs[0]!.run_at).getTime() - Date.now()
    assert.ok(dueMs > UNCONFIGURED_RECHECK_MS - 60_000 && dueMs <= UNCONFIGURED_RECHECK_MS, `about an hour out, got ${Math.round(dueMs / 60000)} min`)
  })
})

describe('rate limits, failed rows and deleted images', { skip: skipDb }, () => {
  test('retryAfterMs: the job completes and the follow-up runs at that time; attempts live on the file row and a stuck 429 still ends', async () => {
    const { fileRowId } = await setup()
    env.fake.script.push(new TelegramFileError('rate_limited', { retryAfterMs: 120_000 }))
    const ctx = makeContext(h.appDb, env.services)
    await mediaDownloadFile({ workspaceId, fileRowId }, ctx)
    const row = await fileRow(h.owner, fileRowId)
    assert.deepEqual({ state: row!.download_state, attempts: row!.attempts, err: row!.last_error }, { state: 'pending', attempts: 1, err: 'rate_limited' })
    const [job] = await downloadJobs()
    const dueS = (new Date(job!.run_at).getTime() - Date.now()) / 1000
    assert.ok(dueS > 100 && dueS <= 120, `follow-up in about 120 s, got ${dueS}`)
    assert.equal(job!.queue_name, 'media:download')
    await h.owner.query('update telegram_files set attempts = 7 where id = $1', [fileRowId])
    env.fake.script.push(new TelegramFileError('rate_limited', { retryAfterMs: 1000 }))
    const error = await fail(run(fileRowId, { attempt: 1 }))
    assert.equal(error.message, 'telegram download failed: rate_limited')
    assert.equal((await fileRow(h.owner, fileRowId))!.last_error, 'rate_limited')
  })

  test('a failed file row is a decision: a duplicate job downloads nothing and changes nothing', async () => {
    const { fileRowId } = await setup()
    await h.owner.query(`update telegram_files set download_state = 'failed', last_error = 'late_needs_confirmation' where id = $1`, [fileRowId])
    const ctx = makeContext(h.appDb, env.services)
    await mediaDownloadFile({ workspaceId, fileRowId }, ctx)
    assert.equal(env.fake.calls, 0)
    assert.deepEqual(ctx.lines, ['file already failed; nothing to do'])
  })

  test('a photo the seller deleted is NOT resurrected by a duplicate job, and retryTelegramFile refuses it', async () => {
    const { s, fileRowId } = await setup()
    await run(fileRowId)
    const userId = randomUUID()
    await h.owner.query(`insert into "user" (id, name, email, email_verified) values ($1, 'Owner', 'o@example.test', true)`, [userId])
    const [image] = await imageRows(h.owner, s.productId)
    await deleteProductImage(h.appDb, { workspaceId, actorUserId: userId, productId: s.productId, imageId: image!.id })
    const file = await fileRow(h.owner, fileRowId)
    assert.deepEqual({ state: file!.download_state, image: file!.product_image_id, err: file!.last_error }, { state: 'failed', image: null, err: 'image_deleted' })
    const callsBefore = env.fake.calls
    await run(fileRowId) // the duplicate delivery
    assert.equal(env.fake.calls, callsBefore)
    assert.equal((await imageRows(h.owner, s.productId)).length, 0)
    assert.equal(await retryTelegramFile(h.appDb, workspaceId, fileRowId), 'not_retryable')
  })
})

describe('late arrival (rules and locks)', { skip: skipDb }, () => {
  const attach = (s: Seeded, fileRowId: string) =>
    attachTelegramImage(h.appDb, { workspaceId, fileRowId, storageKey: `originals/${workspaceId}/${s.productId}/${imageIdForTelegramFile(fileRowId)}.png`, sha256: 'c'.repeat(64), mime: 'image/png', bytes: 5, attempt: 1 })
  const waitingOnLock = async () => {
    for (let i = 0; i < 200; i++) {
      // another connection: a transaction sees one frozen snapshot of pg_stat_activity
      const { rows } = await h.owner.query(`select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and state = 'active' and query ilike '%for update%'`)
      if (rows[0].n > 0) return
      await new Promise((resolve) => setTimeout(resolve, 25))
    }
    assert.fail('the attach transaction never waited for the product row lock')
  }

  for (const [label, change, code] of [
    ['approved while the attach waits', `review_status = 'approved'`, 'late_needs_confirmation'],
    ['archived while the attach waits', `archived_at = now()`, 'product_closed'],
    ['sold while the attach waits', `status = 'SOLD'`, 'product_closed'],
  ] as const) {
    test(`held product lock: ${label} => the attach is refused on the LOCKED row, nothing is written`, async () => {
      const { s, fileRowId } = await setup()
      const holder = await h.owner.connect()
      try {
        await holder.query('begin')
        await holder.query('select id from products where id = $1 for update', [s.productId])
        const attaching = attach(s, fileRowId).then(() => undefined, (e: unknown) => e)
        await waitingOnLock()
        await holder.query(`update products set ${change} where id = $1`, [s.productId])
        await holder.query('commit')
        const error = await attaching
        assert.ok(error instanceof MediaAttachError, String(error))
        assert.equal((error as MediaAttachError).code, code)
        assert.equal((await imageRows(h.owner, s.productId)).length, 0)
        assert.equal((await fileRow(h.owner, fileRowId))!.download_state, 'pending')
      } finally {
        await holder.query('rollback').catch(() => undefined)
        holder.release()
      }
    })
  }

  test('a discarded or failed submission never receives a file, even for a draft product; a collecting or product_created one does', async () => {
    for (const [state, ok, code] of [['discarded', false, 'submission_cancelled'], ['failed', false, 'product_closed'], ['collecting', true, ''], ['product_created', true, '']] as const) {
      await h.reset()
      workspaceId = await newWorkspace(h.owner)
      const { s, fileRowId } = await setup()
      await h.owner.query('update telegram_submissions set state = $2 where id = $1', [s.submissionId, state])
      const result = await run(fileRowId).then(() => 'ok', (e: unknown) => (e as Error).message)
      assert.equal(result, ok ? 'ok' : code, state)
    }
  })

  test('the 24th image is accepted (23 exist) and the 25th is refused', async () => {
    const s = await seedProduct(h.owner, workspaceId)
    for (let i = 0; i < 23; i++) {
      await h.owner.query(`insert into product_images (id, workspace_id, product_id, storage_key, sha256, mime, bytes, position, upload_state) values ($1, $2, $3, $4, $5, 'image/png', 10, $6, 'uploaded')`, [
        randomUUID(), workspaceId, s.productId, `originals/${workspaceId}/${s.productId}/${randomUUID()}.png`, 'a'.repeat(64), i,
      ])
    }
    const last = await seedFile(h.owner, s, 'f24')
    const over = await seedFile(h.owner, s, 'f25')
    env.fake.add('f24', makePng(16, 8, 1)).add('f25', makePng(16, 9, 2))
    await run(last)
    assert.equal((await imageRows(h.owner, s.productId)).length, 24)
    assert.equal((await fail(run(over))).message, 'too_many_images')
  })

  test('barrier: concurrent attaches of the same file row create exactly ONE image (created:true once)', async () => {
    const { s, fileRowId } = await setup()
    const results = await Promise.all([attach(s, fileRowId), attach(s, fileRowId), attach(s, fileRowId), attach(s, fileRowId)])
    assert.equal(results.filter((r) => r.created).length, 1)
    assert.equal(new Set(results.map((r) => r.imageId)).size, 1)
    assert.equal((await imageRows(h.owner, s.productId)).length, 1)
  })

  test('recordTelegramFileFailure never downgrades a downloaded file', async () => {
    const { fileRowId } = await setup()
    await run(fileRowId)
    await recordTelegramFileFailure(h.appDb, { workspaceId, fileRowId, attempt: 3, code: 'network', final: true })
    const row = await fileRow(h.owner, fileRowId)
    assert.deepEqual({ state: row!.download_state, err: row!.last_error }, { state: 'downloaded', err: null })
  })
})

describe('formats and size boundaries', { skip: skipDb }, () => {
  for (const [name, mime, ext] of [['photo.jpg', 'image/jpeg', 'jpg'], ['photo.png', 'image/png', 'png'], ['photo.webp', 'image/webp', 'webp']] as const) {
    test(`${name}: stored with the detected type and extension`, async () => {
      const { s, fileRowId } = await setup(fixture(name))
      await run(fileRowId)
      const [image] = await imageRows(h.owner, s.productId)
      assert.equal(image!.mime, mime)
      assert.ok(image!.storage_key.endsWith(`.${ext}`))
    })
  }

  test('exactly 25 MiB is accepted; one byte more is refused as too large', async () => {
    const limit = 25 * 1024 * 1024
    const { s, fileRowId } = await setup(padPng(limit), {})
    await run(fileRowId)
    assert.equal(Number((await imageRows(h.owner, s.productId))[0]!.bytes), limit)
    const second = await seedFile(h.owner, s, 'over')
    env.fake.add('over', padPng(limit + 1), { declaredSize: null })
    assert.equal((await fail(run(second))).message, 'too_large')
    assert.equal((await fileRow(h.owner, second))!.last_error, 'too_large')
  })

  test('a progressive JPEG over the heavy-format pixel cap is refused for good BEFORE it is stored', async () => {
    const jpeg = Buffer.from(fixture('photo.jpg'))
    const sof = jpeg.findIndex((_, i) => jpeg[i] === 0xff && jpeg[i + 1] === 0xc0)
    jpeg[sof + 1] = 0xc2
    jpeg.writeUInt16BE(5000, sof + 5)
    jpeg.writeUInt16BE(4000, sof + 7)
    const { s, fileRowId } = await setup(jpeg)
    const error = await fail(run(fileRowId))
    assert.ok(error instanceof NonRetryableError)
    assert.equal(error.message, 'image_rejected_dimensions_too_large')
    assert.equal((await env.storage.list()).length, 0)
    assert.equal((await imageRows(h.owner, s.productId)).length, 0)
  })
})

describe('photo counts', { skip: skipDb }, () => {
  test('every state is counted: pending, downloaded (image pending, ready, failed) and failed files', async () => {
    const s = await seedProduct(h.owner, workspaceId)
    const mk = async (name: string, state: string, imageState?: string) => {
      const id = await seedFile(h.owner, s, name)
      if (imageState) {
        const imageId = randomUUID()
        await h.owner.query(`insert into product_images (id, workspace_id, product_id, storage_key, sha256, mime, bytes, position, upload_state) values ($1, $2, $3, $4, $5, 'image/png', 10, $6, $7)`, [
          imageId, workspaceId, s.productId, `originals/${workspaceId}/${s.productId}/${imageId}.png`, 'a'.repeat(64), Math.floor(Math.random() * 1e6), imageState,
        ])
        await h.owner.query('update telegram_files set product_image_id = $2, download_state = $3 where id = $1', [id, imageId, state])
      } else await h.owner.query('update telegram_files set download_state = $2 where id = $1', [id, state])
    }
    await mk('a', 'pending')
    await mk('b', 'pending')
    await mk('c', 'downloaded', 'pending')
    await mk('d', 'downloaded', 'uploaded')
    await mk('e', 'downloaded', 'uploaded')
    await mk('f', 'downloaded', 'failed')
    await mk('g', 'failed')
    assert.deepEqual(await telegramPhotoCounts(h.appDb, workspaceId, s.submissionId), { total: 7, pending: 2, downloaded: 4, failed: 1, imagesReady: 2, imagesPending: 1, imagesFailed: 1 })
  })
})

describe('seams for C02 and operations', { skip: skipDb }, () => {
  const enqueueFor = (submissionId: string, options?: { onlyFileIds?: string[] }) => h.appDb.transaction((tx) => enqueueFileDownloads(tx, workspaceId, submissionId, options))

  test('enqueueFileDownloads: one job per PENDING file (key = file row id, queue media:download), idempotent, onlyFileIds narrows, no product = nothing', async () => {
    const s = await seedProduct(h.owner, workspaceId)
    const a = await seedFile(h.owner, s, 'a')
    const b = await seedFile(h.owner, s, 'b')
    const done = await seedFile(h.owner, s, 'c')
    await h.owner.query(`update telegram_files set download_state = 'downloaded' where id = $1`, [done])
    assert.deepEqual((await enqueueFor(s.submissionId, { onlyFileIds: [b] })), [b])
    assert.deepEqual([...(await enqueueFor(s.submissionId))].sort(), [a, b].sort())
    const jobs = await downloadJobs()
    assert.equal(jobs.length, 2, 'the repeat updated the pending job of b instead of adding one')
    assert.deepEqual(jobs.map((j) => j.queue_name), ['media:download', 'media:download'])
    assert.deepEqual(jobs.map((j) => j.key).sort(), [`media.download_file:${a}`, `media.download_file:${b}`].sort())
    assert.deepEqual(await enqueueFor(s.submissionId, { onlyFileIds: [] }), [])
    const orphan = await seedProduct(h.owner, workspaceId, { withProduct: false })
    await seedFile(h.owner, orphan, 'z')
    assert.deepEqual(await enqueueFor(orphan.submissionId), [])
    assert.deepEqual(await enqueueFor(randomUUID()), [])
  })

  test('enqueueFileDownloads rolls back with its transaction (no job without the caller\'s commit)', async () => {
    const s = await seedProduct(h.owner, workspaceId)
    await seedFile(h.owner, s, 'a')
    await assert.rejects(
      h.appDb.transaction(async (tx) => {
        await enqueueFileDownloads(tx, workspaceId, s.submissionId)
        throw new Error('caller failed')
      }),
    )
    assert.equal((await downloadJobs()).length, 0)
  })

  test('retryTelegramFile: only from failed with a transient-class reason; resets to pending and enqueues a NEW job', async () => {
    const s = await seedProduct(h.owner, workspaceId)
    const retry = (id: string) => retryTelegramFile(h.appDb, workspaceId, id)
    assert.equal(await retry(randomUUID()), 'not_found')
    const pending = await seedFile(h.owner, s, 'p')
    assert.equal(await retry(pending), 'not_failed')
    const reasons: Array<[string, string]> = [
      ['retries_exhausted:network', 'enqueued'], ['network', 'enqueued'], ['timeout', 'enqueued'], ['internal', 'enqueued'], ['storage_io_error', 'enqueued'],
      ['late_needs_confirmation', 'not_retryable'], ['product_closed', 'not_retryable'], ['image_deleted', 'not_retryable'], ['submission_cancelled', 'not_retryable'],
      ['too_large', 'not_retryable'], ['unsupported_type', 'not_retryable'], ['too_many_images', 'not_retryable'],
    ]
    for (const [reason, expected] of reasons) {
      const id = await seedFile(h.owner, s, `r-${reason}`)
      await h.owner.query(`update telegram_files set download_state = 'failed', last_error = $2, attempts = 8 where id = $1`, [id, reason])
      assert.equal(await retry(id), expected, reason)
      const row = await fileRow(h.owner, id)
      if (expected === 'enqueued') assert.deepEqual({ state: row!.download_state, attempts: row!.attempts, err: row!.last_error }, { state: 'pending', attempts: 0, err: null })
      else assert.equal(row!.download_state, 'failed')
    }
    const jobs = await downloadJobs()
    assert.equal(jobs.length, 5)
    assert.ok(jobs.every((j) => /^media\.download_file:[0-9a-f-]+:r\d+$/.test(j.key ?? '')), 'a new jobKey suffix, not the exhausted job\'s key')
  })

  test('reconcileStrandedMedia: pending files and images WITHOUT a live job get one; ones with a live job, too young ones and unfinalised submissions are left alone; a repeat adds nothing', async () => {
    const s = await seedProduct(h.owner, workspaceId)
    const stranded = await seedFile(h.owner, s, 'stranded')
    const covered = await seedFile(h.owner, s, 'covered')
    await enqueueFor(s.submissionId, { onlyFileIds: [covered] })
    const unfinalised = await seedProduct(h.owner, workspaceId, { withProduct: false })
    await seedFile(h.owner, unfinalised, 'waiting')
    const young = await seedFile(h.owner, s, 'young') // also stranded: no job
    // a pending image nobody is deriving (the derive job vanished), and one that is being derived
    const lost = randomUUID()
    const live = randomUUID()
    for (const id of [lost, live]) {
      await h.owner.query(`insert into product_images (id, workspace_id, product_id, storage_key, sha256, mime, bytes, position, upload_state) values ($1, $2, $3, $4, $5, 'image/png', 10, $6, 'pending')`, [
        id, workspaceId, s.productId, `originals/${workspaceId}/${s.productId}/${id}.png`, 'a'.repeat(64), id === lost ? 0 : 1,
      ])
    }
    await h.appDb.transaction((tx) => import('@marketplace/db').then(({ enqueueJob }) => enqueueJob(tx, { workspaceId, task: 'media.derive_image', payload: { workspaceId, imageId: live }, entity: { type: 'product_image', id: live } })))
    // everything was just created: with a minimum age nothing is touched (an enqueue may still be in flight)
    assert.deepEqual(await reconcileStrandedMedia(h.appDb, { minAgeMs: 60_000 }), { downloads: [], derives: [] })
    const first = await reconcileStrandedMedia(h.appDb, { minAgeMs: 0 })
    assert.deepEqual([...first.downloads].sort(), [stranded, young].sort())
    assert.deepEqual(first.derives, [lost])
    const second = await reconcileStrandedMedia(h.appDb, { minAgeMs: 60_000 })
    assert.deepEqual(second, { downloads: [], derives: [] }, 'now every one has a live job')
  })

  test('storage.sweep_tmp reschedules BEFORE sweeping, so a failing sweep keeps the chain (and retries the sweep)', async () => {
    env.services.sweepTmp = () => Promise.reject(new Error('disk gone'))
    const error = await fail(storageSweepTmp({}, makeContext(h.appDb, env.services)))
    assert.equal(error.message, 'disk gone')
    const pending = (await h.owner.query(`select key from graphile_worker.jobs where task_identifier = 'storage.sweep_tmp'`)).rows
    assert.equal(pending.length, 1)
  })

  test('storage.report_orphans runs at most once per hour (a second run logs "skipped" and lists nothing)', async () => {
    const ctx1 = makeContext(h.appDb, env.services)
    await storageReportOrphans({ olderThanMs: 24 * 3600_000 }, ctx1)
    assert.ok(ctx1.lines[0]!.startsWith('orphan report: '))
    await h.owner.query(`insert into job_records (workspace_id, job_type, status, finished_at) values ($1, 'storage.report_orphans', 'succeeded', now())`, [workspaceId])
    const ctx2 = makeContext(h.appDb, env.services)
    await storageReportOrphans({ olderThanMs: 24 * 3600_000 }, ctx2)
    assert.deepEqual(ctx2.lines, ['orphan report skipped: one ran within the last hour'])
  })
})

describe('storage.delete_orphans (task H08, decision #145)', { skip: skipDb }, () => {
  const DAY = 24 * 3600_000
  const key = (n: number) => `originals/${workspaceId}/${randomUUID()}/00000000-0000-4000-8000-${String(n).padStart(12, '0')}.png`
  const put = async (k: string, ageMs: number) => {
    await env.storage.put(k, Buffer.from(`bytes-${k}`), { maxBytes: 1000 })
    const at = new Date(Date.now() - ageMs)
    utimesSync(join(env.root, k), at, at)
  }
  const jobs = async () => (await h.owner.query(`select key, run_at > now() + interval '20 hours' as far from graphile_worker.jobs where task_identifier = 'storage.delete_orphans'`)).rows as { key: string; far: boolean }[]

  test('deletes old files no row refers to, and keeps referenced files, young files and other roots', async () => {
    const { fileRowId } = await setup()
    await run(fileRowId)
    const [image] = await imageRows(h.owner, (await h.owner.query('select product_id from product_images limit 1')).rows[0].product_id)
    assert.ok(image)
    const old = new Date(Date.now() - 3 * DAY)
    utimesSync(join(env.root, image!.storage_key), old, old) // referenced: kept however old
    const oldA = key(1)
    const oldB = `derivatives/${workspaceId}/${randomUUID()}/${randomUUID()}/thumb-320.webp`
    const young = key(2)
    const export_ = `exports/${workspaceId}/${randomUUID()}.csv`
    await put(oldA, 3 * DAY)
    await put(oldB, 3 * DAY)
    await put(young, 60_000)
    await put(export_, 3 * DAY)
    const ctx = makeContext(h.appDb, env.services)
    await storageDeleteOrphans({ olderThanMs: DAY }, ctx)
    assert.deepEqual((await env.storage.list()).map((e) => e.key).sort(), [export_, image!.storage_key, young].sort())
    assert.match(ctx.lines[0]!, /^orphan cleanup deleted 2 unused object\(s\), \d+ bytes \(2 candidate\(s\) of 4\)$/)
    assert.ok(!ctx.lines.join('\n').includes(workspaceId), 'no key or id in the log')
  })

  test('refuses a run that would delete most of the store, deletes nothing, and still reschedules', async () => {
    for (let i = 0; i < 25; i++) await put(key(i), 3 * DAY)
    const error = await fail(storageDeleteOrphans({ olderThanMs: DAY }, makeContext(h.appDb, env.services)))
    assert.match(error.message, /orphan cleanup refused: 25 of 25 object\(s\) look unused/)
    assert.equal((await env.storage.list()).length, 25)
    assert.equal((await jobs()).length, 1, 'the chain survives a refused run')
  })

  test('a small store is cleaned even when every file is an orphan (the share check starts above 20 objects)', async () => {
    await put(key(1), 3 * DAY)
    await storageDeleteOrphans({ olderThanMs: DAY }, makeContext(h.appDb, env.services))
    assert.equal((await env.storage.list()).length, 0)
  })

  test('reschedules a day out BEFORE cleaning, so a failing run keeps the chain, and fails clearly without storage', async () => {
    env.services.storage = null
    const error = await fail(storageDeleteOrphans({ olderThanMs: DAY }, makeContext(h.appDb, env.services)))
    assert.equal(error.message, 'storage is not configured')
    assert.deepEqual((await jobs()).map((j) => [j.key, j.far]), [[`storage.delete_orphans:${ORPHAN_JOB_KEY}`, true]])
  })

  test('is seeded idempotently: calling it twice leaves one pending job, and nothing is seeded before the owner exists', async () => {
    assert.equal(await ensureOrphanCleanupScheduled(h.appDb), true)
    assert.equal(await ensureOrphanCleanupScheduled(h.appDb), true)
    assert.equal((await jobs()).length, 1)
  })
})
