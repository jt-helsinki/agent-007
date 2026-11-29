import { existsSync, readdirSync, rmSync } from 'node:fs'
import { sql } from 'drizzle-orm'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { getDb } from '@marketplace/db'
import { createAuth } from '../src/auth'
import { Route as ServeRoute } from '../src/routes/api.images.$id.$variant'
import { Route as UploadRoute } from '../src/routes/api.products.$productId.images'
import { readBodyLimited, TooLargeError } from '../src/server/read-body'
import { MAX_UPLOADS_IN_FLIGHT, tryAcquireUpload, tryAcquireVideoUpload, uploadsInFlight } from '../src/server/upload-limiter'
import { createProductCore, type Ctx } from '../src/server/products.core'
import { createProductInput } from '../src/server/product-schemas'
import { owner, sessionCookie } from './auth-test-helpers'
import { ebml, makeVideo } from '../../../packages/storage/test/video-fixtures'
import { fixture, resetAll, restoreSingleWorkspace, secondWorkspace, seedOwner } from './product-test-helpers'

// Lets one test make the storage factory fail with a real TypeError; everything else uses the real storage.
vi.mock('../src/server/storage', async (original) => {
  const real = await original<typeof import('../src/server/storage')>()
  return { ...real, getStorage: () => ((globalThis as { __failStorage?: boolean }).__failStorage ? Promise.reject(new TypeError('x is not a function')) : real.getStorage()) }
})

// The raw HTTP routes (they bypass server-function middleware): called with real Request objects, a real session cookie, real
// PostgreSQL and the real filesystem storage under STORAGE_ROOT.
const post = (UploadRoute.options as any).server.handlers.POST as (a: { request: Request; params: { productId: string } }) => Promise<Response>
const get = (ServeRoute.options as any).server.handlers.GET as (a: { request: Request; params: { id: string; variant: string } }) => Promise<Response>
const ORIGIN = process.env.BETTER_AUTH_URL!

let ctx: Ctx
let cookie: string
let productId: string

// Only ever empties this run's own directory (a fresh mkdtemp, see test-env.ts).
const cleanStorage = () => {
  const root = process.env.STORAGE_ROOT!
  if (!root.includes('marketplace-web-test-')) throw new Error('refusing to clean a directory that is not the per-run test storage')
  rmSync(root, { recursive: true, force: true })
}

beforeEach(async () => {
  await resetAll()
  cleanStorage()
  ctx = await seedOwner()
  const response = await createAuth({ allowSignUp: false }).api.signInEmail({ body: { email: owner.email, password: owner.password }, asResponse: true })
  cookie = sessionCookie(response).pair
  productId = (await createProductCore(getDb(), ctx, createProductInput.parse({ originalTitle: 'Lamp', currency: 'EUR' }))).product.id
})
afterAll(async () => {
  await restoreSingleWorkspace()
  cleanStorage()
})

function upload(bytes: Uint8Array | null, over: { cookie?: string | null; origin?: string | null; id?: string; filename?: string; field?: string; type?: string } = {}) {
  const form = new FormData()
  if (bytes) form.set(over.field ?? 'file', new File([bytes as BlobPart], over.filename ?? 'IMG_0001.jpg', { type: over.type ?? 'image/jpeg' }))
  const headers = new Headers()
  const origin = over.origin === undefined ? ORIGIN : over.origin
  if (origin) headers.set('origin', origin)
  const c = over.cookie === undefined ? cookie : over.cookie
  if (c) headers.set('cookie', c)
  return post({ request: new Request(`${ORIGIN}/api/products/${over.id ?? productId}/images`, { method: 'POST', headers, body: form }), params: { productId: over.id ?? productId } })
}
const view = (id: string, variant: string, headers: Record<string, string> = {}) =>
  get({ request: new Request(`${ORIGIN}/api/images/${id}/${variant}`, { headers }), params: { id, variant } })
const download = (id: string, variant: string, headers: Record<string, string> = {}, query = '?download=1') =>
  get({ request: new Request(`${ORIGIN}/api/images/${id}/${variant}${query}`, { headers }), params: { id, variant } })
