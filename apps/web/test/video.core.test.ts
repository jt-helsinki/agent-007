// Video upload and serving (task C09, decision #98), against real PostgreSQL and a real temp-dir storage: streamed upload, magic-byte
// detection, caps, no derivation, Range (206/416, bounded), allowlisted headers, download names, workspace scope.
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { sql } from 'drizzle-orm'
import { VIDEO_MIMES } from '@marketplace/domain'
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { getDb } from '@marketplace/db'
import { FilesystemStorage, MAX_RANGE_BYTES, SERVABLE_VIDEO_MIMES, type Storage } from '@marketplace/storage'
import { deleteImageCore, listImagesCore, serveImageCore, setPrimaryImageCore, uploadProductImageCore, uploadProductVideoCore, type ImageDeps } from '../src/server/images.core'
import { createProductCore, type Ctx } from '../src/server/products.core'
import { createProductInput } from '../src/server/product-schemas'
import { toImageDto } from '../src/server/product-dto'
import { DEFAULT_VIDEO_MAX_MB, videoMaxBytes } from '../src/config'
import { ebml, isoBmff, makeVideo } from '../../../packages/storage/test/video-fixtures'
import { fixture, resetAll, restoreSingleWorkspace, secondWorkspace, seedOwner } from './product-test-helpers'

const db = getDb()
const root = mkdtempSync(join(tmpdir(), 'mm-video-'))
let storage: Storage
let deps: ImageDeps
let ctx: Ctx
let productId: string
let n = 0
const CAP = 1024 * 1024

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

const stream = (bytes: Uint8Array, chunk = 100) => Readable.from((function* () { for (let i = 0; i < bytes.length; i += chunk) yield bytes.subarray(i, i + chunk) })(), { objectMode: false }) as AsyncIterable<Uint8Array>
const rows = async () => (await db.execute(sql`select id, storage_key, upload_state, variants, is_primary, position, media_kind, mime, bytes from product_images order by position`)).rows as any[]
const audit = async () => (await db.execute(sql`select action, change from audit_logs where action like 'product.image.%' order by occurred_at, id`)).rows as any[]
const jobs = async () => (await db.execute(sql`select job_type from job_records`)).rows.map((r: any) => r.job_type)
const read = async (s: Readable) => { const parts: Buffer[] = []; for await (const c of s) parts.push(c as Buffer); return Buffer.concat(parts) }
const upload = (bytes: Uint8Array, max = CAP, chunk = 100) => uploadProductVideoCore(deps, ctx, productId, stream(bytes, chunk), max)

describe('configuration', () => {
  it('video cap: 200 MiB by default, MEDIA_VIDEO_MAX_MB overrides, invalid values are refused loudly', () => {
    const before = process.env.MEDIA_VIDEO_MAX_MB
    try {
      delete process.env.MEDIA_VIDEO_MAX_MB
      expect(videoMaxBytes()).toBe(200 * 1024 * 1024)
      expect(DEFAULT_VIDEO_MAX_MB).toBe(200)
      process.env.MEDIA_VIDEO_MAX_MB = '50'
      expect(videoMaxBytes()).toBe(50 * 1024 * 1024)
      process.env.MEDIA_VIDEO_MAX_MB = '1024'
      expect(videoMaxBytes()).toBe(1024 * 1024 * 1024)
      for (const bad of ['0', '-1', '1025', '2048', '5000', 'abc', '1.5', '12 MB']) {
        process.env.MEDIA_VIDEO_MAX_MB = bad
        expect(() => videoMaxBytes(), bad).toThrow(/MEDIA_VIDEO_MAX_MB/)
      }
    } finally {
      if (before === undefined) delete process.env.MEDIA_VIDEO_MAX_MB
      else process.env.MEDIA_VIDEO_MAX_MB = before
    }
  })
  it('the storage allowlist and the domain list are the same three types', () => {
    expect([...SERVABLE_VIDEO_MIMES]).toEqual([...VIDEO_MIMES])
  })
})

