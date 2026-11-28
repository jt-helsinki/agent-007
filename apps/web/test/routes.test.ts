import { existsSync, readdirSync, rmSync } from 'node:fs'
import { sql } from 'drizzle-orm'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { getDb } from '@marketplace/db'
import { createAuth } from '../src/auth'
import { Route as ServeRoute } from '../src/routes/api.images.$id.$variant'
import { Route as UploadRoute } from '../src/routes/api.products.$productId.images'
import { readBodyLimited, TooLargeError } from '../src/server/read-body'
import { MAX_UPLOADS_IN_FLIGHT, tryAcquireUpload, uploadsInFlight } from '../src/server/upload-limiter'
import { createProductCore, type Ctx } from '../src/server/products.core'
import { createProductInput } from '../src/server/product-schemas'
import { owner, sessionCookie } from './auth-test-helpers'
import { fixture, resetAll, seedOwner } from './product-test-helpers'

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
afterAll(cleanStorage)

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
