// Mutation-testing additions (task C10): the database half of the media pipeline (ids, attach, failures, counts, retries, reconciliation).
import { randomUUID } from 'node:crypto'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import {
  attachRefusal, attachTelegramImage, DOWNLOAD_MAX_ATTEMPTS, DOWNLOAD_QUEUE, enqueueDownload, enqueueFileDownloads, imageIdForTelegramFile, knownImageKeys, loadTelegramFileContext,
  MediaAttachError, reconcileStrandedMedia, recordTelegramFileFailure, retryTelegramFile, telegramPhotoCounts, uuidV5,
} from '../src/telegram-media.ts'
import { schema as s } from '../src/index.ts'
import { truncateAllPublicTables, truncateGraphileTables } from '../src/testing.ts'
import { newProduct, newWorkspace, openDb } from './helpers.ts'

const { db, pool, close } = openDb()
afterAll(close)
beforeEach(async () => {
  await truncateAllPublicTables(pool)
  await truncateGraphileTables(pool)
})

async function world(over: { submissionState?: string; withProduct?: boolean; productOver?: Partial<typeof s.products.$inferInsert> } = {}) {
  const ws = await newWorkspace(db)
  const product = await newProduct(db, ws.id, over.productOver)
  const [sub] = await db.insert(s.telegramSubmissions).values({ workspaceId: ws.id, chatId: 1n, senderId: 2n, state: over.submissionState ?? 'product_created', productId: over.withProduct === false ? null : product.id }).returning()
  const [message] = await db.insert(s.telegramMessages).values({ workspaceId: ws.id, submissionId: sub!.id, updateId: 1n, chatId: 1n, messageId: 1n }).returning()
  let n = 0
  const file = async (over2: Partial<typeof s.telegramFiles.$inferInsert> = {}) =>
    (await db.insert(s.telegramFiles).values({ workspaceId: ws.id, messageId: message!.id, fileId: `f${++n}`, ...over2 }).returning())[0]!
  return { ws, product, sub: sub!, message: message!, file }
}
const attachInput = (workspaceId: string, fileRowId: string, over: Record<string, unknown> = {}) => ({
  workspaceId, fileRowId, storageKey: `originals/${workspaceId}/${randomUUID()}/${randomUUID()}.jpg`, sha256: 'a'.repeat(64), mime: 'image/jpeg', bytes: 1000, attempt: 1, ...over,
})
/** Moves the `updated_at` of every file row into the past (the update trigger would reset it, so triggers are switched off for this statement). */
const ageFiles = async (interval: string) => {
  const client = await pool.connect()
  try {
    await client.query('set session_replication_role = replica')
    await client.query(`update telegram_files set updated_at = now() - interval '${interval}'`)
  } finally {
    await client.query('reset session_replication_role')
    client.release()
  }
}
const jobs = async () => (await pool.query('select job_type, queue_name, entity_type, entity_id, max_attempts, correlation_id from job_records order by created_at, id')).rows
const fails = async (p: Promise<unknown>) => {
  try {
    await p
  } catch (e) {
    expect(e).toBeInstanceOf(MediaAttachError)
    expect((e as Error).name).toBe('MediaAttachError')
    return (e as MediaAttachError).code
  }
  throw new Error('expected a MediaAttachError')
}

describe('deterministic ids', () => {
  it('uuidV5 matches the RFC vector and the image id is a pure function of the file row id', () => {
    expect(uuidV5('www.example.com', '6ba7b810-9dad-11d1-80b4-00c04fd430c8')).toBe('2ed6657d-e927-568b-95e1-2665a8aea6a2')
    const id = '11111111-1111-4111-8111-111111111111'
    expect(imageIdForTelegramFile(id)).toBe(uuidV5(`telegram_file:${id}`))
    expect(imageIdForTelegramFile(id)).toBe(imageIdForTelegramFile(id))
    expect(imageIdForTelegramFile(id)).not.toBe(imageIdForTelegramFile('22222222-2222-4222-8222-222222222222'))
    expect(imageIdForTelegramFile(id)).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
  })
})