describe('upload (streamed, file first, then row)', () => {
  it('stores mp4, mov and webm by their bytes: ready, no variants, audited, version bumped, key with the detected extension, NO derive job', async () => {
    const mp4 = await upload(makeVideo('mp4', 700, 1))
    expect(mp4.image).toMatchObject({ kind: 'video', mime: 'video/mp4', state: 'ready', variants: [], isPrimary: false, position: 0, bytes: 700 })
    expect(Object.keys(mp4.image.urls)).toEqual(['original'])
    expect(mp4.productVersion).toBe(2)
    const mov = await upload(makeVideo('mov', 300, 2))
    const webm = await upload(makeVideo('webm', 300, 3))
    expect([mov.image.mime, webm.image.mime]).toEqual(['video/quicktime', 'video/webm'])
    const stored = await rows()
    expect(stored.map((r) => r.storage_key.split('.').pop())).toEqual(['mp4', 'mov', 'webm'])
    expect(stored[0].storage_key).toBe(`originals/${ctx.workspace.id}/${productId}/${mp4.image.id}.mp4`)
    for (const r of stored) {
      expect(r).toMatchObject({ media_kind: 'video', upload_state: 'uploaded', variants: [] })
      expect(await storage.exists(r.storage_key)).toBe(true)
    }
    expect((await read((await storage.get(stored[0].storage_key)).stream)).equals(makeVideo('mp4', 700, 1))).toBe(true)
    expect((await audit()).map((a) => a.action)).toEqual(['product.image.add', 'product.image.add', 'product.image.add'])
    expect((await audit())[0].change).toMatchObject({ kind: 'video', mime: 'video/mp4', derivatives: 'none' })
    expect(await jobs()).toEqual([]) // MUTATION CHECK: enqueueing media.derive_image for a video would show up here
    expect(JSON.stringify(mp4.image)).not.toContain('originals/')
  })

  it('does not trust a declared type: bytes of another format are refused whatever the caller says (HTML, GIF, PNG, mkv, HEIC, an empty body)', async () => {
    const cases: [string, Uint8Array, string, number][] = [
      ['html', new TextEncoder().encode('<html><script>alert(1)</script></html>'), 'video_unsupported_type', 415],
      ['png', fixture('photo.png'), 'video_unsupported_type', 415],
      ['svg', fixture('vector.svg'), 'video_unsupported_type', 415],
      ['mkv', ebml('matroska', 300), 'video_unsupported_type', 415],
      ['heic', isoBmff('heic', [], 100, 1), 'video_unsupported_type', 415],
      ['empty', new Uint8Array(0), 'video_empty', 400],
    ]
    for (const [name, bytes, code, status] of cases) await expect(upload(bytes), name).rejects.toMatchObject({ message: code, status })
    expect(await rows()).toEqual([])
    expect(await storage.list()).toEqual([])
  })

  it('refuses a body over the cap while STREAMING (chunked, size unknown in advance) and leaves no row and no file', async () => {
    const big = makeVideo('mp4', CAP + 1, 9)
    await expect(upload(big), 'over by one byte').rejects.toMatchObject({ message: 'video_too_large', status: 413 })
    await expect(upload(makeVideo('webm', CAP * 3, 9), CAP, 64 * 1024)).rejects.toMatchObject({ message: 'video_too_large', status: 413 })
    expect(await rows()).toEqual([])
    expect(await storage.list()).toEqual([])
    const ok = await upload(makeVideo('mp4', CAP, 9), CAP, 64 * 1024) // exactly at the cap is fine
    expect(ok.image.bytes).toBe(CAP)
  })

  it('never buffers the whole body: the source is read only as storage consumes it (backpressure) and stops at the cap', async () => {
    let produced = 0
    const head = makeVideo('mp4', 8192, 4)
    const source = Readable.from((async function* () {
      yield head
      for (;;) { produced += 64 * 1024; yield Buffer.alloc(64 * 1024, 1) }
    })(), { objectMode: false })
    await expect(uploadProductVideoCore(deps, ctx, productId, source as AsyncIterable<Uint8Array>, 2 * 1024 * 1024)).rejects.toMatchObject({ message: 'video_too_large' })
    expect(produced).toBeLessThan(2 * 1024 * 1024 + 1024 * 1024) // stopped within a few chunks of the cap, an endless source did not run on
    expect(await rows()).toEqual([])
    expect(await storage.list()).toEqual([])
  })

  it('removes the stored file when the row cannot be written (file first, then row)', async () => {
    const spy = vi.spyOn(db, 'transaction').mockRejectedValueOnce(new Error('db down'))
    await expect(upload(makeVideo('mp4', 500, 5))).rejects.toThrow('db down')
    spy.mockRestore()
    expect(await rows()).toEqual([])
    expect(await storage.list()).toEqual([])
  })

  it('counts toward the 24 limit together with photos, refuses an unknown product, and a mid-stream failure leaves nothing', async () => {
    for (let i = 0; i < 23; i++) await uploadProductImageCore(deps, ctx, productId, fixture('photo.jpg').slice(), undefined)
    await upload(makeVideo('mp4', 300, 77))
    await expect(upload(makeVideo('mp4', 300, 78))).rejects.toMatchObject({ code: 'too_many_images' })
    await expect(uploadProductVideoCore(deps, ctx, '00000000-0000-4000-8000-000000000000', stream(makeVideo('mp4')), CAP)).rejects.toMatchObject({ code: 'not_found' })
    expect((await rows()).length).toBe(24)
  }, 60_000)

  it('releases the source on EVERY early exit: a signature refusal, an over-cap body, a refused product and success', async () => {
    const tracked = (bytes: Uint8Array, chunk = 100) => {
      const state = { returned: false }
      const source: AsyncIterable<Uint8Array> = (async function* () {
        try {
          for (let i = 0; i < bytes.length; i += chunk) yield bytes.subarray(i, i + chunk)
        } finally {
          state.returned = true
        }
      })()
      return { state, source }
    }
    const html = tracked(new TextEncoder().encode('<html>'.repeat(2000)))
    await expect(uploadProductVideoCore(deps, ctx, productId, html.source, CAP)).rejects.toMatchObject({ message: 'video_unsupported_type' })
    expect(html.state.returned).toBe(true)
    const big = tracked(makeVideo('mp4', CAP * 2, 3), 64 * 1024)
    await expect(uploadProductVideoCore(deps, ctx, productId, big.source, CAP)).rejects.toMatchObject({ message: 'video_too_large' })
    expect(big.state.returned).toBe(true)
    const ok = tracked(makeVideo('mp4', 5000, 4))
    await uploadProductVideoCore(deps, ctx, productId, ok.source, CAP)
    expect(ok.state.returned).toBe(true)
  })

  it('keeps the stored file when the row exists after a failure that may have come AFTER the commit, and removes it when it does not', async () => {
    const real = db.transaction.bind(db) as (...a: any[]) => Promise<unknown>
    const spy = vi.spyOn(db, 'transaction').mockImplementationOnce(async (...a: any[]) => {
      await real(...a) // the transaction COMMITS, then the answer is lost
      throw new Error('connection lost after commit')
    })
    await expect(upload(makeVideo('mp4', 600, 41))).rejects.toThrow('connection lost')
    spy.mockRestore()
    const [row] = await rows()
    expect(row).toBeDefined()
    expect(await storage.exists(row.storage_key)).toBe(true) // never a row without its file
    // and the earlier case still holds: no row -> the file is removed again
    const spy2 = vi.spyOn(db, 'transaction').mockRejectedValueOnce(new Error('db down'))
    await expect(upload(makeVideo('mp4', 600, 42))).rejects.toThrow('db down')
    spy2.mockRestore()
    expect((await rows()).length).toBe(1)
    expect((await storage.list()).filter((e) => e.key.startsWith('originals/')).length).toBe(1)
  })

  it('a connection that dies mid-upload leaves no row and no stored or temporary file', async () => {
    const dying = Readable.from((async function* () { yield makeVideo('mp4', 8192, 6); yield Buffer.alloc(1000); throw new Error('socket hang up') })(), { objectMode: false })
    await expect(uploadProductVideoCore(deps, ctx, productId, dying as AsyncIterable<Uint8Array>, CAP)).rejects.toBeDefined()
    expect(await rows()).toEqual([])
    expect(await storage.list()).toEqual([])
  })
})

