// Mutation-testing additions (task C10): the audit envelopes, primary and ordering rules, and refusals of the image row functions.
import { randomUUID } from 'node:crypto'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import {
  addProductImage, createProduct, deleteProduct, deleteProductImage, getProduct, getProductImage, listProductImages, listProducts, reorderProductImages, schema as s, setImageDerivatives, setPrimaryImage,
} from '../src/index.ts'
import { allowSeveralWorkspaces, newAccount, newListing, newUser, newWorkspace, openDb, resetTables, restoreSingleWorkspace } from './helpers.ts'

const { db, pool, close } = openDb()
beforeAll(() => allowSeveralWorkspaces(pool))
afterAll(async () => {
  await resetTables(pool)
  await restoreSingleWorkspace(pool)
  await close()
})
beforeEach(() => resetTables(pool))

async function setup() {
  const ws = await newWorkspace(db)
  const user = await newUser(db)
  const base = { workspaceId: ws.id, actorUserId: user.id }
  const product = await createProduct(db, { ...base, originalTitle: 'Lamp', currency: 'EUR' })
  return { ws, user, base, product }
}
type Base = { workspaceId: string; actorUserId: string }
const add = (base: Base, productId: string, over: Partial<Parameters<typeof addProductImage>[1]> = {}) => {
  const imageId = randomUUID()
  return addProductImage(db, {
    ...base, productId, imageId, storageKey: `originals/${base.workspaceId}/${productId}/${imageId}.jpg`, sha256: 'b'.repeat(64), mime: 'image/jpeg', bytes: 100, uploadState: 'uploaded', variants: [], ...over,
  })
}
const audit = async (productId: string, action: string) =>
  (await pool.query('select action, target_type, target_id, actor_type, actor_user_id, correlation_id, change from audit_logs where target_id = $1 and action = $2 order by occurred_at, id', [productId, action])).rows
const version = async (productId: string) => (await pool.query('select version from products where id = $1', [productId])).rows[0].version as number

describe('addProductImage audit and state', () => {
  it.each([
    ['uploaded', 'image', 'ok'], ['pending', 'image', 'pending'], ['failed', 'image', 'failed'],
  ] as const)('an image that is %s audits derivatives %s', async (uploadState, mediaKind, derivatives) => {
    const { base, product, user } = await setup()
    const { image, productVersion } = await add(base, product.id, { uploadState, mediaKind, source: 'telegram', correlationId: 'c-1' })
    const rows = await audit(product.id, 'product.image.add')
    expect(rows).toEqual([{
      action: 'product.image.add', target_type: 'product', target_id: product.id, actor_type: 'user', actor_user_id: user.id, correlation_id: 'c-1',
      change: { imageId: image.id, kind: 'image', mime: 'image/jpeg', bytes: 100, sha256: 'b'.repeat(64), position: 0, primary: true, derivatives, productVersion, source: 'telegram' },
    }])
    expect(productVersion).toBe(2)
  })
  it('a video is appended without being primary and audits derivatives none', async () => {
    const { base, product } = await setup()
    const first = await add(base, product.id, { mediaKind: 'video', mime: 'video/mp4', uploadState: 'uploaded' })
    expect(first.image).toMatchObject({ isPrimary: false, mediaKind: 'video', position: 0 })
    const photo = await add(base, product.id)
    expect(photo.image).toMatchObject({ isPrimary: true, position: 1 })
    const [row] = await audit(product.id, 'product.image.add')
    expect(row.change).toMatchObject({ kind: 'video', derivatives: 'none', primary: false })
  })
  it('refuses more images than the limit with too_many_images and changes nothing', async () => {
    const { base, product } = await setup()
    await add(base, product.id)
    await add(base, product.id)
    await expect(add(base, product.id, { maxImages: 2 })).rejects.toThrow(expect.objectContaining({ code: 'too_many_images' }))
    expect((await listProductImages(db, base.workspaceId, product.id))).toHaveLength(2)
    expect(await version(product.id)).toBe(3)
    await expect(add(base, product.id, { maxImages: 3 })).resolves.toBeTruthy()
  })
  it('refuses an unknown product or another workspace\'s product', async () => {
    const { base, product } = await setup()
    const other = await newWorkspace(db)
    await expect(add(base, randomUUID())).rejects.toThrow(expect.objectContaining({ code: 'not_found' }))
    await expect(add({ ...base, workspaceId: other.id }, product.id)).rejects.toThrow(expect.objectContaining({ code: 'not_found' }))
  })
})