describe('loadTelegramFileContext', () => {
  it('returns the file, submission and product, scoped by workspace', async () => {
    const w = await world()
    const f = await w.file()
    const ctx = await loadTelegramFileContext(db, w.ws.id, f.id)
    expect(ctx).toMatchObject({ file: { id: f.id }, submissionId: w.sub.id, submissionState: 'product_created', productId: w.product.id, product: { status: 'UNLISTED', reviewStatus: 'draft', archivedAt: null } })
    expect(await loadTelegramFileContext(db, w.ws.id, randomUUID())).toBeNull()
    expect(await loadTelegramFileContext(db, randomUUID(), f.id)).toBeNull()
  })
  it('has no product before the submission is finalised', async () => {
    const w = await world({ withProduct: false, submissionState: 'collecting' })
    const f = await w.file()
    expect(await loadTelegramFileContext(db, w.ws.id, f.id)).toMatchObject({ productId: null, product: null, submissionState: 'collecting' })
  })
})

describe('attachRefusal', () => {
  const p = (over: Partial<{ status: string; reviewStatus: string; archivedAt: Date | null }> = {}) => ({ status: 'UNLISTED', reviewStatus: 'draft', archivedAt: null, ...over })
  it('maps the late-part policy to the one vocabulary', () => {
    expect(attachRefusal(p())).toBeNull()
    expect(attachRefusal(p(), 'collecting')).toBeNull()
    expect(attachRefusal(p(), 'finalised')).toBeNull()
    expect(attachRefusal(p({ reviewStatus: 'approved' }))).toBe('late_needs_confirmation')
    expect(attachRefusal(p({ status: 'LISTED' }))).toBe('late_needs_confirmation')
    expect(attachRefusal(p({ archivedAt: new Date() }))).toBe('product_closed')
    expect(attachRefusal(p({ status: 'SOLD' }))).toBe('product_closed')
    expect(attachRefusal(p(), 'discarded')).toBe('submission_cancelled')
    expect(attachRefusal(p({ status: 'SOLD' }), 'discarded')).toBe('submission_cancelled')
    expect(attachRefusal(p(), 'failed')).toBe('product_closed')
  })
})

