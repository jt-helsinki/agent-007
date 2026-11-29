// Video as product media (task C09): media_kind on product_images and telegram_files, its constraints, the immutability guard, the primary
// rule, the audit entry and the readiness of a video row. Real PostgreSQL.
import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import {
  addProductImage, createProduct, deleteProductImage, listProductImages, ProductError, reorderProductImages, schema as s, setImageDerivatives, setPrimaryImage,
} from '../src/index.ts'
import { allowSeveralWorkspaces, expectDbError, newUser, newWorkspace, openDb, PG, resetTables, restoreSingleWorkspace } from './helpers.ts'

const { db, pool, close } = openDb(undefined, 10)
beforeAll(() => allowSeveralWorkspaces(pool))
afterAll(async () => {
  await resetTables(pool)
  await restoreSingleWorkspace(pool)
  await close()
})
beforeEach(() => resetTables(pool))

async function setup() {
  const ws = await newWorkspace(db)
  const user = (await db.select().from(s.user).limit(1))[0] ?? (await newUser(db))
  const base = { workspaceId: ws.id, actorUserId: user.id }
  const product = await createProduct(db, { ...base, originalTitle: 'Brass candle holder', currency: 'EUR' })
  return { ws, base, product }
}

type Add = Parameters<typeof addProductImage>[1]
const add = async (ctx: Awaited<ReturnType<typeof setup>>, kind: 'image' | 'video', over: Partial<Add> = {}) => {
  const imageId = randomUUID()
  const ext = kind === 'video' ? 'mp4' : 'jpg'
  return (
    await addProductImage(db, {
      ...ctx.base, productId: ctx.product.id, imageId, storageKey: `originals/${ctx.ws.id}/${ctx.product.id}/${imageId}.${ext}`, sha256: imageId.replaceAll('-', '').padEnd(64, 'a'),
      mime: kind === 'video' ? 'video/mp4' : 'image/jpeg', bytes: 10, mediaKind: kind, uploadState: kind === 'video' ? 'uploaded' : 'pending', variants: [], ...over,
    })
  ).image
}