describe('setPrimaryImage', () => {
  it('moves the primary flag, bumps the version once and audits the previous primary', async () => {
    const { base, product } = await setup()
    const a = await add(base, product.id)
    const b = await add(base, product.id)
    const before = await version(product.id)
    const out = await setPrimaryImage(db, { ...base, productId: product.id, imageId: b.image.id, source: 'ui', correlationId: 'k' })
    expect(out.images.map((i) => [i.id, i.isPrimary])).toEqual([[a.image.id, false], [b.image.id, true]])
    expect(out.productVersion).toBe(before + 1)
    expect(await audit(product.id, 'product.image.set_primary')).toEqual([{
      action: 'product.image.set_primary', target_type: 'product', target_id: product.id, actor_type: 'user', actor_user_id: base.actorUserId, correlation_id: 'k',
      change: { imageId: b.image.id, previousPrimaryImageId: a.image.id, productVersion: before + 1, source: 'ui' },
    }])
  })
  it('does nothing (no version, no audit) when the image is already primary, and refuses a video or an unknown image', async () => {
    const { base, product } = await setup()
    const a = await add(base, product.id)
    const video = await add(base, product.id, { mediaKind: 'video', mime: 'video/mp4' })
    const before = await version(product.id)
    const out = await setPrimaryImage(db, { ...base, productId: product.id, imageId: a.image.id })
    expect(out.productVersion).toBe(before)
    expect(await audit(product.id, 'product.image.set_primary')).toEqual([])
    await expect(setPrimaryImage(db, { ...base, productId: product.id, imageId: video.image.id })).rejects.toThrow(expect.objectContaining({ code: 'video_not_primary' }))
    await expect(setPrimaryImage(db, { ...base, productId: product.id, imageId: randomUUID() })).rejects.toThrow(expect.objectContaining({ code: 'not_found' }))
  })
  it('records no previous primary when there was none', async () => {
    const { base, product } = await setup()
    const video = await add(base, product.id, { mediaKind: 'video', mime: 'video/mp4' })
    // a photo added afterwards is primary; remove the flag by deleting it and re-adding via a second photo
    const photo = await add(base, product.id)
    await pool.query('update product_images set is_primary = false where id = $1', [photo.image.id])
    await setPrimaryImage(db, { ...base, productId: product.id, imageId: photo.image.id })
    const [row] = await audit(product.id, 'product.image.set_primary')
    expect(row.change.previousPrimaryImageId).toBeNull()
    expect(video.image.isPrimary).toBe(false)
  })
})

describe('reorderProductImages', () => {
  it('writes the new positions, bumps the version once and audits before and after', async () => {
    const { base, product } = await setup()
    const [a, b, c] = [await add(base, product.id), await add(base, product.id), await add(base, product.id)]
    const ids = [c!.image.id, a!.image.id, b!.image.id]
    const before = await version(product.id)
    const out = await reorderProductImages(db, { ...base, productId: product.id, orderedImageIds: ids, source: 'ui' })
    expect(out.images.map((i) => [i.id, i.position])).toEqual([[ids[0], 0], [ids[1], 1], [ids[2], 2]])
    expect(out.images.find((i) => i.isPrimary)?.id).toBe(a!.image.id)
    expect(out.productVersion).toBe(before + 1)
    expect(await audit(product.id, 'product.image.reorder')).toEqual([expect.objectContaining({
      change: { before: [a!.image.id, b!.image.id, c!.image.id], after: ids, productVersion: before + 1, source: 'ui' },
    })])
  })
  it('an unchanged order is a no-op; a stale or invented set is refused', async () => {
    const { base, product } = await setup()
    const [a, b] = [await add(base, product.id), await add(base, product.id)]
    const before = await version(product.id)
    const same = await reorderProductImages(db, { ...base, productId: product.id, orderedImageIds: [a.image.id, b.image.id] })
    expect(same.productVersion).toBe(before)
    expect(await audit(product.id, 'product.image.reorder')).toEqual([])
    for (const ids of [[a.image.id], [a.image.id, a.image.id], [a.image.id, b.image.id, randomUUID()], [a.image.id, randomUUID()], []]) {
      await expect(reorderProductImages(db, { ...base, productId: product.id, orderedImageIds: ids })).rejects.toThrow(expect.objectContaining({ code: 'image_set_mismatch' }))
    }
    expect((await listProductImages(db, base.workspaceId, product.id)).map((i) => i.id)).toEqual([a.image.id, b.image.id])
  })
  it('a partly different order changes every position that moved', async () => {
    const { base, product } = await setup()
    const [a, b, c] = [await add(base, product.id), await add(base, product.id), await add(base, product.id)]
    const out = await reorderProductImages(db, { ...base, productId: product.id, orderedImageIds: [a.image.id, c.image.id, b.image.id] })
    expect(out.images.map((i) => i.id)).toEqual([a.image.id, c.image.id, b.image.id])
  })
})

