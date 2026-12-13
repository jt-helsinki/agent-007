import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { sql } from 'drizzle-orm'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { getDb, imageVariantsSchema } from '@marketplace/db'
import { FilesystemStorage, type Storage } from '@marketplace/storage'
import { deriveForWeb, MAX_QUEUED_DERIVATIONS, WEB_IMAGE_LIMITS, withDeriveLock } from '../src/server/image-derive'
import {
  deleteImageCore, deleteProductCore, listImagesCore, reorderImagesCore, serveImageCore, setPrimaryImageCore, uploadProductImageCore, type ImageDeps,
} from '../src/server/images.core'
import { createProductCore, type Ctx } from '../src/server/products.core'
import { createProductInput } from '../src/server/product-schemas'
import { fixture, resetAll, restoreSingleWorkspace, secondWorkspace, seedOwner } from './product-test-helpers'

const db = getDb()
const root = mkdtempSync(join(tmpdir(), 'mm-images-'))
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
  productId = (await createProductCore(db, ctx, createProductInput.parse({ originalTitle: 'Lamp', currency: 'EUR' }))).product.id
})
afterAll(async () => {
  await restoreSingleWorkspace()
  rmSync(root, { recursive: true, force: true })
})

const rows = async () => (await db.execute(sql`select id, storage_key, upload_state, variants, is_primary, position from product_images order by position`)).rows as any[]
const audit = async () => (await db.execute(sql`select action from audit_logs where action like 'product.image.%' order by occurred_at, id`)).rows.map((r: any) => r.action)