const imageCount = async () => (await getDb().execute(sql`select count(*)::int as n from product_images`)).rows[0]!.n

describe('POST /api/products/<id>/images', () => {
  it('uploads a photo (201), returns the image DTO and serves it back with the hardened headers', async () => {
    const res = await upload(fixture('photo.jpg'))
    expect(res.status).toBe(201)
    const body = await res.json()
    expect(body).toMatchObject({ productVersion: 2, image: { isPrimary: true, state: 'ready', mime: 'image/jpeg' } })
    expect(JSON.stringify(body)).not.toMatch(/originals\/|STORAGE|tmp/)
    const shown = await view(body.image.id, 'thumb-320', { cookie })
    expect(shown.status).toBe(200)
    expect(shown.headers.get('content-type')).toBe('image/jpeg')
    expect(shown.headers.get('x-content-type-options')).toBe('nosniff')
    expect(shown.headers.get('content-disposition')).toBe('inline')
    expect(shown.headers.get('cache-control')).toBe('private, max-age=0, must-revalidate')
    expect(shown.headers.get('content-security-policy')).toContain("default-src 'none'")
    expect(shown.headers.get('etag')).toMatch(/^"[0-9a-f]{64}"$/)
    const bytes = new Uint8Array(await shown.arrayBuffer())
    expect(bytes.length).toBe(Number(shown.headers.get('content-length')))
    expect((await view(body.image.id, 'thumb-320', { cookie, 'if-none-match': shown.headers.get('etag')! })).status).toBe(304)
  })

  it('refuses without a session (401), with a foreign, missing or null Origin (403), before reading the body', async () => {
    expect((await upload(fixture('photo.jpg'), { cookie: null })).status).toBe(401)
    expect((await upload(fixture('photo.jpg'), { cookie: 'better-auth.session_token=forged.value' })).status).toBe(401)
    for (const origin of ['https://evil.example', null, 'null', ORIGIN + '.evil.example']) {
      const res = await upload(fixture('photo.jpg'), { origin })
      expect(res.status, String(origin)).toBe(403)
      expect(await res.json()).toEqual({ error: 'forbidden_origin' })
    }
    expect(await imageCount()).toBe(0)
  })

  it('rejects SVG, a bomb, an oversize body (413), a non-multipart body, a missing file and an unknown product; nothing is stored', async () => {
    expect((await upload(fixture('vector.svg'), { filename: 'x.jpg', type: 'image/jpeg' })).status).toBe(415) // the name and type are lies; the bytes decide
    expect((await upload(fixture('bomb.png'))).status).toBe(422)
    const huge = new Uint8Array(26 * 1024 * 1024 + 70 * 1024)
    const big = await upload(huge)
    expect(big.status).toBe(413)
    expect(await big.json()).toEqual({ error: 'image_too_large' })
    const notMultipart = await post({ request: new Request(`${ORIGIN}/api/products/${productId}/images`, { method: 'POST', headers: { origin: ORIGIN, cookie, 'content-type': 'application/json' }, body: '{}' }), params: { productId } })
    expect(notMultipart.status).toBe(415)
    expect((await upload(null)).status).toBe(400)
    expect((await upload(fixture('photo.jpg'), { field: 'wrong' })).status).toBe(400)
    expect((await upload(fixture('photo.jpg'), { id: '00000000-0000-4000-8000-000000000000' })).status).toBe(404)
    expect((await upload(fixture('photo.jpg'), { id: 'not-a-uuid' })).status).toBe(404)
    expect(await imageCount()).toBe(0)
  })

  it('never echoes the client file name', async () => {
    const res = await upload(fixture('photo.jpg'), { filename: '../../etc/passwd<script>.jpg' })
    expect(res.status).toBe(201)
    expect(JSON.stringify(await res.json())).not.toContain('passwd')
  })
})