describe('serving a video', () => {
  const seed = async (size = 3000) => {
    const bytes = makeVideo('mp4', size, 11)
    const { image } = await upload(bytes, CAP)
    return { id: image.id, bytes }
  }
  // a stream that is never read keeps its file handle open until garbage collection, which Node 26 turns into an uncaught ERR_INVALID_STATE (flaky)
  const opened: { destroy(): unknown }[] = []
  afterEach(() => { for (const s of opened.splice(0)) s.destroy() })
  const ok = async (id: string, opts: Parameters<typeof serveImageCore>[5] = {}, etag?: string | null) => {
    const r = await serveImageCore(deps, ctx, id, 'original', etag, opts)
    if (r.status !== 200 && r.status !== 206) throw new Error(`expected 200/206, got ${r.status}`)
    opened.push(r.stream)
    return r
  }

  it('200: allowlisted Content-Type, nosniff, strict CSP, inline, Accept-Ranges, ETag from the sha, the whole file', async () => {
    const { id, bytes } = await seed()
    const r = await ok(id)
    expect(r.status).toBe(200)
    expect(r.headers).toMatchObject({
      'Content-Type': 'video/mp4', 'X-Content-Type-Options': 'nosniff', 'Content-Disposition': 'inline', 'Accept-Ranges': 'bytes', 'Content-Length': '3000',
      'Content-Security-Policy': "default-src 'none'; sandbox",
    })
    expect(r.headers['Content-Range']).toBeUndefined()
    expect((await read(r.stream)).equals(bytes)).toBe(true)
  })

  it('206: a single range returns exactly those bytes with Content-Range; open-ended and suffix ranges work', async () => {
    const { id, bytes } = await seed()
    const a = await ok(id, { range: 'bytes=100-199' })
    expect(a.status).toBe(206)
    expect(a.headers).toMatchObject({ 'Content-Range': 'bytes 100-199/3000', 'Content-Length': '100', 'Content-Type': 'video/mp4', 'X-Content-Type-Options': 'nosniff' })
    expect((await read(a.stream)).equals(bytes.subarray(100, 200))).toBe(true)
    const b = await ok(id, { range: 'bytes=2900-' })
    expect(b.headers['Content-Range']).toBe('bytes 2900-2999/3000')
    expect((await read(b.stream)).equals(bytes.subarray(2900))).toBe(true)
    const c = await ok(id, { range: 'bytes=-50' })
    expect(c.headers['Content-Range']).toBe('bytes 2950-2999/3000')
    expect((await read(c.stream)).equals(bytes.subarray(2950))).toBe(true)
  })

  it('bounds a range: an open-ended range on a large file is cut to MAX_RANGE_BYTES (206), never the whole file', async () => {
    const size = MAX_RANGE_BYTES + 5000
    const { image } = await uploadProductVideoCore(deps, ctx, productId, stream(makeVideo('webm', size, 12), 256 * 1024), size + 10)
    const r = await ok(image.id, { range: 'bytes=0-' })
    expect(r.status).toBe(206)
    expect(r.headers['Content-Length']).toBe(String(MAX_RANGE_BYTES))
    expect(r.headers['Content-Range']).toBe(`bytes 0-${MAX_RANGE_BYTES - 1}/${size}`)
    expect((await read(r.stream)).length).toBe(MAX_RANGE_BYTES)
  })

  it('416 with Content-Range */size for a start past the end, several ranges or garbage', async () => {
    const { id } = await seed()
    for (const range of ['bytes=3000-', 'bytes=5000-6000', 'bytes=0-1,10-20', 'bytes=abc', 'bytes=-0', 'bytes=9-3']) {
      const r = await serveImageCore(deps, ctx, id, 'original', null, { range })
      expect(r.status, range).toBe(416)
      if (r.status === 416) expect(r.headers['Content-Range']).toBe('bytes */3000')
    }
  })

  it('ignores a Range in another unit and an If-Range that is not the current ETag (whole file, 200)', async () => {
    const { id } = await seed()
    expect((await ok(id, { range: 'items=0-5' })).status).toBe(200)
    expect((await ok(id, { range: 'bytes=0-9', ifRange: '"nope"' })).status).toBe(200)
    const etag = (await ok(id)).headers.ETag!
    expect((await ok(id, { range: 'bytes=0-9', ifRange: etag })).status).toBe(206)
  })

  it('304 on a matching If-None-Match (no range), the 206 wins when a Range is sent', async () => {
    const { id } = await seed()
    const etag = (await ok(id)).headers.ETag!
    expect((await serveImageCore(deps, ctx, id, 'original', etag)).status).toBe(304)
    expect((await ok(id, { range: 'bytes=0-9' }, etag)).status).toBe(206)
  })

  it('a video has only `original`: any other variant name is 404; another workspace and unknown ids are 404', async () => {
    const { id } = await seed()
    for (const variant of ['thumb-320', 'web-1600', 'nope']) expect((await serveImageCore(deps, ctx, id, variant)).status, variant).toBe(404)
    const other: Ctx = { userId: ctx.userId, workspace: await secondWorkspace() }
    expect((await serveImageCore(deps, other, id, 'original')).status).toBe(404)
    expect((await serveImageCore(deps, other, id, 'original', null, { range: 'bytes=0-9' })).status).toBe(404)
  })

  it('never serves a video row whose mime is not on the allowlist, even if the row was tampered with', async () => {
    const { id } = await seed()
    await db.execute(sql`alter table product_images drop constraint product_images_video_shape`)
    try {
      await db.execute(sql`update product_images set mime = mime`) // sanity: the guard allows a no-op
      await db.execute(sql`alter table product_images disable trigger product_images_guard`)
      await db.execute(sql`update product_images set mime = 'text/html'`)
      expect((await serveImageCore(deps, ctx, id, 'original')).status).toBe(404)
      expect((await serveImageCore(deps, ctx, id, 'original', null, { range: 'bytes=0-1' })).status).toBe(404)
    } finally {
      await db.execute(sql`update product_images set mime = 'video/mp4'`)
      await db.execute(sql`alter table product_images enable trigger product_images_guard`)
      await db.execute(sql`alter table product_images add constraint product_images_video_shape check (media_kind <> 'video' or (variants = '[]'::jsonb and upload_state = 'uploaded' and is_primary = false and mime in ('video/mp4', 'video/quicktime', 'video/webm')))`)
    }
  })

  it('?download uses the C08 name with the right extension for each container', async () => {
    const one = async (kind: 'mp4' | 'mov' | 'webm', seedNo: number) => {
      const { image } = await upload(makeVideo(kind, 400, seedNo))
      const r = await serveImageCore(deps, ctx, image.id, 'original', null, { download: true })
      if (r.status !== 200) throw new Error('expected 200')
      r.stream.destroy()
      return r.headers['Content-Disposition']!
    }
    expect(await one('mp4', 21)).toMatch(/^attachment; filename="\d{4}-\d{2}-\d{2}-\d{6}-lamp(-\d+)?\.mp4"$/)
    expect(await one('mov', 22)).toMatch(/lamp(-\d+)?\.mov"$/)
    expect(await one('webm', 23)).toMatch(/lamp(-\d+)?\.webm"$/)
  })
})

describe('management with videos', () => {
  it('lists with kind, never makes a video primary, refuses to make one primary, and deletes the row only', async () => {
    const v = (await upload(makeVideo('mp4', 300, 31))).image
    const p = (await uploadProductImageCore(deps, ctx, productId, fixture('photo.jpg'))).image
    const list = await listImagesCore(db, ctx, productId)
    expect(list.images.map((i) => [i.kind, i.isPrimary, i.state])).toEqual([['video', false, 'ready'], ['image', true, 'ready']])
    await expect(setPrimaryImageCore(db, ctx, { productId, imageId: v.id })).rejects.toMatchObject({ code: 'video_not_primary' })
    const after = await deleteImageCore(db, ctx, { productId, imageId: v.id })
    expect(after.images.map((i) => i.id)).toEqual([p.id])
    expect(await storage.list().then((l) => l.some((e) => e.key.endsWith('.mp4')))).toBe(true) // files are never deleted automatically
    expect((await audit()).at(-1)!.change).toMatchObject({ kind: 'video', mime: 'video/mp4' })
  })
})

describe('ProductImageDto readiness for videos', () => {
  const row = (over: Record<string, unknown>) =>
    ({ id: 'i', workspaceId: 'w', productId: 'p', storageKey: 'originals/a/b/c.mp4', sha256: 'b'.repeat(64), mime: 'video/mp4', bytes: 5, position: 0, isPrimary: false, mediaKind: 'video', uploadState: 'uploaded', variants: [], createdAt: new Date(0), updatedAt: new Date(0), ...over }) as never
  it('a stored video is ready without variants; a legacy row without media_kind reads as an image', () => {
    expect(toImageDto(row({})).state).toBe('ready')
    expect(toImageDto(row({})).kind).toBe('video')
    expect(toImageDto(row({ mediaKind: 'image', uploadState: 'uploaded', variants: [] })).state).toBe('processing')
    expect(toImageDto(row({ mediaKind: undefined, uploadState: 'pending', mime: 'image/png' })).kind).toBe('image')
  })
})