describe('attachTelegramImage', () => {
  it('inserts a pending image, links and acknowledges the file, bumps the version, audits and enqueues the derivation', async () => {
    const w = await world()
    const f = await w.file({ attempts: 3, lastError: 'network' })
    const before = (await pool.query('select version from products where id = $1', [w.product.id])).rows[0].version as number
    const input = attachInput(w.ws.id, f.id, { attempt: 2, correlationId: 'corr-1', deriveJob: { queueName: 'media:derive', maxAttempts: 5 } })
    const out = await attachTelegramImage(db, input as never)
    expect(out).toEqual({ imageId: imageIdForTelegramFile(f.id), created: true, productId: w.product.id })
    const [img] = (await pool.query('select * from product_images where id = $1', [out.imageId])).rows
    expect(img).toMatchObject({ product_id: w.product.id, workspace_id: w.ws.id, storage_key: input.storageKey, sha256: 'a'.repeat(64), mime: 'image/jpeg', bytes: '1000', media_kind: 'image', position: 0, is_primary: true, upload_state: 'pending', variants: [] })
    const [file] = (await pool.query('select * from telegram_files where id = $1', [f.id])).rows
    expect(file).toMatchObject({ download_state: 'downloaded', product_image_id: out.imageId, attempts: 3, last_error: null, version: 2 })
    expect((await pool.query('select version from products where id = $1', [w.product.id])).rows[0].version).toBe(before + 1)
    const [audit] = (await pool.query(`select actor_type, correlation_id, target_type, target_id, change from audit_logs where action = 'product.image.add'`)).rows
    expect(audit).toMatchObject({ actor_type: 'worker', correlation_id: 'corr-1', target_type: 'product', target_id: w.product.id })
    expect(audit.change).toEqual({ imageId: out.imageId, kind: 'image', mime: 'image/jpeg', bytes: 1000, sha256: 'a'.repeat(64), position: 0, primary: true, derivatives: 'pending', productVersion: before + 1, late: true, source: 'telegram' })
    expect(await jobs()).toEqual([{ job_type: 'media.derive_image', queue_name: 'media:derive', entity_type: 'product_image', entity_id: out.imageId, max_attempts: 5, correlation_id: 'corr-1' }])
  })
  it('a second attach is idempotent; further images take the next position and are not primary; attempts only grow', async () => {
    const w = await world()
    const a = await w.file()
    const b = await w.file()
    const first = await attachTelegramImage(db, attachInput(w.ws.id, a.id, { attempt: 4 }) as never)
    expect(await attachTelegramImage(db, attachInput(w.ws.id, a.id) as never)).toEqual({ imageId: first.imageId, created: false, productId: w.product.id })
    expect((await pool.query('select count(*)::int as n from product_images')).rows[0].n).toBe(1)
    expect((await pool.query('select attempts from telegram_files where id = $1', [a.id])).rows[0].attempts).toBe(4)
    const second = await attachTelegramImage(db, attachInput(w.ws.id, b.id, { attempt: 0 }) as never)
    const rows = (await pool.query('select id, position, is_primary from product_images order by position')).rows
    expect(rows).toEqual([{ id: first.imageId, position: 0, is_primary: true }, { id: second.imageId, position: 1, is_primary: false }])
    expect((await pool.query('select attempts from telegram_files where id = $1', [b.id])).rows[0].attempts).toBe(0)
    expect(await jobs()).toHaveLength(2)
  })
  it('a video is stored uploaded, never primary, with no derivation job and no derivatives in the audit', async () => {
    const w = await world()
    const f = await w.file({ mediaKind: 'video' })
    const out = await attachTelegramImage(db, attachInput(w.ws.id, f.id, { mediaKind: 'video', mime: 'video/mp4' }) as never)
    expect((await pool.query('select media_kind, upload_state, is_primary from product_images where id = $1', [out.imageId])).rows).toEqual([{ media_kind: 'video', upload_state: 'uploaded', is_primary: false }])
    expect(await jobs()).toEqual([])
    const [audit] = (await pool.query(`select change from audit_logs where action = 'product.image.add'`)).rows
    expect(audit.change).toMatchObject({ kind: 'video', derivatives: 'none', primary: false })
  })
  it('a photo after a video is primary when no photo is', async () => {
    const w = await world()
    const v = await w.file({ mediaKind: 'video' })
    const p = await w.file()
    await attachTelegramImage(db, attachInput(w.ws.id, v.id, { mediaKind: 'video', mime: 'video/mp4' }) as never)
    const photo = await attachTelegramImage(db, attachInput(w.ws.id, p.id) as never)
    expect((await pool.query('select is_primary, position from product_images where id = $1', [photo.imageId])).rows).toEqual([{ is_primary: true, position: 1 }])
  })
  it('the late flag is false for a session that is still collecting', async () => {
    const w = await world({ submissionState: 'collecting' })
    const f = await w.file()
    await attachTelegramImage(db, attachInput(w.ws.id, f.id) as never)
    expect((await pool.query(`select change from audit_logs where action = 'product.image.add'`)).rows[0].change.late).toBe(false)
  })
  it('refuses permanently, writing nothing, with the right code', async () => {
    const closed = await world({ productOver: { reviewStatus: 'approved' } })
    expect(await fails(attachTelegramImage(db, attachInput(closed.ws.id, (await closed.file()).id) as never))).toBe('late_needs_confirmation')
    expect((await pool.query('select count(*)::int as n from product_images')).rows[0].n).toBe(0)
    await truncateAllPublicTables(pool)
    const cancelled = await world({ submissionState: 'discarded' })
    expect(await fails(attachTelegramImage(db, attachInput(cancelled.ws.id, (await cancelled.file()).id) as never))).toBe('submission_cancelled')
    await truncateAllPublicTables(pool)
    const noProduct = await world({ withProduct: false, submissionState: 'collecting' })
    expect(await fails(attachTelegramImage(db, attachInput(noProduct.ws.id, (await noProduct.file()).id) as never))).toBe('no_product')
    expect(await fails(attachTelegramImage(db, attachInput(noProduct.ws.id, randomUUID()) as never))).toBe('file_not_found')
    await truncateAllPublicTables(pool)
    const full = await world()
    for (let i = 0; i < 24; i++) await attachTelegramImage(db, attachInput(full.ws.id, (await full.file()).id) as never)
    expect(await fails(attachTelegramImage(db, attachInput(full.ws.id, (await full.file()).id) as never))).toBe('too_many_images')
    expect((await pool.query('select count(*)::int as n from product_images')).rows[0].n).toBe(24)
  })
})