describe('GET /api/images/<id>/<variant>', () => {
  it('is 401 without a session and a plain 404 for unknown, malformed and foreign ids', async () => {
    const { image } = await (await upload(fixture('photo.jpg'))).json()
    expect((await view(image.id, 'original')).status).toBe(401)
    expect((await view(image.id, 'original', { cookie: 'better-auth.session_token=forged.value' })).status).toBe(401)
    for (const [id, variant] of [['00000000-0000-4000-8000-000000000000', 'original'], ['../../etc/passwd', 'original'], [image.id, '..%2f..%2fetc'], [image.id, 'thumb-999']] as const) {
      const res = await view(id, variant, { cookie })
      expect(res.status, `${id} ${variant}`).toBe(404)
      expect(await res.json()).toEqual({ error: 'not_found' })
    }
    expect((await view(image.id, 'original', { cookie })).status).toBe(200)
  })

  it('is not CSRF-relevant: a cross-site Origin does not matter for a GET, but the session still does', async () => {
    const { image } = await (await upload(fixture('photo.jpg'))).json()
    expect((await view(image.id, 'original', { cookie, origin: 'https://evil.example' })).status).toBe(200)
  })
})

describe('GET /api/images/<id>/<variant>?download=1 (task C08)', () => {
  const setStamp = (id: string, iso: string) => getDb().execute(sql`update product_images set created_at = ${iso}::timestamptz where id = ${id}`)

  it('sends attachment with <UTC date>-<slug>.<ext> (variant derives the extension), the same hardened headers, and inline without the flag', async () => {
    const { image } = await (await upload(fixture('photo.png'))).json()
    await setStamp(image.id, '2026-03-04T23:59:58.250+02:00') // 21:59:58 UTC
    const original = await download(image.id, 'original', { cookie })
    expect(original.status).toBe(200)
    expect(original.headers.get('content-disposition')).toBe('attachment; filename="2026-03-04-215958-lamp.png"')
    expect(original.headers.get('x-content-type-options')).toBe('nosniff')
    expect(original.headers.get('content-security-policy')).toContain("default-src 'none'")
    await original.arrayBuffer()
    const thumb = await download(image.id, 'thumb-320', { cookie })
    expect(thumb.headers.get('content-type')).toBe('image/png')
    expect(thumb.headers.get('content-disposition')).toMatch(/^attachment; filename="2026-03-04-215958-lamp\.png"$/)
    await thumb.arrayBuffer()
    for (const query of ['', '?download=0', '?download=true', '?download=', '?download=1x']) {
      const res = await download(image.id, 'original', { cookie }, query)
      expect(res.headers.get('content-disposition'), query).toBe('inline')
      await res.arrayBuffer()
    }
  })

  it('uses the CURRENT title, else the original title, else the SKU, and never lets a hostile title into the header', async () => {
    const { image } = await (await upload(fixture('photo.jpg'))).json()
    await setStamp(image.id, '2026-01-02T03:04:05Z')
    const name = async () => { const r = await download(image.id, 'original', { cookie }); await r.arrayBuffer(); return r.headers.get('content-disposition') }
    expect(await name()).toBe('attachment; filename="2026-01-02-030405-lamp.jpg"')
    await getDb().execute(sql`update products set title = ${'Crème "brûlée"\r\n/../Set-Cookie: a=b; ü'} where id = ${productId}`)
    const hostile = (await name())!
    expect(hostile).toBe('attachment; filename="2026-01-02-030405-creme-brulee-set-cookie-a-b-u.jpg"')
    expect(hostile).not.toMatch(/[\r\n\\/]|filename\*/)
    await getDb().execute(sql`update products set title = ${'台灣'}, original_title = ${'🙂'} where id = ${productId}`)
    expect(await name()).toMatch(/^attachment; filename="2026-01-02-030405-p-\d+\.jpg"$/)
  })

  it('numbers same-second images of one product -2, -3 by created_at then id, and not across products or seconds', async () => {
    const ids: string[] = []
    for (let i = 0; i < 3; i++) ids.push((await (await upload(fixture('photo.jpg'))).json()).image.id)
    const other = (await createProductCore(getDb(), ctx, createProductInput.parse({ originalTitle: 'Lamp', currency: 'EUR' }))).product.id
    const otherImage = (await (await upload(fixture('photo.jpg'), { id: other })).json()).image.id
    await setStamp(ids[0]!, '2026-05-06T07:08:09.900Z')
    await setStamp(ids[1]!, '2026-05-06T07:08:09.100Z')
    await setStamp(ids[2]!, '2026-05-06T07:08:10.000Z')
    await setStamp(otherImage, '2026-05-06T07:08:09.500Z')
    const names = await Promise.all([ids[1]!, ids[0]!, ids[2]!, otherImage].map(async (id) => {
      const r = await download(id, 'original', { cookie }); await r.arrayBuffer(); return r.headers.get('content-disposition')
    }))
    expect(names).toEqual([
      'attachment; filename="2026-05-06-070809-lamp.jpg"', 'attachment; filename="2026-05-06-070809-lamp-2.jpg"',
      'attachment; filename="2026-05-06-070810-lamp.jpg"', 'attachment; filename="2026-05-06-070809-lamp.jpg"',
    ])
    // A rename of the product changes the name; the stored key does not.
    const keys = await getDb().execute(sql`select storage_key from product_images where id = ${ids[0]!}`)
    expect(String(keys.rows[0]!.storage_key)).toMatch(/^originals\/[0-9a-f-]+\/[0-9a-f-]+\/[0-9a-f-]{36}\.jpg$/)
  })

  it('same-second ties on created_at fall back to the id order', async () => {
    const ids: string[] = []
    for (let i = 0; i < 2; i++) ids.push((await (await upload(fixture('photo.jpg'))).json()).image.id)
    for (const id of ids) await setStamp(id, '2026-05-06T07:08:09.000Z')
    const [first, second] = [...ids].sort()
    const n = async (id: string) => { const r = await download(id, 'original', { cookie }); await r.arrayBuffer(); return r.headers.get('content-disposition') }
    expect(await n(first!)).toContain('-lamp.jpg')
    expect(await n(second!)).toContain('-lamp-2.jpg')
  })

  it('requires a session (401), is 404 for an unknown id or variant, and for another workspace\'s image', async () => {
    const { image } = await (await upload(fixture('photo.jpg'))).json()
    expect((await download(image.id, 'original')).status).toBe(401)
    expect((await download(image.id, 'original', { cookie: 'better-auth.session_token=forged.value' })).status).toBe(401)
    expect((await download('00000000-0000-4000-8000-000000000000', 'original', { cookie })).status).toBe(404)
    expect((await download(image.id, 'thumb-999', { cookie })).status).toBe(404)
    const other = await secondWorkspace()
    const { serveImageCore } = await import('../src/server/images.core')
    const { getStorage } = await import('../src/server/storage')
    const res = await serveImageCore({ db: getDb(), storage: await getStorage() }, { userId: ctx.userId, workspace: other }, image.id, 'original', null, { download: true })
    expect(res.status).toBe(404)
  })
})

