// Mutation-testing additions (task C10): the serve route's exact answers (variants, Range, If-Range, 304, downloads) and the upload refusals.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { sql } from 'drizzle-orm'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getDb } from '@marketplace/db'
import { FilesystemStorage, MAX_RANGE_BYTES, StorageError, type Storage } from '@marketplace/storage'
import { serveImageCore, uploadProductImageCore, uploadProductVideoCore, type ImageDeps } from '../src/server/images.core'
import { createProductCore, type Ctx } from '../src/server/products.core'
import { createProductInput } from '../src/server/product-schemas'
import { makeVideo } from '../../../packages/storage/test/video-fixtures'
import { fixture, resetAll, restoreSingleWorkspace, seedOwner } from './product-test-helpers'

const db = getDb()
const root = mkdtempSync(join(tmpdir(), 'mm-img-'))
let storage: Storage
let deps: ImageDeps
let ctx: Ctx
let productId: string
let n = 0
beforeEach(async () => {
  await resetAll()
  ctx = await seedOwner()
  storage = new FilesystemStorage(join(root, `run-${++n}`))
  deps = { db, storage }
  productId = (await createProductCore(db, ctx, createProductInput.parse({ originalTitle: 'Brass Lamp', currency: 'EUR' }))).product.id
})
afterAll(async () => {
  await restoreSingleWorkspace()
  rmSync(root, { recursive: true, force: true })
})

const read = async (s: Readable) => {
  const parts: Buffer[] = []
  for await (const c of s) parts.push(c as Buffer)
  return Buffer.concat(parts)
}
const video = (bytes: Uint8Array) => Readable.from([bytes], { objectMode: false }) as AsyncIterable<Uint8Array>
const upImage = async (name = 'photo.jpg') => (await uploadProductImageCore(deps, ctx, productId, fixture(name))).image
const upVideo = async (size = 4096) => (await uploadProductVideoCore(deps, ctx, productId, video(makeVideo('mp4', size)), 1 << 20)).image
const open: Readable[] = []
afterEach(async () => {
  // Every stream a serve call returned is closed explicitly (an unclosed file handle is an error in Node 26).
  await Promise.all(open.splice(0).map(async (s) => { s.destroy(); await new Promise((r) => setImmediate(r)) }))
})
const ok = (r: Awaited<ReturnType<typeof serveImageCore>>) => {
  expect(r.status === 200 || r.status === 206).toBe(true)
  const withStream = r as Extract<typeof r, { stream: Readable }>
  open.push(withStream.stream)
  return withStream
}