describe('deleteProductImage', () => {
  it('removes the row, promotes the first remaining photo, renumbers, bumps the version and audits', async () => {
    const { base, product } = await setup()
    const video = await add(base, product.id, { mediaKind: 'video', mime: 'video/mp4' })
    const a = await add(base, product.id)
    const b = await add(base, product.id)
    const before = await version(product.id)
    const out = await deleteProductImage(db, { ...base, productId: product.id, imageId: a.image.id, source: 'ui' })
    expect(out.removed.id).toBe(a.image.id)
    expect(out.images.map((i) => [i.id, i.position, i.isPrimary])).toEqual([[video.image.id, 0, false], [b.image.id, 1, true]])
    expect(out.productVersion).toBe(before + 1)
    expect(await audit(product.id, 'product.image.delete')).toEqual([expect.objectContaining({
      target_type: 'product',
      change: { imageId: a.image.id, kind: 'image', mime: 'image/jpeg', bytes: 100, sha256: 'b'.repeat(64), wasPrimary: true, filesKept: true, productVersion: before + 1, source: 'ui' },
    })])
  })
  it('deleting a non-primary image keeps the primary and only renumbers what moved', async () => {
    const { base, product } = await setup()
    const [a, b, c] = [await add(base, product.id), await add(base, product.id), await add(base, product.id)]
    const out = await deleteProductImage(db, { ...base, productId: product.id, imageId: b.image.id })
    expect(out.images.map((i) => [i.id, i.position, i.isPrimary])).toEqual([[a.image.id, 0, true], [c.image.id, 1, false]])
  })
  it('deleting the primary image that is last promotes the first photo even though its position does not change', async () => {
    const { base, product } = await setup()
    const [a, b, c] = [await add(base, product.id), await add(base, product.id), await add(base, product.id)]
    await setPrimaryImage(db, { ...base, productId: product.id, imageId: c.image.id })
    const out = await deleteProductImage(db, { ...base, productId: product.id, imageId: c.image.id })
    expect(out.images.map((i) => [i.id, i.position, i.isPrimary])).toEqual([[a.image.id, 0, true], [b.image.id, 1, false]])
  })
  it('with only videos left nothing is primary; an unknown image is not_found', async () => {
    const { base, product } = await setup()
    const photo = await add(base, product.id)
    const video = await add(base, product.id, { mediaKind: 'video', mime: 'video/mp4' })
    const out = await deleteProductImage(db, { ...base, productId: product.id, imageId: photo.image.id })
    expect(out.images.map((i) => [i.id, i.isPrimary])).toEqual([[video.image.id, false]])
    await expect(deleteProductImage(db, { ...base, productId: product.id, imageId: randomUUID() })).rejects.toThrow(expect.objectContaining({ code: 'not_found' }))
  })
  it('detaches a Telegram file row that points at the image and marks it failed', async () => {
    const { base, product } = await setup()
    const photo = await add(base, product.id)
    const [sub] = await db.insert(s.telegramSubmissions).values({ workspaceId: base.workspaceId, chatId: 1n, senderId: 2n }).returning()
    const [msg] = await db.insert(s.telegramMessages).values({ workspaceId: base.workspaceId, submissionId: sub!.id, updateId: 1n, chatId: 1n, messageId: 1n }).returning()
    await db.insert(s.telegramFiles).values({ workspaceId: base.workspaceId, messageId: msg!.id, fileId: 'f', productImageId: photo.image.id, downloadState: 'downloaded' })
    await deleteProductImage(db, { ...base, productId: product.id, imageId: photo.image.id })
    const rows = (await pool.query('select product_image_id, download_state, last_error, version from telegram_files')).rows
    expect(rows).toEqual([{ product_image_id: null, download_state: 'failed', last_error: 'image_deleted', version: 2 }])
  })
})

