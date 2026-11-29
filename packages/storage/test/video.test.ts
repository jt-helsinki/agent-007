import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { Readable } from 'node:stream'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  DEFAULT_WEB_VIDEO_MAX_BYTES, FilesystemStorage, inspectVideo, mediaResponseHeaders, MAX_RANGE_BYTES, originalKey, parseByteRange, TELEGRAM_VIDEO_MAX_BYTES, SERVABLE_VIDEO_MIMES,
} from '../src/index.ts'
import { ebml, isoBmff, makeVideo } from './video-fixtures.ts'

const LIMITS = { maxBytes: 1024 * 1024 }
const reason = (f: () => unknown) => { try { f(); return 'ok' } catch (e) { return (e as { reason?: string }).reason ?? 'other' } }
const SHA = 'a'.repeat(64)

describe('inspectVideo', () => {
  it('detects mp4, mov and webm by container bytes', () => {
    expect(inspectVideo(makeVideo('mp4'), LIMITS)).toEqual({ mime: 'video/mp4', ext: 'mp4' })
    expect(inspectVideo(makeVideo('mov'), LIMITS)).toEqual({ mime: 'video/quicktime', ext: 'mov' })
    expect(inspectVideo(makeVideo('webm'), LIMITS)).toEqual({ mime: 'video/webm', ext: 'webm' })
  })
  it('accepts the common mp4 brands and refuses HEIC, audio-only, 3GPP and unknown brands', () => {
    for (const brand of ['isom', 'mp42', 'mp41', 'avc1', 'M4V ', 'iso5', 'dash']) expect(inspectVideo(isoBmff(brand, [], 100, 1), LIMITS).mime, brand).toBe('video/mp4')
    for (const brand of ['heic', 'mif1', 'avif', 'M4A ', '3gp4', 'zzzz']) expect(reason(() => inspectVideo(isoBmff(brand, [], 100, 1), LIMITS)), brand).toBe('unsupported_type')
  })
  it('refuses matroska (mkv), a truncated or tiny ftyp, and other formats', () => {
    expect(reason(() => inspectVideo(ebml('matroska', 200), LIMITS))).toBe('unsupported_type')
    expect(reason(() => inspectVideo(Buffer.concat([Buffer.from([0, 0, 0, 8]), Buffer.from('ftypisom')]), LIMITS))).toBe('unsupported_type')
    expect(reason(() => inspectVideo(Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), LIMITS))).toBe('unsupported_type')
    expect(reason(() => inspectVideo(Buffer.from('GIF89a......................'), LIMITS))).toBe('unsupported_type')
    expect(reason(() => inspectVideo(Buffer.from('<html><script>alert(1)</script></html>'), LIMITS))).toBe('unsupported_type')
    expect(reason(() => inspectVideo(Buffer.from('RIFF....AVI LIST............'), LIMITS))).toBe('unsupported_type')
  })
  it('refuses an empty file and one over the cap (also from the declared total of a streamed prefix)', () => {
    expect(reason(() => inspectVideo(new Uint8Array(0), LIMITS))).toBe('empty')
    expect(reason(() => inspectVideo(makeVideo('mp4', 2000), { maxBytes: 1999 }))).toBe('too_large')
    expect(inspectVideo(makeVideo('mp4', 2000), { maxBytes: 2000 }).mime).toBe('video/mp4')
    expect(reason(() => inspectVideo(makeVideo('mp4').subarray(0, 64), { maxBytes: 100 }, 101))).toBe('too_large')
  })
  it('has the documented caps and mime list', () => {
    expect(TELEGRAM_VIDEO_MAX_BYTES).toBe(20 * 1024 * 1024)
    expect(DEFAULT_WEB_VIDEO_MAX_BYTES).toBe(200 * 1024 * 1024)
    expect([...SERVABLE_VIDEO_MIMES]).toEqual(['video/mp4', 'video/quicktime', 'video/webm'])
  })
  it('keys use the detected extension', () => {
    const ids = { workspaceId: '11111111-1111-4111-8111-111111111111', productId: '22222222-2222-4222-8222-222222222222', imageId: '33333333-3333-4333-8333-333333333333' }
    expect(originalKey({ ...ids, ext: 'webm' })).toBe(`originals/${ids.workspaceId}/${ids.productId}/${ids.imageId}.webm`)
  })
})