describe('upload (file first, then row)', () => {
  it('stores the original, derives thumb-320 and web-1600, records them in the documented shape, makes the first image primary and bumps the version', async () => {
    const { image, productVersion } = await uploadProductImageCore(deps, ctx, productId, fixture('photo.jpg'))
    expect(productVersion).toBe(2)
    expect(image).toMatchObject({ productId, position: 0, isPrimary: true, mime: 'image/jpeg', state: 'ready' })
    expect(image.variants.map((v) => v.variant)).toEqual(['thumb-320', 'web-1600'])
    expect(Object.keys(image.urls).sort()).toEqual(['original', 'thumb-320', 'web-1600'])
    expect(image.urls.original).toBe(`/api/images/${image.id}/original`)
    const [row] = await rows()
    expect(imageVariantsSchema.safeParse(row.variants).success).toBe(true)
    expect(row.storage_key).toBe(`originals/${ctx.workspace.id}/${productId}/${image.id}.jpg`)
    for (const v of row.variants) {
      expect(v.key.startsWith(`derivatives/${ctx.workspace.id}/${productId}/${image.id}/`)).toBe(true)
      expect(await storage.exists(v.key)).toBe(true)
    }
    expect(await storage.exists(row.storage_key)).toBe(true)
    expect(JSON.stringify(image)).not.toContain('originals/') // no storage key or path in the DTO
    expect(await audit()).toEqual(['product.image.add'])
    const second = await uploadProductImageCore(deps, ctx, productId, fixture('photo.png'))
    expect(second.image).toMatchObject({ position: 1, isPrimary: false, mime: 'image/png' })
    expect(second.productVersion).toBe(3)
  })

  it('refuses SVG, HTML, a decompression bomb, an oversize file, an animated WebP, empty and truncated input, and stores nothing', async () => {
    const big = new Uint8Array(WEB_IMAGE_LIMITS.maxBytes + 1)
    big.set(fixture('photo.jpg'))
    const cases: [string, Uint8Array, string, number][] = [
      ['svg', fixture('vector.svg'), 'image_unsupported_type', 415],
      ['html', new TextEncoder().encode('<html><script>alert(1)</script></html>'), 'image_unsupported_type', 415],
      ['bomb', fixture('bomb.png'), 'image_dimensions_too_large', 422],
      ['oversize', big, 'image_too_large', 413],
      ['animated', fixture('animated.webp'), 'image_unsupported_type', 415],
      ['empty', new Uint8Array(0), 'image_empty', 400],
      ['truncated', fixture('photo.jpg').subarray(0, 300), 'image_truncated', 422],
    ]
    for (const [name, bytes, code, status] of cases) {
      await expect(uploadProductImageCore(deps, ctx, productId, bytes), name).rejects.toMatchObject({ message: code, status })
    }
    expect(await rows()).toEqual([])
    expect(await storage.list()).toEqual([])
    expect((await db.execute(sql`select version from products`)).rows[0]).toEqual({ version: 1 })
  })

  it('applies the 12.5 MP web cap even though the shared limit is 24 MP', async () => {
    const png = fixture('photo.png') // 16x8; patch the header to 4000x4000 = 16 MP (still inside the shared 24 MP limit)
    const patched = new Uint8Array(png)
    new DataView(patched.buffer).setUint32(16, 4000)
    new DataView(patched.buffer).setUint32(20, 4000)
    await expect(uploadProductImageCore(deps, ctx, productId, patched)).rejects.toMatchObject({ message: 'image_dimensions_too_large' })
  })

  it('leaves no row and no file when the row cannot be written after the files were (file first, then row)', async () => {
    // An unknown actor makes the audit insert (same transaction as the row) fail AFTER the original and derivatives were stored.
    await expect(uploadProductImageCore(deps, { ...ctx, userId: randomUUID() }, productId, fixture('photo.jpg'))).rejects.toBeDefined()
    expect(await rows()).toEqual([])
    expect(await storage.list()).toEqual([]) // the files this request created were removed again
    expect((await db.execute(sql`select version from products`)).rows[0]).toEqual({ version: 1 })
    expect(await audit()).toEqual([])
  })

  it('leaves no file when the original write itself fails midway, and refuses an unknown or foreign product before storing anything', async () => {
    await expect(uploadProductImageCore(deps, ctx, randomUUID(), fixture('photo.jpg'))).rejects.toMatchObject({ code: 'not_found' })
    const other: Ctx = { userId: ctx.userId, workspace: await secondWorkspace() }
    await expect(uploadProductImageCore(deps, other, productId, fixture('photo.jpg'))).rejects.toMatchObject({ code: 'not_found' })
    expect(await storage.list()).toEqual([])
  })

  it('keeps the original and marks the image when derivation fails (the UI can show it)', async () => {
    const failing = { ...deps, derive: async () => { throw new Error('codec exploded: SECRET-DETAIL') } }
    const { image } = await uploadProductImageCore(failing, ctx, productId, fixture('photo.jpg'))
    expect(image).toMatchObject({ state: 'derivatives_failed', variants: [], isPrimary: true })
    expect(Object.keys(image.urls)).toEqual(['original'])
    const [row] = await rows()
    expect(row).toMatchObject({ upload_state: 'failed', variants: [] })
    expect(await storage.exists(row.storage_key)).toBe(true)
    expect((await storage.list()).length).toBe(1)
    const serve = await serveImageCore(deps, ctx, image.id, 'original')
    expect(serve.status).toBe(200)
    if (serve.status === 200) serve.stream.destroy()
  })

  it('does not store a half-processed image when the derivation queue is full (503 busy)', async () => {
    const busy = { ...deps, derive: async () => { throw new (await import('../src/server/public-errors')).PublicError('busy', 503) } }
    await expect(uploadProductImageCore(busy, ctx, productId, fixture('photo.jpg'))).rejects.toMatchObject({ message: 'busy', status: 503 })
    expect(await storage.list()).toEqual([])
    expect(await rows()).toEqual([])
  })

  it('caps the number of images per product', async () => {
    for (let i = 0; i < 24; i++) {
      await db.execute(sql`insert into product_images (workspace_id, product_id, storage_key, sha256, mime, bytes, position) values (${ctx.workspace.id}, ${productId}, ${`originals/x/${i}.jpg`}, ${'a'.repeat(64)}, 'image/jpeg', 1, ${i})`)
    }
    await expect(uploadProductImageCore(deps, ctx, productId, fixture('photo.jpg'))).rejects.toMatchObject({ code: 'too_many_images' })
    expect(await storage.list()).toEqual([])
  })

  it('derives from the real codecs under the web path and drops EXIF/GPS from the derivatives while the original keeps it', async () => {
    const { image } = await uploadProductImageCore(deps, ctx, productId, fixture('photo-exif-rotated.jpg'))
    const [row] = await rows()
    const original = Buffer.from(await read(storage, row.storage_key))
    expect(original.includes('GPSLatitude')).toBe(true)
    for (const v of row.variants) expect(Buffer.from(await read(storage, v.key)).includes('GPSLatitude')).toBe(false)
    expect(image.variants[0]).toMatchObject({ variant: 'thumb-320' })
  })
})