describe('setImageDerivatives and getProductImage', () => {
  it('sets variants and state for an image, scoped by workspace, without a version bump or audit', async () => {
    const { base, product, ws } = await setup()
    const photo = await add(base, product.id, { uploadState: 'pending' })
    const before = await version(product.id)
    const variant = { variant: 'thumb', key: `derivatives/${ws.id}/${product.id}/${photo.image.id}/thumb.jpg`, mime: 'image/jpeg' as const, width: 4, height: 4, bytes: 10, sha256: 'c'.repeat(64), recipe: 'v1|x' }
    const row = await setImageDerivatives(db, { workspaceId: ws.id, imageId: photo.image.id, variants: [variant], uploadState: 'uploaded' })
    expect(row).toMatchObject({ id: photo.image.id, uploadState: 'uploaded' })
    expect(row!.variants).toEqual([variant])
    expect(await version(product.id)).toBe(before)
    expect(await audit(product.id, 'product.image.derivatives')).toEqual([])
    const other = await newWorkspace(db)
    expect(await setImageDerivatives(db, { workspaceId: other.id, imageId: photo.image.id, variants: [], uploadState: 'failed' })).toBeNull()
    expect((await getProductImage(db, ws.id, photo.image.id))?.uploadState).toBe('uploaded')
    expect(await getProductImage(db, other.id, photo.image.id)).toBeNull()
  })
  it('onlyIfNotUploaded never touches an uploaded image, and videos are never touched', async () => {
    const { base, product, ws } = await setup()
    const done = await add(base, product.id, { uploadState: 'uploaded' })
    const pending = await add(base, product.id, { uploadState: 'pending' })
    const video = await add(base, product.id, { mediaKind: 'video', mime: 'video/mp4' })
    expect(await setImageDerivatives(db, { workspaceId: ws.id, imageId: done.image.id, variants: [], uploadState: 'failed', onlyIfNotUploaded: true })).toBeNull()
    expect((await getProductImage(db, ws.id, done.image.id))?.uploadState).toBe('uploaded')
    expect(await setImageDerivatives(db, { workspaceId: ws.id, imageId: pending.image.id, variants: [], uploadState: 'failed', onlyIfNotUploaded: true })).toMatchObject({ uploadState: 'failed' })
    expect(await setImageDerivatives(db, { workspaceId: ws.id, imageId: done.image.id, variants: [], uploadState: 'failed' })).toMatchObject({ uploadState: 'failed' })
    expect(await setImageDerivatives(db, { workspaceId: ws.id, imageId: video.image.id, variants: [], uploadState: 'failed' })).toBeNull()
    await expect(setImageDerivatives(db, { workspaceId: ws.id, imageId: done.image.id, variants: [{ nope: 1 } as never], uploadState: 'uploaded' })).rejects.toThrow()
  })
})