describe('readBodyLimited', () => {
  it('refuses a declared and a streamed body over the cap, and returns smaller bodies whole', async () => {
    const mk = (size: number, declare: boolean) => new Request('http://x.test/', { method: 'POST', body: new Uint8Array(size), headers: declare ? { 'content-length': String(size) } : {} })
    expect((await readBodyLimited(mk(100, true), 200)).length).toBe(100)
    await expect(readBodyLimited(mk(300, true), 200)).rejects.toBeInstanceOf(TooLargeError)
    const stream = new ReadableStream({ start(c) { c.enqueue(new Uint8Array(150)); c.enqueue(new Uint8Array(150)); c.close() } })
    await expect(readBodyLimited(new Request('http://x.test/', { method: 'POST', body: stream, duplex: 'half' } as RequestInit), 200)).rejects.toBeInstanceOf(TooLargeError)
  })
})

describe('upload limiter, error mapping and configuration failures', () => {
  const held: (() => void)[] = []
  const fillSlots = () => { for (let i = 0; i < MAX_UPLOADS_IN_FLIGHT; i++) held.push(tryAcquireUpload()!) }
  const freeSlots = () => { while (held.length) held.pop()!() }

  it('answers 503 busy at once when 1 running + 2 waiting uploads exist: before the body is read and before anything is stored or written', async () => {
    fillSlots()
    try {
      let bodyPulled = false
      const body = new ReadableStream({ pull(c) { bodyPulled = true; c.enqueue(new Uint8Array(10)); c.close() } }, { highWaterMark: 0 })
      const form = new Request(`${ORIGIN}/x`, { method: 'POST', body: (() => { const f = new FormData(); f.set('file', new File([fixture('photo.jpg') as BlobPart], 'a.jpg')); return f })() })
      const res = await post({
        request: new Request(`${ORIGIN}/api/products/${productId}/images`, { method: 'POST', headers: { origin: ORIGIN, cookie, 'content-type': form.headers.get('content-type')! }, body, duplex: 'half' } as RequestInit),
        params: { productId },
      })
      expect(res.status).toBe(503)
      expect(await res.json()).toEqual({ error: 'busy' })
      expect(bodyPulled).toBe(false) // the body was never read
      expect(await imageCount()).toBe(0)
      expect((await getDb().execute(sql`select version from products`)).rows[0]).toEqual({ version: 1 })
      expect(existsSync(process.env.STORAGE_ROOT!) ? readdirSync(process.env.STORAGE_ROOT!) : []).toEqual([]) // no file, no temp file, no directory
    } finally { freeSlots() }
    expect(uploadsInFlight()).toBe(0)
    expect((await upload(fixture('photo.jpg'))).status).toBe(201) // free again
  })

  it('releases its slot on success and on every failure', async () => {
    await upload(fixture('photo.jpg'))
    await upload(fixture('vector.svg'))
    await upload(fixture('photo.jpg'), { id: '00000000-0000-4000-8000-000000000000' })
    expect(uploadsInFlight()).toBe(0)
  })

  it('maps only a multipart PARSE failure to 400 image_empty; a real TypeError is a logged 500 internal_error', async () => {
    const garbage = await post({
      request: new Request(`${ORIGIN}/api/products/${productId}/images`, { method: 'POST', headers: { origin: ORIGIN, cookie, 'content-type': 'multipart/form-data; boundary=xyz' }, body: 'this is not multipart' }),
      params: { productId },
    })
    expect(garbage.status).toBe(400)
    expect(await garbage.json()).toEqual({ error: 'image_empty' })
    const logged: string[] = []
    const spy = vi.spyOn(console, 'error').mockImplementation((line: string) => { logged.push(String(line)) })
    ;(globalThis as { __failStorage?: boolean }).__failStorage = true
    try {
      const res = await upload(fixture('photo.jpg'))
      expect(res.status).toBe(500)
      expect(await res.json()).toEqual({ error: 'internal_error' })
    } finally {
      ;(globalThis as { __failStorage?: boolean }).__failStorage = false
      spy.mockRestore()
    }
    expect(logged.some((l) => l.includes('uploadProductImage failed') && l.includes('name=TypeError'))).toBe(true)
    expect(uploadsInFlight()).toBe(0)
  })

  it('turns a missing BETTER_AUTH_URL into a redacted 500 on mutating routes instead of an unhandled error', async () => {
    const saved = process.env.BETTER_AUTH_URL
    delete process.env.BETTER_AUTH_URL
    const spy = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      const res = await upload(fixture('photo.jpg'))
      expect(res.status).toBe(500)
      expect(await res.json()).toEqual({ error: 'internal_error' })
    } finally {
      process.env.BETTER_AUTH_URL = saved
      spy.mockRestore()
    }
  })
})