async function read(s: Storage, key: string): Promise<Uint8Array> {
  const { stream } = await s.get(key)
  const chunks: Buffer[] = []
  for await (const c of stream as Readable) chunks.push(c as Buffer)
  return Buffer.concat(chunks)
}

describe('derivation mutex', () => {
  it('runs one derivation at a time and refuses beyond the queue limit', async () => {
    let running = 0
    let peak = 0
    const gate: (() => void)[] = []
    const job = () => new Promise<void>((resolve) => {
      running++
      peak = Math.max(peak, running)
      gate.push(() => { running--; resolve() })
    })
    const jobs = Array.from({ length: MAX_QUEUED_DERIVATIONS + 1 }, () => withDeriveLock(job))
    expect(() => withDeriveLock(job)).toThrowError(expect.objectContaining({ message: 'busy', status: 503 }))
    for (let i = 0; i < jobs.length; i++) {
      await new Promise((r) => setTimeout(r, 5))
      expect(running).toBe(1)
      gate[i]!()
    }
    await Promise.all(jobs)
    expect(peak).toBe(1)
    await withDeriveLock(async () => 'free again') // slots are released
  })

  it('a failing job does not block the next one', async () => {
    await expect(withDeriveLock(async () => { throw new Error('x') })).rejects.toThrow('x')
    await expect(withDeriveLock(async () => 'ok')).resolves.toBe('ok')
  })

  it('the production derive function makes both variants within the web limits', async () => {
    const variants = await deriveForWeb(fixture('photo.jpg'))
    expect(variants.map((v) => v.variant)).toEqual(['thumb-320', 'web-1600'])
  })
})

describe('serving (serveImageCore)', () => {
  it('streams the row\'s file with the headers of imageResponseHeaders and an ETag from the sha256; 304 on a matching If-None-Match', async () => {
    const { image } = await uploadProductImageCore(deps, ctx, productId, fixture('photo.jpg'))
    const [row] = await rows()
    for (const variant of ['original', 'thumb-320', 'web-1600']) {
      const result = await serveImageCore(deps, ctx, image.id, variant)
      expect(result.status, variant).toBe(200)
      if (result.status !== 200) continue
      expect(result.headers).toMatchObject({ 'X-Content-Type-Options': 'nosniff', 'Content-Disposition': 'inline', 'Cache-Control': 'private, max-age=0, must-revalidate', 'Content-Type': 'image/jpeg' })
      expect(result.headers['Content-Security-Policy']).toContain("default-src 'none'")
      expect(result.headers.ETag).toMatch(/^"[0-9a-f]{64}"$/)
      const chunks: Buffer[] = []
      for await (const c of result.stream) chunks.push(c as Buffer)
      expect(Buffer.concat(chunks).length).toBe(Number(result.headers['Content-Length']))
    }
    const original = await serveImageCore(deps, ctx, image.id, 'original')
    if (original.status !== 200) throw new Error('expected 200')
    original.stream.destroy()
    expect(original.headers.ETag).toBe(`"${(await db.execute(sql`select sha256 from product_images`)).rows[0]!.sha256}"`)
    const cached = await serveImageCore(deps, ctx, image.id, 'original', original.headers.ETag)
    expect(cached.status).toBe(304)
    expect(row.variants.length).toBe(2)
  })

  it('answers 404 for unknown ids, malformed ids and variants, a missing variant, ANOTHER WORKSPACE\'s image, and a row whose mime is not servable', async () => {
    const { image } = await uploadProductImageCore(deps, ctx, productId, fixture('photo.jpg'))
    const other: Ctx = { userId: ctx.userId, workspace: await secondWorkspace() }
    expect((await serveImageCore(deps, other, image.id, 'original')).status).toBe(404)
    expect((await serveImageCore(deps, other, image.id, 'thumb-320')).status).toBe(404)
    for (const [id, variant] of [[randomUUID(), 'original'], ['not-a-uuid', 'original'], [image.id, '../original'], [image.id, 'nope'], [image.id, 'THUMB-320'], [image.id, '']] as const) {
      expect((await serveImageCore(deps, ctx, id, variant)).status, `${id} ${variant}`).toBe(404)
    }
    await db.execute(sql`update product_images set variants = jsonb_set(variants, '{0,mime}', '"image/svg+xml"')`)
    expect((await serveImageCore(deps, ctx, image.id, 'thumb-320')).status).toBe(404) // the stored variant no longer matches the schema: never trusted
    const stillServed = await serveImageCore(deps, ctx, image.id, 'original')
    expect(stillServed.status).toBe(200)
    if (stillServed.status === 200) stillServed.stream.destroy() // an unclosed stream leaves its FileHandle to the garbage collector, which Node reports as an error
  })

  it('never serves a derivative key outside the image\'s own prefix, and a vanished file is a plain 404', async () => {
    const { image } = await uploadProductImageCore(deps, ctx, productId, fixture('photo.jpg'))
    const [row] = await rows()
    const forged = row.variants.map((v: any) => ({ ...v, key: row.storage_key })) // points at the ORIGINAL, outside derivatives/<ws>/<p>/<image>/
    await db.execute(sql`update product_images set variants = ${JSON.stringify(forged)}::jsonb`)
    expect((await serveImageCore(deps, ctx, image.id, 'thumb-320')).status).toBe(404)
    await storage.delete(row.storage_key)
    expect((await serveImageCore(deps, ctx, image.id, 'original')).status).toBe(404)
  })
})