describe('deleteProduct (task H08, decision #145)', () => {
  it('hides the product, removes every image and video row, returns every storage key, and audits one event without titles or keys', async () => {
    const { base, product } = await setup()
    const a = await add(base, product.id)
    const v = await add(base, product.id, { mediaKind: 'video', mime: 'video/mp4' })
    const r = await deleteProduct(db, { ...base, productId: product.id, correlationId: 'c-9' })
    expect(r.imageCount).toBe(2)
    expect(r.bytes).toBe(200)
    expect(r.storageKeys).toEqual(expect.arrayContaining([a.image.storageKey, v.image.storageKey]))
    expect(await listProductImages(db, base.workspaceId, product.id)).toEqual([])
    expect(await getProduct(db, base.workspaceId, product.id)).toBeNull()
    for (const archived of ['exclude', 'include', 'only'] as const) expect((await listProducts(db, base.workspaceId, { archived })).total).toBe(0)
    const row = (await pool.query('select deleted_at, archived_at from products where id = $1', [product.id])).rows[0]
    expect([row.deleted_at !== null, row.archived_at !== null]).toEqual([true, true])
    const [event] = await audit(product.id, 'product.delete')
    expect(event.change).toEqual({ imageCount: 2, videoCount: 1, bytes: 200, wasArchived: false })
    expect(JSON.stringify(event)).not.toMatch(/originals|Lamp/)
  })

  it('returns the derivative keys too', async () => {
    const { base, product } = await setup()
    const { image } = await add(base, product.id)
    const derivative = `derivatives/${base.workspaceId}/${product.id}/${image.id}/thumb-320.webp`
    await pool.query(`update product_images set variants = $2::jsonb where id = $1`, [image.id, JSON.stringify([{ name: 'thumb-320', key: derivative }])])
    expect((await deleteProduct(db, { ...base, productId: product.id })).storageKeys).toEqual([image.storageKey, derivative])
  })

  it('a second delete, an unknown product and another workspace\'s product are not_found, and the other product is untouched', async () => {
    const { base, product } = await setup()
    await deleteProduct(db, { ...base, productId: product.id })
    await expect(deleteProduct(db, { ...base, productId: product.id })).rejects.toThrow(expect.objectContaining({ code: 'not_found' }))
    await expect(deleteProduct(db, { ...base, productId: randomUUID() })).rejects.toThrow(expect.objectContaining({ code: 'not_found' }))
    const other = await newWorkspace(db)
    const p2 = await createProduct(db, { workspaceId: other.id, actorUserId: base.actorUserId, originalTitle: 'Other', currency: 'EUR' })
    await expect(deleteProduct(db, { ...base, productId: p2.id })).rejects.toThrow(expect.objectContaining({ code: 'not_found' }))
    expect(await getProduct(db, other.id, p2.id)).not.toBeNull()
  })

  it('archiving alone never touches media; deleting an archived product keeps its archive time and records that it was archived', async () => {
    const { base, product } = await setup()
    await add(base, product.id)
    await pool.query(`update products set archived_at = '2026-01-01T00:00:00Z' where id = $1`, [product.id])
    expect(await listProductImages(db, base.workspaceId, product.id)).toHaveLength(1)
    await deleteProduct(db, { ...base, productId: product.id })
    const row = (await pool.query('select archived_at from products where id = $1', [product.id])).rows[0]
    expect(new Date(row.archived_at).toISOString()).toBe('2026-01-01T00:00:00.000Z')
    expect((await audit(product.id, 'product.delete'))[0]!.change).toMatchObject({ wasArchived: true })
  })

  it('refuses a product with a live, wanted-live or mid-operation listing (product_listed) and changes nothing; an ended listing does not block', async () => {
    const { base, product } = await setup()
    await add(base, product.id)
    const account = await newAccount(db, base.workspaceId)
    const listing = await newListing(db, base.workspaceId, product.id, account.id, { desiredState: 'active', observedState: 'active' })
    await expect(deleteProduct(db, { ...base, productId: product.id })).rejects.toThrow(expect.objectContaining({ code: 'product_listed' }))
    expect(await listProductImages(db, base.workspaceId, product.id)).toHaveLength(1)
    expect(await getProduct(db, base.workspaceId, product.id)).not.toBeNull()
    await pool.query(`update listings set desired_state = 'inactive', observed_state = 'inactive' where id = $1`, [listing.id])
    await expect(deleteProduct(db, { ...base, productId: product.id })).resolves.toMatchObject({ imageCount: 1 })
  })

  it('keeps the stock ledger intact (it is immutable) and the SKU stays taken', async () => {
    const { base, product } = await setup()
    const before = (await pool.query('select count(*)::int n from inventory_movements where product_id = $1', [product.id])).rows[0].n
    await deleteProduct(db, { ...base, productId: product.id })
    expect((await pool.query('select count(*)::int n from inventory_movements where product_id = $1', [product.id])).rows[0].n).toBe(before)
    await expect(createProduct(db, { ...base, originalTitle: 'Again', currency: 'EUR', sku: product.sku } as never)).rejects.toBeTruthy()
  })
})
