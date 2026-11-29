// Memory of a LARGE streamed video upload (task C09), through the real upload route handler: a 200 MiB body arrives as a web
// ReadableStream (like the socket), is hashed and written to disk chunk by chunk and must never be buffered whole. The peak resident
// set growth is sampled while it runs. The bound is generous (a regression that buffered the body would add 200 MiB or more); the
// measured numbers are printed and recorded in docs/storage.md.
import { rmSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { sql } from 'drizzle-orm'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { getDb } from '@marketplace/db'
import { createAuth } from '../src/auth'
import { Route as UploadRoute } from '../src/routes/api.products.$productId.images'
import { createProductCore } from '../src/server/products.core'
import { createProductInput } from '../src/server/product-schemas'
import { owner, sessionCookie } from './auth-test-helpers'
import { resetAll, restoreSingleWorkspace, seedOwner } from './product-test-helpers'
import { makeVideo } from '../../../packages/storage/test/video-fixtures'

const post = (UploadRoute.options as any).server.handlers.POST as (a: { request: Request; params: { productId: string } }) => Promise<Response>
const ORIGIN = process.env.BETTER_AUTH_URL!
const MIB = 1024 * 1024
let cookie: string
let productId: string

beforeEach(async () => {
  await resetAll()
  const ctx = await seedOwner()
  const response = await createAuth({ allowSignUp: false }).api.signInEmail({ body: { email: owner.email, password: owner.password }, asResponse: true })
  cookie = sessionCookie(response).pair
  productId = (await createProductCore(getDb(), ctx, createProductInput.parse({ originalTitle: 'Lamp', currency: 'EUR' }))).product.id
})
afterAll(async () => {
  await restoreSingleWorkspace()
  rmSync(process.env.STORAGE_ROOT!, { recursive: true, force: true })
})

describe('streamed video upload memory', () => {
  it('a 200 MiB upload keeps the resident set growth far below the file size and is stored whole', async () => {
    const total = Number(process.env.VIDEO_MEMORY_TEST_MIB ?? 200) * MIB // 200 by default; the size is only changeable here to show that growth does not follow it
    const chunk = 256 * 1024 // a socket delivers kilobytes at a time
    const head = makeVideo('mp4', 8192, 1)
    const filler = Buffer.alloc(chunk, 7)
    let sent = 0
    const body = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (sent >= total) return controller.close()
        const part = sent === 0 ? Buffer.concat([head, filler.subarray(0, chunk - head.length)]) : filler
        sent += part.length
        controller.enqueue(new Uint8Array(part)) // a fresh copy per chunk, as a socket would hand over
      },
    }, { highWaterMark: 0 })
    global.gc?.()
    const baseline = process.memoryUsage()
    let peakRss = baseline.rss
    let peakHeap = baseline.heapUsed
    const sampler = setInterval(() => {
      const m = process.memoryUsage()
      peakRss = Math.max(peakRss, m.rss)
      peakHeap = Math.max(peakHeap, m.heapUsed)
    }, 5)
    const started = Date.now()
    const previous = process.env.MEDIA_VIDEO_MAX_MB
    process.env.MEDIA_VIDEO_MAX_MB = '1024'
    let res: Response
    try {
      res = await post({
        request: new Request(`${ORIGIN}/api/products/${productId}/images`, {
          method: 'POST', headers: { origin: ORIGIN, cookie, 'content-type': 'video/mp4', 'content-length': String(total) }, body, duplex: 'half',
        } as RequestInit),
        params: { productId },
      })
    } finally {
      clearInterval(sampler)
      if (previous === undefined) delete process.env.MEDIA_VIDEO_MAX_MB
      else process.env.MEDIA_VIDEO_MAX_MB = previous
    }
    const seconds = (Date.now() - started) / 1000
    expect(res.status).toBe(201)
    const row = (await getDb().execute(sql`select storage_key, bytes from product_images`)).rows[0] as { storage_key: string; bytes: number }
    expect(Number(row.bytes)).toBe(sent)
    expect(statSync(join(process.env.STORAGE_ROOT!, row.storage_key)).size).toBe(sent)
    const rssGrowthMiB = (peakRss - baseline.rss) / MIB
    const heapGrowthMiB = (peakHeap - baseline.heapUsed) / MIB
    console.info(`[video-memory] ${sent / MIB} MiB streamed in ${seconds.toFixed(1)} s; peak RSS growth ${rssGrowthMiB.toFixed(1)} MiB, peak heap growth ${heapGrowthMiB.toFixed(1)} MiB (baseline RSS ${(baseline.rss / MIB).toFixed(0)} MiB)`)
    expect(rssGrowthMiB).toBeLessThan(128) // buffering the body (even once) would be 200 MiB or more
    expect(heapGrowthMiB).toBeLessThan(64)
  }, 120_000)
})