describe('parseByteRange', () => {
  it('ignores a missing header or another unit', () => {
    expect(parseByteRange(null, 1000)).toEqual({ kind: 'none' })
    expect(parseByteRange('items=0-5', 1000)).toEqual({ kind: 'none' })
  })
  it('parses start-end, open ended and suffix ranges (inclusive)', () => {
    expect(parseByteRange('bytes=0-99', 1000)).toEqual({ kind: 'range', start: 0, end: 99 })
    expect(parseByteRange('bytes=900-', 1000)).toEqual({ kind: 'range', start: 900, end: 999 })
    expect(parseByteRange('bytes=-100', 1000)).toEqual({ kind: 'range', start: 900, end: 999 })
    expect(parseByteRange('bytes=-5000', 1000)).toEqual({ kind: 'range', start: 0, end: 999 })
    expect(parseByteRange('bytes=10-5000', 1000)).toEqual({ kind: 'range', start: 10, end: 999 })
  })
  it('bounds every answer to MAX_RANGE_BYTES', () => {
    const size = 100 * 1024 * 1024
    expect(parseByteRange('bytes=0-', size)).toEqual({ kind: 'range', start: 0, end: MAX_RANGE_BYTES - 1 })
    expect(parseByteRange(`bytes=5-${size - 1}`, size)).toEqual({ kind: 'range', start: 5, end: 5 + MAX_RANGE_BYTES - 1 })
    expect(parseByteRange(`bytes=-${size}`, size)).toEqual({ kind: 'range', start: 0, end: MAX_RANGE_BYTES - 1 })
  })
  it('is unsatisfiable for several ranges, garbage, a start past the end or an empty file', () => {
    for (const h of ['bytes=0-1,5-6', 'bytes=', 'bytes=-', 'bytes=abc', 'bytes=5-2', 'bytes=1000-', 'bytes=2000-3000', 'bytes=-0', 'bytes=0-1;x', 'bytes=99999999999999999-']) {
      expect(parseByteRange(h, 1000), h).toEqual({ kind: 'unsatisfiable' })
    }
    expect(parseByteRange('bytes=0-1', 0)).toEqual({ kind: 'unsatisfiable' })
  })
})

describe('mediaResponseHeaders', () => {
  const base = { mime: 'video/mp4', bytes: 1000, sha256: SHA }
  it('sets the allowlisted type, nosniff, the strict CSP and Accept-Ranges', () => {
    expect(mediaResponseHeaders(base)).toMatchObject({
      'Content-Type': 'video/mp4', 'Content-Length': '1000', 'Accept-Ranges': 'bytes', 'X-Content-Type-Options': 'nosniff', 'Content-Disposition': 'inline',
      'Content-Security-Policy': "default-src 'none'; sandbox", ETag: `"${SHA}"`,
    })
  })
  it('describes a 206 with Content-Range and the range length', () => {
    const h = mediaResponseHeaders(base, { start: 10, end: 19 })!
    expect(h['Content-Range']).toBe('bytes 10-19/1000')
    expect(h['Content-Length']).toBe('10')
  })
  it('never serves another type (an image, html, svg, an invented video type) as video', () => {
    for (const mime of ['image/png', 'text/html', 'image/svg+xml', 'video/x-matroska', 'video/mp4; charset=x', 'application/octet-stream']) expect(mediaResponseHeaders({ ...base, mime }), mime).toBeNull()
  })
  it('refuses a range outside the file or a bad hash/size', () => {
    expect(mediaResponseHeaders(base, { start: 0, end: 1000 })).toBeNull()
    expect(mediaResponseHeaders({ ...base, sha256: 'x' })).toBeNull()
    expect(mediaResponseHeaders({ ...base, bytes: 0 })).toBeNull()
  })
})

describe('FilesystemStorage range reads', () => {
  let root: string
  beforeEach(async () => { root = await mkdtemp(join(tmpdir(), 'mm-video-')) })
  afterEach(async () => { await rm(root, { recursive: true, force: true }) })
  const read = async (s: Readable) => { const parts: Buffer[] = []; for await (const c of s) parts.push(c as Buffer); return Buffer.concat(parts) }
  it('streams exactly the inclusive range and refuses one outside the file', async () => {
    const storage = new FilesystemStorage(root)
    const bytes = makeVideo('mp4', 300, 7)
    const key = originalKey({ workspaceId: '11111111-1111-4111-8111-111111111111', productId: '22222222-2222-4222-8222-222222222222', imageId: '33333333-3333-4333-8333-333333333333', ext: 'mp4' })
    await storage.put(key, bytes, { maxBytes: 1000 })
    expect((await read((await storage.get(key, { range: { start: 10, end: 19 } })).stream)).equals(bytes.subarray(10, 20))).toBe(true)
    expect((await read((await storage.get(key, { range: { start: 290, end: 299 } })).stream)).equals(bytes.subarray(290))).toBe(true)
    await expect(storage.get(key, { range: { start: 0, end: 300 } })).rejects.toMatchObject({ code: 'io_error' })
    expect((await read((await storage.get(key)).stream)).equals(bytes)).toBe(true)
  })
})
