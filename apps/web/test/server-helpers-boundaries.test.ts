// Mutation-testing additions (task C10): body size limits and upload slots (pure, no database).
import { describe, expect, it } from 'vitest'
import { readBodyLimited, TooLargeError } from '../src/server/read-body'
import { MAX_UPLOADS_IN_FLIGHT, MAX_VIDEO_UPLOADS_IN_FLIGHT, tryAcquireUpload, tryAcquireVideoUpload, uploadsInFlight, videoUploadsInFlight } from '../src/server/upload-limiter'

const req = (body: BodyInit | null, headers: Record<string, string> = {}) => new Request('http://x.test/', { method: 'POST', body, headers, ...(body ? { duplex: 'half' } : {}) } as RequestInit)

describe('readBodyLimited', () => {
  it('returns the bytes up to and including the cap, in order', async () => {
    const out = await readBodyLimited(req(new Uint8Array([1, 2, 3, 4, 5])), 5)
    expect([...out]).toEqual([1, 2, 3, 4, 5])
    expect([...(await readBodyLimited(req(new Uint8Array([9])), 1))]).toEqual([9])
  })
  it('refuses a body one byte over the cap, streamed or declared, with a TooLargeError named too_large', async () => {
    const e = await readBodyLimited(req(new Uint8Array(6)), 5).catch((x) => x)
    expect(e).toBeInstanceOf(TooLargeError)
    expect([e.name, e.message]).toEqual(['TooLargeError', 'too_large'])
    expect(await readBodyLimited(req('x', { 'content-length': '6' }), 5).catch((x) => x)).toBeInstanceOf(TooLargeError)
    expect([...(await readBodyLimited(req(new Uint8Array(3), { 'content-length': '5' }), 5))]).toHaveLength(3) // exactly at the cap is fine
  })
  it('a declared length over the cap is refused although the body itself is small', async () => {
    const body = new ReadableStream({ start(c) { c.enqueue(new Uint8Array(1)); c.close() } })
    expect(await readBodyLimited(req(body, { 'content-length': '999' }), 5).catch((x) => x)).toBeInstanceOf(TooLargeError)
  })
  it('cuts a chunked body off as soon as the running total passes the cap and cancels the stream', async () => {
    let cancelled = false
    let pulls = 0
    const body = new ReadableStream({ pull(c) { pulls++; c.enqueue(new Uint8Array(4)) }, cancel() { cancelled = true } })
    expect(await readBodyLimited(req(body), 10).catch((x) => x)).toBeInstanceOf(TooLargeError)
    expect(cancelled).toBe(true)
    expect(pulls).toBeLessThan(10)
  })
  it('an empty request yields no bytes; many chunks are joined', async () => {
    expect((await readBodyLimited(new Request('http://x.test/'), 5)).length).toBe(0)
    const chunks = new ReadableStream({ start(c) { c.enqueue(new Uint8Array([1, 2])); c.enqueue(new Uint8Array([3])); c.enqueue(new Uint8Array([4, 5])); c.close() } })
    expect([...(await readBodyLimited(req(chunks), 5))]).toEqual([1, 2, 3, 4, 5])
  })
})

describe('upload slots', () => {
  it('three photo slots, released once each, and a double release frees only one', () => {
    expect(MAX_UPLOADS_IN_FLIGHT).toBe(3)
    const releases = [tryAcquireUpload(), tryAcquireUpload(), tryAcquireUpload()]
    expect(releases.every((r) => r !== null)).toBe(true)
    expect(uploadsInFlight()).toBe(3)
    expect(tryAcquireUpload()).toBeNull()
    releases[0]!()
    releases[0]!()
    expect(uploadsInFlight()).toBe(2)
    const again = tryAcquireUpload()
    expect(again).not.toBeNull()
    expect(tryAcquireUpload()).toBeNull()
    again!()
    releases[1]!()
    releases[2]!()
    expect(uploadsInFlight()).toBe(0)
  })
  it('one video slot, independent of the photo slots, with an idempotent release', () => {
    expect(MAX_VIDEO_UPLOADS_IN_FLIGHT).toBe(1)
    const photo = tryAcquireUpload()
    const video = tryAcquireVideoUpload()
    expect(video).not.toBeNull()
    expect(videoUploadsInFlight()).toBe(1)
    expect(tryAcquireVideoUpload()).toBeNull()
    expect(uploadsInFlight()).toBe(1)
    video!()
    video!()
    expect(videoUploadsInFlight()).toBe(0)
    const next = tryAcquireVideoUpload()
    expect(next).not.toBeNull()
    expect(tryAcquireVideoUpload()).toBeNull()
    next!()
    photo!()
    expect(videoUploadsInFlight()).toBe(0)
    expect(uploadsInFlight()).toBe(0)
  })
})