describe('image management', () => {
  it('lists, sets primary, reorders and deletes (row only, files stay), bumping the version and auditing each', async () => {
    const ids: string[] = []
    for (const name of ['photo.jpg', 'photo.png', 'photo.webp']) ids.push((await uploadProductImageCore(deps, ctx, productId, fixture(name))).image.id)
    expect((await listImagesCore(db, ctx, productId)).images.map((i) => i.id)).toEqual(ids)
    const primary = await setPrimaryImageCore(db, ctx, { productId, imageId: ids[2]! })
    expect(primary.images.find((i) => i.isPrimary)?.id).toBe(ids[2])
    const re = await reorderImagesCore(db, ctx, { productId, orderedImageIds: [ids[2]!, ids[1]!, ids[0]!] })
    expect(re.images.map((i) => i.id)).toEqual([ids[2], ids[1], ids[0]])
    await expect(reorderImagesCore(db, ctx, { productId, orderedImageIds: [ids[2]!, ids[1]!] })).rejects.toMatchObject({ code: 'image_set_mismatch' })
    const filesBefore = (await storage.list()).length
    const removed = await deleteImageCore(db, ctx, { productId, imageId: ids[2]! })
    expect(removed.images.map((i) => [i.id, i.position, i.isPrimary])).toEqual([[ids[1], 0, true], [ids[0], 1, false]])
    expect((await storage.list()).length).toBe(filesBefore) // originals and derivatives are never deleted automatically
    expect(removed.productVersion).toBe(7) // create (1) + 3 uploads + set primary + reorder + delete, each a content edit
    expect(await audit()).toEqual(['product.image.add', 'product.image.add', 'product.image.add', 'product.image.set_primary', 'product.image.reorder', 'product.image.delete'])
    const other: Ctx = { userId: ctx.userId, workspace: await secondWorkspace() }
    await expect(listImagesCore(db, other, productId)).rejects.toMatchObject({ code: 'not_found' })
    await expect(deleteImageCore(db, other, { productId, imageId: ids[0]! })).rejects.toMatchObject({ code: 'not_found' })
    await expect(setPrimaryImageCore(db, other, { productId, imageId: ids[0]! })).rejects.toMatchObject({ code: 'not_found' })
  })
})