describe('serving an image', () => {
  it('answers 404 for a malformed id, a malformed variant, an unknown id and an unknown variant', async () => {
    const img = await upImage()
    for (const [id, variant] of [['nope', 'original'], [img.id.toUpperCase(), 'original'], [`${img.id}x`, 'original'], [img.id, 'A'], [img.id, '-x'], [img.id, 'x'.repeat(33)], [img.id, 'thumb/../x'], [img.id, 'nope-1'], ['00000000-0000-4000-8000-000000000000', 'original']] as const) {
      expect(await serveImageCore(deps, ctx, id, variant), `${id} ${variant}`).toEqual({ status: 404 })
    }
  })
  it('serves the original and each derivative with the exact headers of the row', async () => {
    const img = await upImage()
    const original = ok(await serveImageCore(deps, ctx, img.id, 'original'))
    expect(original.status).toBe(200)
    expect(original.headers).toMatchObject({ 'Content-Type': 'image/jpeg', 'X-Content-Type-Options': 'nosniff', 'Content-Disposition': 'inline', ETag: `"${img.sha256}"` })
    expect((await read(original.stream)).length).toBe(img.bytes)
    expect(original.headers['Content-Length']).toBe(String(img.bytes))
    const variants = (img.variants as Array<{ variant: string; bytes: number }>)
    expect(variants.length).toBeGreaterThan(0)
    for (const v of variants) {
      const r = ok(await serveImageCore(deps, ctx, img.id, v.variant))
      expect(r.headers['Content-Length']).toBe(String(v.bytes))
      expect((await read(r.stream)).length).toBe(v.bytes)
    }
  })
  it('refuses a derivative whose key lies outside the image\'s own prefix', async () => {
    const img = await upImage()
    await db.execute(sql`update product_images set variants = jsonb_set(variants, '{0,key}', '"derivatives/other/other/other/thumb-320.jpg"'::jsonb) where id = ${img.id}`)
    const name = (img.variants as Array<{ variant: string }>)[0]!.variant
    expect(await serveImageCore(deps, ctx, img.id, name)).toEqual({ status: 404 })
  })
  it('a Range header is ignored for images', async () => {
    const img = await upImage()
    const r = ok(await serveImageCore(deps, ctx, img.id, 'original', null, { range: 'bytes=0-9' }))
    expect(r.status).toBe(200)
    expect((await read(r.stream)).length).toBe(img.bytes)
  })
  it('answers 304 without a body length for a matching ETag (also weak, also in a list), and 200 for another', async () => {
    const img = await upImage()
    const etag = `"${img.sha256}"`
    for (const header of [etag, `W/${etag}`, `"other", ${etag}`, ` ${etag} `]) {
      const r = await serveImageCore(deps, ctx, img.id, 'original', header)
      expect(r.status, header).toBe(304)
      expect('Content-Length' in (r as { headers: Record<string, string> }).headers).toBe(false)
      expect((r as { headers: Record<string, string> }).headers.ETag).toBe(etag)
    }
    for (const header of ['"other"', '', 'W/"other"', `${etag}x`, null, undefined]) expect(ok(await serveImageCore(deps, ctx, img.id, 'original', header)).status, String(header)).toBe(200)
  })
  it('downloads under a UTC-dated, slugged name, with a collision suffix for a second image of the same second', async () => {
    const a = await upImage()
    const r = ok(await serveImageCore(deps, ctx, a.id, 'original', null, { download: true }))
    expect(r.headers['Content-Disposition']).toMatch(/^attachment; filename="\d{4}-\d{2}-\d{2}-\d{6}-brass-lamp\.jpg"$/)
    const b = await upImage('photo.png')
    await db.execute(sql`update product_images set created_at = (select created_at from product_images where id = ${a.id}) where id = ${b.id}`)
    const second = ok(await serveImageCore(deps, ctx, b.id, 'original', null, { download: true }))
    expect(second.headers['Content-Disposition']).toMatch(/-brass-lamp(-2)?\.png"$/)
    expect(ok(await serveImageCore(deps, ctx, a.id, 'original')).headers['Content-Disposition']).toBe('inline')
  })
  it('a missing stored file is a 404, any other storage failure is rethrown', async () => {
    const img = await upImage()
    const failing = (code: StorageError['code']) => ({ ...deps, storage: { get: vi.fn().mockRejectedValue(new StorageError(code)) } as unknown as Storage })
    for (const code of ['not_found', 'invalid_key', 'escape_attempt'] as const) expect(await serveImageCore(failing(code), ctx, img.id, 'original')).toEqual({ status: 404 })
    await expect(serveImageCore(failing('io_error'), ctx, img.id, 'original')).rejects.toMatchObject({ code: 'io_error' })
    await expect(serveImageCore({ ...deps, storage: { get: vi.fn().mockRejectedValue(new Error('boom')) } as unknown as Storage }, ctx, img.id, 'original')).rejects.toThrow('boom')
  })
})

describe('serving a video', () => {
  it('only the original exists, and Range answers 206 with Content-Range, 416 with fixed headers', async () => {
    const v = await upVideo(4096)
    expect(await serveImageCore(deps, ctx, v.id, 'thumb-320')).toEqual({ status: 404 })
    const whole = ok(await serveImageCore(deps, ctx, v.id, 'original'))
    expect(whole.status).toBe(200)
    expect(whole.headers['Accept-Ranges']).toBe('bytes')
    const part = ok(await serveImageCore(deps, ctx, v.id, 'original', null, { range: 'bytes=10-19' }))
    expect(part.status).toBe(206)
    expect(part.headers).toMatchObject({ 'Content-Range': 'bytes 10-19/4096', 'Content-Length': '10' })
    expect((await read(part.stream)).length).toBe(10)
    const bad = await serveImageCore(deps, ctx, v.id, 'original', null, { range: 'bytes=9999-' })
    expect(bad).toEqual({ status: 416, headers: { 'Content-Range': 'bytes */4096', 'Content-Length': '0', 'X-Content-Type-Options': 'nosniff', 'Cache-Control': 'private, max-age=0, must-revalidate' } })
    expect((await serveImageCore(deps, ctx, v.id, 'original', null, { range: 'bytes=0-1,5-6' })).status).toBe(416)
    expect(MAX_RANGE_BYTES).toBeGreaterThan(4096)
  })
  it('If-Range with another validator ignores the Range; a matching one keeps it; a Range suppresses the 304', async () => {
    const v = await upVideo(4096)
    const etag = `"${v.sha256}"`
    const ignored = ok(await serveImageCore(deps, ctx, v.id, 'original', null, { range: 'bytes=0-9', ifRange: '"other"' }))
    expect(ignored.status).toBe(200)
    const kept = ok(await serveImageCore(deps, ctx, v.id, 'original', null, { range: 'bytes=0-9', ifRange: ` ${etag} ` }))
    expect(kept.status).toBe(206)
    expect(ok(await serveImageCore(deps, ctx, v.id, 'original', etag, { range: 'bytes=0-9' })).status).toBe(206)
    expect((await serveImageCore(deps, ctx, v.id, 'original', etag)).status).toBe(304)
    const noRange = ok(await serveImageCore(deps, ctx, v.id, 'original', null, { ifRange: '"other"' }))
    expect(noRange.status).toBe(200)
  })
  it('downloads a video under a .mp4 name', async () => {
    const v = await upVideo(2048)
    const r = ok(await serveImageCore(deps, ctx, v.id, 'original', null, { download: true }))
    expect(r.headers['Content-Disposition']).toMatch(/-brass-lamp\.mp4"$/)
  })
})

describe('upload refusals', () => {
  it('unknown product, too many images, unreadable image and over-long video are refused with stable codes', async () => {
    await expect(uploadProductImageCore(deps, ctx, '00000000-0000-4000-8000-000000000000', fixture('photo.jpg'))).rejects.toMatchObject({ code: 'not_found' })
    await expect(uploadProductImageCore(deps, ctx, productId, new TextEncoder().encode('<svg/>'))).rejects.toMatchObject({ message: 'image_unsupported_type', status: 415 })
    await expect(uploadProductVideoCore(deps, ctx, productId, video(new TextEncoder().encode('not a video at all')), 1 << 20)).rejects.toMatchObject({ message: 'video_unsupported_type' })
    await expect(uploadProductVideoCore(deps, ctx, productId, video(makeVideo('mp4', 4096)), 1000)).rejects.toMatchObject({ message: 'video_too_large', status: 413 })
    await expect(uploadProductVideoCore(deps, ctx, '00000000-0000-4000-8000-000000000000', video(makeVideo('mp4', 4096)), 1 << 20)).rejects.toMatchObject({ code: 'not_found' })
    for (let i = 0; i < 24; i++) await db.execute(sql`insert into product_images (id, workspace_id, product_id, storage_key, sha256, mime, bytes, position, is_primary, upload_state, variants, media_kind) values (gen_random_uuid(), ${ctx.workspace.id}, ${productId}, ${`originals/x/${i}.jpg`}, ${'a'.repeat(64)}, 'image/jpeg', 1, ${i}, false, 'uploaded', '[]'::jsonb, 'image')`)
    await expect(uploadProductImageCore(deps, ctx, productId, fixture('photo.jpg'))).rejects.toMatchObject({ code: 'too_many_images' })
    await expect(uploadProductVideoCore(deps, ctx, productId, video(makeVideo('mp4', 4096)), 1 << 20)).rejects.toMatchObject({ code: 'too_many_images' })
  })
})