describe('recordTelegramFileFailure', () => {
  it('keeps the file pending or fails it, counts the highest attempt, truncates the code, and never touches a downloaded file', async () => {
    const w = await world()
    const f = await w.file({ attempts: 2 })
    const state = async (id: string) => (await pool.query('select download_state, attempts, last_error, version from telegram_files where id = $1', [id])).rows[0]
    await recordTelegramFileFailure(db, { workspaceId: w.ws.id, fileRowId: f.id, attempt: 1, code: 'network', final: false })
    expect(await state(f.id)).toEqual({ download_state: 'pending', attempts: 2, last_error: 'network', version: 2 })
    await recordTelegramFileFailure(db, { workspaceId: w.ws.id, fileRowId: f.id, attempt: 5, code: 'c'.repeat(150), final: true })
    expect(await state(f.id)).toEqual({ download_state: 'failed', attempts: 5, last_error: 'c'.repeat(100), version: 3 })
    const done = await w.file({ downloadState: 'downloaded' })
    await recordTelegramFileFailure(db, { workspaceId: w.ws.id, fileRowId: done.id, attempt: 9, code: 'late', final: true })
    expect(await state(done.id)).toMatchObject({ download_state: 'downloaded', attempts: 0, last_error: null, version: 1 })
    await recordTelegramFileFailure(db, { workspaceId: randomUUID(), fileRowId: f.id, attempt: 9, code: 'other', final: true })
    expect((await state(f.id)).last_error).toBe('c'.repeat(100))
  })
})

describe('telegramPhotoCounts and knownImageKeys', () => {
  it('counts files by download state and images by upload state, only for this submission and workspace', async () => {
    const w = await world()
    expect(await telegramPhotoCounts(db, w.ws.id, w.sub.id)).toEqual({ total: 0, pending: 0, downloaded: 0, failed: 0, imagesReady: 0, imagesPending: 0, imagesFailed: 0 })
    await w.file()
    await w.file()
    await w.file({ downloadState: 'failed' })
    const imageOf = async (state: string) => {
      const f = await w.file()
      const out = await attachTelegramImage(db, attachInput(w.ws.id, f.id) as never)
      await pool.query('update product_images set upload_state = $2 where id = $1', [out.imageId, state])
      return out.imageId
    }
    await imageOf('uploaded')
    await imageOf('pending')
    await imageOf('failed')
    expect(await telegramPhotoCounts(db, w.ws.id, w.sub.id)).toEqual({ total: 6, pending: 2, downloaded: 3, failed: 1, imagesReady: 1, imagesPending: 1, imagesFailed: 1 })
    expect(await telegramPhotoCounts(db, randomUUID(), w.sub.id)).toMatchObject({ total: 0 })
    expect(await telegramPhotoCounts(db, w.ws.id, randomUUID())).toMatchObject({ total: 0 })
  })
  it('lists the original and derivative keys of every image', async () => {
    const w = await world()
    expect(await knownImageKeys(db)).toEqual(new Set())
    const f = await w.file()
    const input = attachInput(w.ws.id, f.id)
    const out = await attachTelegramImage(db, input as never)
    await pool.query(`update product_images set variants = $2::jsonb where id = $1`, [out.imageId, JSON.stringify([{ key: 'derivatives/a/b/c/thumb.webp' }, { key: 5 }, { nokey: true }, { key: 'derivatives/a/b/c/web.webp' }])])
    expect(await knownImageKeys(db)).toEqual(new Set([input.storageKey, 'derivatives/a/b/c/thumb.webp', 'derivatives/a/b/c/web.webp']))
  })
})

