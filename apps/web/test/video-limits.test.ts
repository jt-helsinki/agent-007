// Video upload limits (task C09 review fixes): own limiter (1 slot) that never starves photos, idle timeout and overall deadline that
// free the slot and the temp file, the request body released on every early exit, and the Node requestTimeout raise.
import { existsSync, readdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'
import { sql } from 'drizzle-orm'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { getDb } from '@marketplace/db'
import { createAuth } from '../src/auth'
import { Route as UploadRoute } from '../src/routes/api.products.$productId.images'
import { createProductCore } from '../src/server/products.core'
import { createProductInput } from '../src/server/product-schemas'
import { tryAcquireVideoUpload, uploadsInFlight, videoUploadsInFlight } from '../src/server/upload-limiter'
import { ensureRequestTimeout, guardedBody, videoDeadlineMs } from '../src/server/video-stream'
import { owner, sessionCookie } from './auth-test-helpers'
import { fixture, resetAll, restoreSingleWorkspace, seedOwner } from './product-test-helpers'
import { makeVideo } from '../../../packages/storage/test/video-fixtures'

// Short real timers for the route tests (the production values are 60 s and 5 to 30 minutes).
vi.mock('../src/server/video-stream', async (original) => {
  const real = await original<typeof import('../src/server/video-stream')>()
  return { ...real, VIDEO_IDLE_TIMEOUT_MS: 250, videoDeadlineMs: (max: number) => ((globalThis as { __deadline?: number }).__deadline ?? real.videoDeadlineMs(max)) }
})

const post = (UploadRoute.options as any).server.handlers.POST as (a: { request: Request; params: { productId: string } }) => Promise<Response>
const ORIGIN = process.env.BETTER_AUTH_URL!
let cookie: string
let productId: string

beforeEach(async () => {
  await resetAll()
  const root = process.env.STORAGE_ROOT!
  if (!root.includes('marketplace-web-test-')) throw new Error('refusing to clean a directory that is not the per-run test storage')
  rmSync(root, { recursive: true, force: true })
  delete (globalThis as { __deadline?: number }).__deadline
  const ctx = await seedOwner()
  const response = await createAuth({ allowSignUp: false }).api.signInEmail({ body: { email: owner.email, password: owner.password }, asResponse: true })
  cookie = sessionCookie(response).pair
  productId = (await createProductCore(getDb(), ctx, createProductInput.parse({ originalTitle: 'Lamp', currency: 'EUR' }))).product.id
})
afterAll(async () => {
  await restoreSingleWorkspace()
  rmSync(process.env.STORAGE_ROOT!, { recursive: true, force: true })
})

const imageCount = async () => (await getDb().execute(sql`select count(*)::int as n from product_images`)).rows[0]!.n
const tmpFiles = () => {
  const dir = join(process.env.STORAGE_ROOT!, 'tmp')
  return existsSync(dir) ? readdirSync(dir) : []
}
/** A raw video request whose body is a scripted ReadableStream; `cancelled()` says whether the source was cancelled. */
function videoRequest(start: (c: ReadableStreamDefaultController<Uint8Array>) => void | (() => void), extra: Record<string, string> = {}, runtime?: unknown) {
  let cancelled = false
  let stop: (() => void) | void
  const body = new ReadableStream<Uint8Array>({ start: (c) => { stop = start(c) }, cancel() { cancelled = true; stop?.() } }, { highWaterMark: 0 })
  const request = new Request(`${ORIGIN}/api/products/${productId}/images`, { method: 'POST', headers: { origin: ORIGIN, cookie, 'content-type': 'video/mp4', ...extra }, body, duplex: 'half' } as RequestInit)
  if (runtime) (request as any).runtime = runtime
  return { request, cancelled: () => cancelled }
}
const send = (request: Request) => post({ request, params: { productId } })
const until = async (what: string, ok: () => boolean, ms = 3000) => {
  const t0 = Date.now()
  while (!ok()) {
    if (Date.now() - t0 > ms) throw new Error(`timed out waiting for ${what}`)
    await new Promise((r) => setTimeout(r, 10))
  }
}
const photo = () => {
  const form = new FormData()
  form.set('file', new File([fixture('photo.jpg') as BlobPart], 'a.jpg', { type: 'image/jpeg' }))
  return post({ request: new Request(`${ORIGIN}/api/products/${productId}/images`, { method: 'POST', headers: { origin: ORIGIN, cookie }, body: form }), params: { productId } })
}

describe('video limiter is separate from the photo limiter', () => {
  it('one video slot: a second video is 503 busy at once (body cancelled, not read) while a photo upload is still admitted', async () => {
    const first = videoRequest((c) => { c.enqueue(new Uint8Array(makeVideo('mp4', 8192, 1))) /* then stalls */ })
    const running = send(first.request)
    await until('the video slot', () => videoUploadsInFlight() === 1)
    expect(uploadsInFlight()).toBe(0) // the photo slots are untouched by a running video
    const second = videoRequest((c) => c.enqueue(new Uint8Array(makeVideo('mp4', 8192, 2))))
    const busy = await send(second.request)
    expect([busy.status, (await busy.json()).error]).toEqual([503, 'busy'])
    expect(second.cancelled()).toBe(true)
    const p = await photo()
    expect(p.status).toBe(201) // not starved by the long video
    const res = await running // the stall ends by the idle timeout
    expect([res.status, (await res.json()).error]).toEqual([408, 'video_timeout'])
    expect(videoUploadsInFlight()).toBe(0)
    expect(tryAcquireVideoUpload()?.()).toBeUndefined() // the slot is free again
  })

  it('photo slots do not block a video either: three photo slots held, a video is still admitted', async () => {
    const { tryAcquireUpload } = await import('../src/server/upload-limiter')
    const held = [tryAcquireUpload()!, tryAcquireUpload()!, tryAcquireUpload()!]
    try {
      const ok = videoRequest((c) => { c.enqueue(new Uint8Array(makeVideo('mp4', 3000, 3))); c.close() })
      expect((await send(ok.request)).status).toBe(201)
    } finally { held.forEach((r) => r()) }
  })
})

describe('idle timeout and overall deadline', () => {
  it('a stalled body is aborted (408 video_timeout), the source is cancelled, the slot is freed and no row or temp file is left', async () => {
    const stalled = videoRequest((c) => { c.enqueue(new Uint8Array(makeVideo('mp4', 8192, 4))) })
    const t0 = Date.now()
    const res = await send(stalled.request)
    expect([res.status, (await res.json()).error]).toEqual([408, 'video_timeout'])
    expect(Date.now() - t0).toBeLessThan(3000)
    expect(stalled.cancelled()).toBe(true)
    expect(videoUploadsInFlight()).toBe(0)
    expect(await imageCount()).toBe(0)
    expect(tmpFiles()).toEqual([])
    expect((await videoRequestOk()).status).toBe(201) // and the next upload works
  })

  it('a slow trickle that never idles is still stopped by the overall deadline', async () => {
    ;(globalThis as { __deadline?: number }).__deadline = 900
    let timer: NodeJS.Timeout
    const trickle = videoRequest((c) => {
      c.enqueue(new Uint8Array(makeVideo('mp4', 8192, 5)))
      timer = setInterval(() => { try { c.enqueue(new Uint8Array(100)) } catch { /* closed */ } }, 80)
      return () => clearInterval(timer)
    })
    const t0 = Date.now()
    const res = await send(trickle.request)
    expect([res.status, (await res.json()).error]).toEqual([408, 'video_timeout'])
    expect(Date.now() - t0).toBeLessThan(2500)
    expect(Date.now() - t0).toBeGreaterThanOrEqual(850)
    expect(videoUploadsInFlight()).toBe(0)
    expect(await imageCount()).toBe(0)
    expect(tmpFiles()).toEqual([])
  })

  it('the deadline scales with the cap and is bounded: 5 minutes at least, 30 minutes at most', async () => {
    const real = await vi.importActual<typeof import('../src/server/video-stream')>('../src/server/video-stream')
    const MIB = 1024 * 1024
    expect(real.videoDeadlineMs(1 * MIB)).toBe(5 * 60_000)
    expect(real.videoDeadlineMs(200 * MIB)).toBe(800_000)
    expect(real.videoDeadlineMs(1024 * MIB)).toBe(30 * 60_000)
    expect(real.VIDEO_IDLE_TIMEOUT_MS).toBe(60_000)
    expect(videoDeadlineMs).toBeTypeOf('function')
  })

  it('guardedBody passes chunks through, times out a stalled source and destroys it every time', async () => {
    const chunks = async function* () { yield new Uint8Array([1]); yield new Uint8Array([2]) }
    const seen: number[] = []
    for await (const c of guardedBody({ [Symbol.asyncIterator]: chunks }, { idleMs: 1000, deadlineMs: 5000 })) seen.push(c[0]!)
    expect(seen).toEqual([1, 2])
    let destroyed = false
    const stalled = { destroy: () => { destroyed = true }, [Symbol.asyncIterator]: () => ({ next: () => new Promise<never>(() => {}), return: () => new Promise<never>(() => {}) }) }
    await expect((async () => { for await (const _ of guardedBody(stalled as never, { idleMs: 50, deadlineMs: 5000 })) { /* */ } })()).rejects.toMatchObject({ message: 'video_timeout', status: 408 })
    expect(destroyed).toBe(true)
  })
})

async function videoRequestOk() {
  return send(videoRequest((c) => { c.enqueue(new Uint8Array(makeVideo('mp4', 3000, 9))); c.close() }).request)
}

describe('the request body is released on every early exit', () => {
  it('refused by signature (415), by a declared length over the cap (413), by a chunked over-cap body, and for an unknown product', async () => {
    const html = videoRequest((c) => c.enqueue(new TextEncoder().encode('<html>'.repeat(3000))))
    expect((await send(html.request)).status).toBe(415)
    expect(html.cancelled()).toBe(true)

    const before = process.env.MEDIA_VIDEO_MAX_MB
    process.env.MEDIA_VIDEO_MAX_MB = '1'
    try {
      const declared = videoRequest((c) => c.enqueue(new Uint8Array(makeVideo('mp4'))), { 'content-length': String(2 * 1024 * 1024) })
      expect((await send(declared.request)).status).toBe(413)
      expect(declared.cancelled()).toBe(true)
      let sent = 0
      const chunked = videoRequest((c) => {
        const t = setInterval(() => { try { c.enqueue(sent === 0 ? new Uint8Array(makeVideo('mp4', 64 * 1024, 6)) : new Uint8Array(64 * 1024)); sent++ } catch { clearInterval(t) } }, 1)
        return () => clearInterval(t)
      })
      expect((await send(chunked.request)).status).toBe(413)
      expect(chunked.cancelled()).toBe(true)
    } finally {
      if (before === undefined) delete process.env.MEDIA_VIDEO_MAX_MB
      else process.env.MEDIA_VIDEO_MAX_MB = before
    }
    const unknown = videoRequest((c) => c.enqueue(new Uint8Array(makeVideo('mp4'))))
    const res = await post({ request: unknown.request, params: { productId: '00000000-0000-4000-8000-000000000000' } })
    expect(res.status).toBe(404)
    expect(videoUploadsInFlight()).toBe(0)
    expect(await imageCount()).toBe(0)
  })
})

describe("Node's requestTimeout", () => {
  it('ensureRequestTimeout raises a lower limit, never lowers or disables one, and does nothing without a Node server', () => {
    const fake = (requestTimeout: number) => {
      const server = { requestTimeout }
      return { server, request: { runtime: { node: { req: { socket: { server } } } } } as unknown as Request }
    }
    const a = fake(300_000)
    expect(ensureRequestTimeout(a.request, 1_860_000)).toBe(1_860_000)
    expect(a.server.requestTimeout).toBe(1_860_000)
    const b = fake(5_000_000)
    expect(ensureRequestTimeout(b.request, 1_860_000)).toBe(5_000_000)
    const c = fake(0)
    expect(ensureRequestTimeout(c.request, 1_860_000)).toBe(0)
    expect(ensureRequestTimeout(new Request(ORIGIN), 1_860_000)).toBeNull()
  })

  it('the video route raises the server limit for a legitimate upload', async () => {
    const server = { requestTimeout: 300_000 }
    ;(globalThis as { __deadline?: number }).__deadline = 1_800_000
    const r = videoRequest((c) => { c.enqueue(new Uint8Array(makeVideo('mp4', 3000, 8))); c.close() }, {}, { node: { req: { socket: { server } } } })
    expect((await send(r.request)).status).toBe(201)
    expect(server.requestTimeout).toBe(1_860_000)
  })
})