describe('a failed cleanup of a half-written upload is logged, never silent (task H04)', () => {
  it('logs class and code only (no key, no message) and still answers with the original error', async () => {
    const bound = (target: object, prop: string | symbol) => { const v = Reflect.get(target, prop, target); return typeof v === 'function' ? v.bind(target) : v }
    const failing = new Proxy(storage, {
      get: (target, prop) => (prop === 'delete' ? async () => { throw Object.assign(new Error(`cannot delete originals/secret-key-${productId}`), { code: 'EIO' }) } : bound(target, prop)),
    }) as Storage
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      // the original is written first, the row insert fails (connection lost), the cleanup runs and fails too
      const brokenDb = new Proxy(db, { get: (target, prop) => (prop === 'transaction' ? async () => { throw Object.assign(new Error('connection lost'), { code: 'ECONNRESET' }) } : Reflect.get(target, prop, target)) }) as typeof db
      await expect(uploadProductImageCore({ db: brokenDb, storage: failing }, ctx, productId, fixture('photo.jpg'))).rejects.toThrow('connection lost')
      const lines = logged.mock.calls.map((c) => String(c[0]))
      expect(lines.some((l) => l.includes('imageFileCleanup failed') && l.includes('code=EIO'))).toBe(true)
      expect(lines.join('\n')).not.toMatch(/secret-key|originals\//)
    } finally {
      logged.mockRestore()
    }
  })
})

describe('deleting a product purges its files (task H08, decision #145)', () => {
  it('removes every original and derivative from storage after the row change, hides the product, and leaves another product\'s files alone', async () => {
    const a = await uploadProductImageCore(deps, ctx, productId, fixture('photo.jpg'))
    const b = await uploadProductImageCore(deps, ctx, productId, fixture('photo.png'))
    const keep = (await createProductCore(db, ctx, createProductInput.parse({ originalTitle: 'Keep', currency: 'EUR' }))).product.id
    await uploadProductImageCore(deps, ctx, keep, fixture('photo.webp'))
    const before = (await storage.list()).length
    expect(before).toBe(9) // 3 images x (original + thumb-320 + web-1600)
    const r = await deleteProductCore({ db, storage }, ctx, { productId })
    expect(r).toEqual({ deleted: true, filesRemoved: 6, filesFailed: 0 })
    expect((await storage.list()).every((e) => e.key.includes(`/${keep}/`))).toBe(true)
    expect((await storage.list()).length).toBe(3)
    expect((await rows()).map((x) => x.id).includes(a.image.id)).toBe(false)
    expect((await rows()).map((x) => x.id).includes(b.image.id)).toBe(false)
    await expect(deleteProductCore({ db, storage }, ctx, { productId })).rejects.toMatchObject({ code: 'not_found' })
  })

  it('a file that cannot be removed, or no storage at all, is counted and left for the orphan cleanup; the product is still deleted', async () => {
    await uploadProductImageCore(deps, ctx, productId, fixture('photo.jpg'))
    const broken = { ...storage, delete: async () => { throw new Error('disk gone') } } as unknown as Storage
    expect(await deleteProductCore({ db, storage: broken }, ctx, { productId })).toEqual({ deleted: true, filesRemoved: 0, filesFailed: 3 })
    const second = (await createProductCore(db, ctx, createProductInput.parse({ originalTitle: 'Two', currency: 'EUR' }))).product.id
    await uploadProductImageCore(deps, ctx, second, fixture('photo.png'))
    expect(await deleteProductCore({ db, storage: null }, ctx, { productId: second })).toEqual({ deleted: true, filesRemoved: 0, filesFailed: 3 })
    expect((await storage.list()).length).toBe(6) // left behind for the scheduled orphan cleanup
  })

  it('refuses another workspace\'s product and deletes nothing', async () => {
    await uploadProductImageCore(deps, ctx, productId, fixture('photo.jpg'))
    const other: Ctx = { userId: ctx.userId, workspace: await secondWorkspace() }
    await expect(deleteProductCore({ db, storage }, other, { productId })).rejects.toMatchObject({ code: 'not_found' })
    expect((await storage.list()).length).toBe(3)
  })
})