describe('download jobs', () => {
  it('enqueues one job per pending file of a finalised submission, oldest first, only the named files when asked', async () => {
    const w = await world()
    const a = await w.file()
    const b = await w.file()
    await w.file({ downloadState: 'downloaded' })
    const out = await db.transaction((tx) => enqueueFileDownloads(tx, w.ws.id, w.sub.id, { correlationId: 'c' }))
    expect(out).toEqual([a.id, b.id])
    const rows = (await jobs()).sort((x, y) => [a.id, b.id].indexOf(x.entity_id) - [a.id, b.id].indexOf(y.entity_id))
    expect(rows).toEqual([
      { job_type: 'media.download_file', queue_name: DOWNLOAD_QUEUE, entity_type: 'telegram_file', entity_id: a.id, max_attempts: DOWNLOAD_MAX_ATTEMPTS, correlation_id: 'c' },
      { job_type: 'media.download_file', queue_name: DOWNLOAD_QUEUE, entity_type: 'telegram_file', entity_id: b.id, max_attempts: DOWNLOAD_MAX_ATTEMPTS, correlation_id: 'c' },
    ])
    expect(await db.transaction((tx) => enqueueFileDownloads(tx, w.ws.id, w.sub.id, { onlyFileIds: [b.id] }))).toEqual([b.id])
    expect(await db.transaction((tx) => enqueueFileDownloads(tx, w.ws.id, w.sub.id, { onlyFileIds: [] }))).toEqual([])
    expect(await db.transaction((tx) => enqueueFileDownloads(tx, w.ws.id, randomUUID()))).toEqual([])
    expect((await pool.query('select count(*)::int as n from graphile_worker._private_jobs')).rows[0].n).toBe(2) // the repeat replaced the pending job
    expect(DOWNLOAD_MAX_ATTEMPTS).toBe(8)
  })
  it('a submission without a product yields nothing', async () => {
    const w = await world({ withProduct: false, submissionState: 'collecting' })
    await w.file()
    expect(await db.transaction((tx) => enqueueFileDownloads(tx, w.ws.id, w.sub.id))).toEqual([])
    expect(await jobs()).toEqual([])
  })
  it('enqueueDownload uses the file row id as the key, plus an optional suffix', async () => {
    const w = await world()
    const f = await w.file()
    await db.transaction((tx) => enqueueDownload(tx, { workspaceId: w.ws.id, fileRowId: f.id }))
    await db.transaction((tx) => enqueueDownload(tx, { workspaceId: w.ws.id, fileRowId: f.id, keySuffix: 'r2' }))
    const keys = (await pool.query('select key from graphile_worker._private_jobs order by id')).rows.map((r) => r.key)
    expect(keys).toEqual([`media.download_file:${f.id}`, `media.download_file:${f.id}:r2`])
  })
})