describe('media_kind on product_images', () => {
  it('defaults to image for a row that does not say', async () => {
    const ctx = await setup()
    const row = await add(ctx, 'image', { mediaKind: undefined })
    expect(row.mediaKind).toBe('image')
  })

  it('stores a video as uploaded with no variants, never primary, and audits the kind', async () => {
    const ctx = await setup()
    const video = await add(ctx, 'video')
    expect(video).toMatchObject({ mediaKind: 'video', uploadState: 'uploaded', variants: [], isPrimary: false, mime: 'video/mp4' })
    const events = (await pool.query(`select change from audit_logs where action = 'product.image.add' and target_id = $1`, [ctx.product.id])).rows
    expect(events[0].change).toMatchObject({ imageId: video.id, kind: 'video', mime: 'video/mp4', derivatives: 'none' })
  })

  it('refuses a media_kind outside image/video (product_images_media_kind_valid)', async () => {
    const ctx = await setup()
    const row = await add(ctx, 'image')
    await expectDbError(pool.query(`insert into product_images (workspace_id, product_id, storage_key, sha256, mime, bytes, media_kind) values ($1, $2, 'originals/x/y/z.jpg', $3, 'image/jpeg', 1, 'audio')`, [ctx.ws.id, ctx.product.id, row.sha256]), { code: PG.check, constraint: 'product_images_media_kind_valid' })
  })

  it('refuses a video that has variants, is not uploaded, is primary or has a non-video mime (product_images_video_shape)', async () => {
    const ctx = await setup()
    const insert = (over: { mime?: string; state?: string; variants?: string; primary?: boolean }) =>
      pool.query(
        `insert into product_images (workspace_id, product_id, storage_key, sha256, mime, bytes, media_kind, upload_state, variants, is_primary) values ($1, $2, $3, $4, $5, 1, 'video', $6, $7::jsonb, $8)`,
        [ctx.ws.id, ctx.product.id, `originals/a/b/${randomUUID()}.mp4`, 'b'.repeat(64), over.mime ?? 'video/mp4', over.state ?? 'uploaded', over.variants ?? '[]', over.primary ?? false],
      )
    await expectDbError(insert({ mime: 'image/png' }), { code: PG.check, constraint: 'product_images_video_shape' })
    await expectDbError(insert({ mime: 'video/x-matroska' }), { code: PG.check, constraint: 'product_images_video_shape' })
    await expectDbError(insert({ state: 'pending' }), { code: PG.check, constraint: 'product_images_video_shape' })
    await expectDbError(insert({ variants: '[{"variant":"thumb-320"}]' }), { code: PG.check, constraint: 'product_images_video_shape' })
    await expectDbError(insert({ primary: true }), { code: PG.check, constraint: 'product_images_video_shape' }) // a video is never primary
    await insert({})
  })

  it('media_kind is immutable (product_images_guard): an image cannot become a video or back', async () => {
    const ctx = await setup()
    const image = await add(ctx, 'image')
    await expect(pool.query(`update product_images set media_kind = 'video' where id = $1`, [image.id])).rejects.toThrow()
    const video = await add(ctx, 'video')
    await expect(pool.query(`update product_images set media_kind = 'image' where id = $1`, [video.id])).rejects.toThrow()
  })

  it('counts a video toward the 24 limit', async () => {
    const ctx = await setup()
    for (let i = 0; i < 23; i++) await add(ctx, 'image')
    await add(ctx, 'video')
    await expect(add(ctx, 'video')).rejects.toMatchObject({ code: 'too_many_images' })
    await expect(add(ctx, 'image')).rejects.toBeInstanceOf(ProductError)
  })

  it('the first PHOTO is primary even after a video; a video is never primary and cannot be made primary', async () => {
    const ctx = await setup()
    const video = await add(ctx, 'video')
    const photo = await add(ctx, 'image')
    expect([video.isPrimary, photo.isPrimary]).toEqual([false, true])
    await expect(setPrimaryImage(db, { ...ctx.base, productId: ctx.product.id, imageId: video.id })).rejects.toMatchObject({ code: 'video_not_primary' })
  })

  it('deleting the primary photo promotes the next PHOTO, skipping a video; only videos left means no primary', async () => {
    const ctx = await setup()
    const photoA = await add(ctx, 'image')
    const video = await add(ctx, 'video')
    const photoB = await add(ctx, 'image')
    const afterFirst = await deleteProductImage(db, { ...ctx.base, productId: ctx.product.id, imageId: photoA.id })
    expect(afterFirst.images.map((i) => [i.id, i.isPrimary])).toEqual([[video.id, false], [photoB.id, true]])
    const afterSecond = await deleteProductImage(db, { ...ctx.base, productId: ctx.product.id, imageId: photoB.id })
    expect(afterSecond.images.map((i) => [i.id, i.isPrimary])).toEqual([[video.id, false]])
    const audit = (await pool.query(`select change from audit_logs where action = 'product.image.delete' order by occurred_at`)).rows
    expect(audit[0].change).toMatchObject({ kind: 'image' })
  })

  it('reorder works across photos and videos', async () => {
    const ctx = await setup()
    const a = await add(ctx, 'image')
    const v = await add(ctx, 'video')
    const r = await reorderProductImages(db, { ...ctx.base, productId: ctx.product.id, orderedImageIds: [v.id, a.id] })
    expect(r.images.map((i) => i.id)).toEqual([v.id, a.id])
  })

  it('setImageDerivatives never touches a video', async () => {
    const ctx = await setup()
    const video = await add(ctx, 'video')
    expect(await setImageDerivatives(db, { workspaceId: ctx.ws.id, imageId: video.id, variants: [], uploadState: 'failed' })).toBeNull()
    expect((await listProductImages(db, ctx.ws.id, ctx.product.id))[0]!.uploadState).toBe('uploaded')
  })
})

describe('media_kind on telegram_files', () => {
  it('defaults to image and refuses another word (telegram_files_media_kind_valid)', async () => {
    const ctx = await setup()
    const sub = randomUUID()
    await pool.query(`insert into telegram_submissions (id, workspace_id, chat_id, sender_id, state, product_id) values ($1, $2, 1, 2, 'collecting', $3)`, [sub, ctx.ws.id, ctx.product.id])
    const msg = randomUUID()
    await pool.query(`insert into telegram_messages (id, workspace_id, submission_id, update_id, chat_id, message_id) values ($1, $2, $3, 1, 1, 1)`, [msg, ctx.ws.id, sub])
    await pool.query(`insert into telegram_files (workspace_id, message_id, file_id) values ($1, $2, 'f1')`, [ctx.ws.id, msg])
    expect((await pool.query(`select media_kind from telegram_files`)).rows).toEqual([{ media_kind: 'image' }])
    await pool.query(`insert into telegram_files (workspace_id, message_id, file_id, media_kind) values ($1, $2, 'f2', 'video')`, [ctx.ws.id, msg])
    await expectDbError(pool.query(`insert into telegram_files (workspace_id, message_id, file_id, media_kind) values ($1, $2, 'f3', 'audio')`, [ctx.ws.id, msg]), { code: PG.check, constraint: 'telegram_files_media_kind_valid' })
  })
})