// ---- Task C09: video through the raw routes (streamed upload, Range, download) ----
function uploadVideo(bytes: Uint8Array | null, over: { cookie?: string | null; origin?: string | null; type?: string; length?: boolean; id?: string } = {}) {
  const headers = new Headers({ 'content-type': over.type ?? 'video/mp4' })
  const origin = over.origin === undefined ? ORIGIN : over.origin
  if (origin) headers.set('origin', origin)
  const c = over.cookie === undefined ? cookie : over.cookie
  if (c) headers.set('cookie', c)
  if (bytes && over.length !== false) headers.set('content-length', String(bytes.length))
  const init: RequestInit & { duplex?: string } = { method: 'POST', headers }
  if (bytes) {
    // a real stream in 16 KiB chunks, like a socket (never one big buffer handed to Request)
    let at = 0
    init.body = new ReadableStream({ pull(c) { if (at >= bytes.length) return c.close(); c.enqueue(bytes.subarray(at, at + 16384)); at += 16384 } }, { highWaterMark: 0 })
    init.duplex = 'half'
  }
  return post({ request: new Request(`${ORIGIN}/api/products/${over.id ?? productId}/images`, init), params: { productId: over.id ?? productId } })
}

describe('POST /api/products/<id>/images with a video (raw streamed body)', () => {
  it('stores an mp4, mov and webm (201), returns kind video / state ready, and serves it back with Range, nosniff and the strict CSP', async () => {
    for (const [kind, mime, seed] of [['mp4', 'video/mp4', 1], ['mov', 'video/quicktime', 2], ['webm', 'video/webm', 3]] as const) {
      const bytes = makeVideo(kind, 40_000, seed)
      const res = await uploadVideo(bytes, { type: mime })
      expect(res.status, kind).toBe(201)
      const { image } = await res.json()
      expect(image).toMatchObject({ kind: 'video', mime, state: 'ready', variants: [], isPrimary: false, bytes: 40_000 })
      const full = await view(image.id, 'original', { cookie })
      expect(full.status).toBe(200)
      expect(full.headers.get('content-type')).toBe(mime)
      expect(full.headers.get('x-content-type-options')).toBe('nosniff')
      expect(full.headers.get('content-security-policy')).toContain("default-src 'none'")
      expect(full.headers.get('accept-ranges')).toBe('bytes')
      expect(Buffer.from(await full.arrayBuffer()).equals(bytes)).toBe(true)
      const part = await view(image.id, 'original', { cookie, range: 'bytes=100-199' })
      expect(part.status).toBe(206)
      expect(part.headers.get('content-range')).toBe('bytes 100-199/40000')
      expect(Buffer.from(await part.arrayBuffer()).equals(bytes.subarray(100, 200))).toBe(true)
      const bad = await view(image.id, 'original', { cookie, range: 'bytes=99999-' })
      expect(bad.status).toBe(416)
      expect(bad.headers.get('content-range')).toBe('bytes */40000')
      expect((await view(image.id, 'thumb-320', { cookie })).status).toBe(404)
      const dl = await download(image.id, 'original', { cookie })
      expect(dl.headers.get('content-disposition')).toMatch(new RegExp(`^attachment; filename="\\d{4}-\\d{2}-\\d{2}-\\d{6}-lamp(-\\d+)?\\.${kind}"$`))
    }
    expect(await imageCount()).toBe(3)
    expect((await getDb().execute(sql`select job_type from job_records`)).rows).toEqual([]) // no derive job
  })

  it('needs a session (401) and a same-origin request (403) before reading anything; the body is never pulled', async () => {
    expect((await uploadVideo(makeVideo('mp4'), { cookie: null })).status).toBe(401)
    expect((await uploadVideo(makeVideo('mp4'), { origin: 'https://evil.example' })).status).toBe(403)
    expect((await uploadVideo(makeVideo('mp4'), { origin: null })).status).toBe(403)
    expect(await imageCount()).toBe(0)
  })

  it('refuses by the BYTES whatever the declared type says (html, png, mkv as video/mp4, and an octet-stream body of html), and an empty body', async () => {
    for (const [name, bytes, type] of [
      ['html', new TextEncoder().encode('<html><script>alert(1)</script></html>'), 'video/mp4'],
      ['png', fixture('photo.png'), 'video/webm'],
      ['mkv', ebml('matroska', 500), 'video/webm'],
      ['octet-stream html', new TextEncoder().encode('<html></html>'), 'application/octet-stream'],
    ] as const) {
      const res = await uploadVideo(bytes, { type })
      expect(res.status, name).toBe(415)
      expect((await res.json()).error, name).toBe('video_unsupported_type')
    }
    const empty = await uploadVideo(null)
    expect([empty.status, (await empty.json()).error]).toEqual([400, 'video_empty'])
    expect(await imageCount()).toBe(0)
    expect(existsSync(process.env.STORAGE_ROOT!) ? readdirSync(process.env.STORAGE_ROOT!).flatMap((d) => (d === 'tmp' ? readdirSync(`${process.env.STORAGE_ROOT}/tmp`) : [])) : []).toEqual([])
  })

  it('refuses a declared length over the configured cap BEFORE reading (413 video_too_large) and cuts a chunked body off at the cap', async () => {
    const before = process.env.MEDIA_VIDEO_MAX_MB
    process.env.MEDIA_VIDEO_MAX_MB = '1'
    try {
      let pulled = false
      const lying = new Request(`${ORIGIN}/api/products/${productId}/images`, {
        method: 'POST', headers: { origin: ORIGIN, cookie, 'content-type': 'video/mp4', 'content-length': String(2 * 1024 * 1024) },
        body: new ReadableStream({ pull(c) { pulled = true; c.enqueue(makeVideo('mp4')); c.close() } }, { highWaterMark: 0 }), duplex: 'half',
      } as RequestInit)
      const res = await post({ request: lying, params: { productId } })
      expect([res.status, (await res.json()).error]).toEqual([413, 'video_too_large'])
      expect(pulled).toBe(false)
      const chunked = await uploadVideo(makeVideo('mp4', 1024 * 1024 + 1, 5), { length: false })
      expect([chunked.status, (await chunked.json()).error]).toEqual([413, 'video_too_large'])
      expect((await uploadVideo(makeVideo('mp4', 1024 * 1024, 6))).status).toBe(201) // exactly at the cap
    } finally {
      if (before === undefined) delete process.env.MEDIA_VIDEO_MAX_MB
      else process.env.MEDIA_VIDEO_MAX_MB = before
    }
    expect(await imageCount()).toBe(1)
    expect(uploadsInFlight()).toBe(0)
  })

  it('answers 503 busy at once when the video slot is taken (before the body is read; the photo slots do not matter), and releases its slot after every outcome', async () => {
    const held: (() => void)[] = []
    held.push(tryAcquireVideoUpload()!)
    try {
      let pulled = false
      const res = await post({
        request: new Request(`${ORIGIN}/api/products/${productId}/images`, { method: 'POST', headers: { origin: ORIGIN, cookie, 'content-type': 'video/mp4' }, body: new ReadableStream({ pull(c) { pulled = true; c.close() } }, { highWaterMark: 0 }), duplex: 'half' } as RequestInit),
        params: { productId },
      })
      expect([res.status, (await res.json()).error]).toEqual([503, 'busy'])
      expect(pulled).toBe(false)
    } finally { while (held.length) held.pop()!() }
    await uploadVideo(makeVideo('mp4'))
    await uploadVideo(new TextEncoder().encode('nope'))
    await uploadVideo(makeVideo('mp4'), { id: '00000000-0000-4000-8000-000000000000' })
    expect(uploadsInFlight()).toBe(0)
  })

  it('an unknown product is 404 and a bad id is 404; photos still need multipart (an image sent raw is refused)', async () => {
    expect((await uploadVideo(makeVideo('mp4'), { id: '00000000-0000-4000-8000-000000000000' })).status).toBe(404)
    expect((await uploadVideo(makeVideo('mp4'), { id: 'not-a-uuid' })).status).toBe(404)
    const raw = await uploadVideo(fixture('photo.jpg'), { type: 'image/jpeg' })
    expect([raw.status, (await raw.json()).error]).toEqual([415, 'image_unsupported_type'])
    expect(await imageCount()).toBe(0)
  })
})