describe('retryTelegramFile', () => {
  it.each([
    ['network', 'enqueued'], ['timeout', 'enqueued'], ['rate_limited', 'enqueued'], ['server_error', 'enqueued'], ['internal', 'enqueued'], ['storage_full', 'enqueued'], ['retries_exhausted:network', 'enqueued'],
    ['late_needs_confirmation', 'not_retryable'], ['product_closed', 'not_retryable'], ['too_large', 'not_retryable'], ['image_deleted', 'not_retryable'], ['network2', 'not_retryable'], ['xnetwork', 'not_retryable'],
    ['a_timeout', 'not_retryable'], ['timeoutx', 'not_retryable'], ['x_storage_', 'not_retryable'],
  ])('a failed file with reason %s is %s', async (reason, expected) => {
    const w = await world()
    const f = await w.file({ downloadState: 'failed', lastError: reason, attempts: 8 })
    expect(await retryTelegramFile(db, w.ws.id, f.id)).toBe(expected)
    const row = (await pool.query('select download_state, attempts, last_error, version from telegram_files where id = $1', [f.id])).rows[0]
    if (expected === 'enqueued') {
      expect(row).toEqual({ download_state: 'pending', attempts: 0, last_error: null, version: 2 })
      expect((await pool.query('select key from graphile_worker._private_jobs')).rows).toEqual([{ key: `media.download_file:${f.id}:r2` }])
    } else {
      expect(row).toMatchObject({ download_state: 'failed', last_error: reason, version: 1 })
    }
  })
  it('refuses unknown, other-workspace, not-failed and reasonless files', async () => {
    const w = await world()
    expect(await retryTelegramFile(db, w.ws.id, randomUUID())).toBe('not_found')
    const pending = await w.file()
    expect(await retryTelegramFile(db, w.ws.id, pending.id)).toBe('not_failed')
    const noReason = await w.file({ downloadState: 'failed', lastError: null })
    expect(await retryTelegramFile(db, w.ws.id, noReason.id)).toBe('not_retryable')
    expect(await retryTelegramFile(db, randomUUID(), noReason.id)).toBe('not_found')
  })
})

describe('reconcileStrandedMedia', () => {
  it('re-enqueues pending files and images that have no live job, once they are old enough', async () => {
    const w = await world()
    const f = await w.file()
    const g = await w.file({ downloadState: 'failed' })
    const h = await w.file()
    const imageFile = await w.file()
    const attached = await attachTelegramImage(db, attachInput(w.ws.id, imageFile.id) as never)
    await pool.query(`update job_records set status = 'succeeded'`)
    await db.transaction((tx) => enqueueDownload(tx, { workspaceId: w.ws.id, fileRowId: h.id })) // h has a live job
    expect(await reconcileStrandedMedia(db, { minAgeMs: 3_600_000 })).toEqual({ downloads: [], derives: [] }) // everything is younger
    await ageFiles('2 hours')
    await pool.query(`update product_images set created_at = now() - interval '2 hours'`)
    const out = await reconcileStrandedMedia(db, { minAgeMs: 3_600_000 })
    expect(out.downloads).toEqual([f.id])
    expect(out.derives).toEqual([attached.imageId])
    expect(g.id).not.toBe(f.id)
    const rows = await jobs()
    expect(rows.filter((r) => r.job_type === 'media.derive_image').at(-1)).toMatchObject({ queue_name: 'media:derive', entity_type: 'product_image', entity_id: attached.imageId })
    expect(rows.filter((r) => r.job_type === 'media.download_file').at(-1)).toMatchObject({ queue_name: DOWNLOAD_QUEUE, entity_id: f.id })
    expect(await reconcileStrandedMedia(db, { minAgeMs: 3_600_000 })).toEqual({ downloads: [], derives: [] }) // now they have live jobs
  })
  it('defaults to a minute and treats a negative age as zero; a video is never derived', async () => {
    const w = await world()
    const f = await w.file()
    const v = await w.file({ mediaKind: 'video' })
    await attachTelegramImage(db, attachInput(w.ws.id, v.id, { mediaKind: 'video', mime: 'video/mp4' }) as never)
    expect(await reconcileStrandedMedia(db)).toEqual({ downloads: [], derives: [] }) // younger than the default minute
    await ageFiles('2 minutes')
    expect((await reconcileStrandedMedia(db)).downloads).toEqual([f.id])
    await pool.query(`update job_records set status = 'succeeded'`)
    expect((await reconcileStrandedMedia(db, { minAgeMs: -5 })).downloads).toEqual([f.id])
  })
})
