import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { DEFAULT_IMAGE_LIMITS, imageResponseHeaders, inspectImage } from '../src/index.ts'

const fx = (n: string) => new Uint8Array(readFileSync(join(__dirname, 'fixtures', n)))
const reason = (f: () => unknown) => { try { f(); return 'ok' } catch (e) { return (e as { reason?: string }).reason ?? 'other' } }

describe('inspectImage', () => {
  it('detects PNG and JPEG by magic bytes and reads the size', () => {
    expect(inspectImage(fx('photo.png'))).toEqual({ mime: 'image/png', width: 16, height: 8, ext: 'png' })
    expect(inspectImage(fx('photo.jpg'))).toEqual({ mime: 'image/jpeg', width: 16, height: 8, ext: 'jpg' })
  })

  it('detects a minimal WebP header', () => {
    const b = Buffer.alloc(30)
    b.write('RIFF', 0); b.writeUInt32LE(22, 4); b.write('WEBPVP8X', 8); b.writeUInt32LE(10, 16)
    b.writeUIntLE(99, 24, 3); b.writeUIntLE(49, 27, 3)
    expect(inspectImage(b)).toMatchObject({ mime: 'image/webp', width: 100, height: 50 })
  })

  it('ignores the declared extension for detection but rejects a mismatch', () => {
    expect(inspectImage(fx('photo.jpg'), DEFAULT_IMAGE_LIMITS, 'JPEG').mime).toBe('image/jpeg')
    expect(reason(() => inspectImage(fx('photo.png'), DEFAULT_IMAGE_LIMITS, 'jpg'))).toBe('extension_mismatch')
  })

  it('rejects SVG, text, GIF and empty input', () => {
    expect(reason(() => inspectImage(fx('vector.svg'), DEFAULT_IMAGE_LIMITS, 'png'))).toBe('unsupported_type')
    expect(reason(() => inspectImage(new TextEncoder().encode('<html></html>')))).toBe('unsupported_type')
    expect(reason(() => inspectImage(new TextEncoder().encode('GIF89a......')))).toBe('unsupported_type')
    expect(reason(() => inspectImage(new Uint8Array()))).toBe('empty')
  })

  it('rejects truncated files', () => {
    const png = fx('photo.png'), jpg = fx('photo.jpg')
    expect(reason(() => inspectImage(png.subarray(0, png.length - 20)))).toBe('truncated')
    expect(reason(() => inspectImage(jpg.subarray(0, jpg.length - 30)))).toBe('truncated')
    expect(reason(() => inspectImage(png.subarray(0, 10)))).toBe('corrupt')
  })

  it('defaults to 24 million pixels: a 30 MP header is refused', () => {
    expect(DEFAULT_IMAGE_LIMITS.maxPixels).toBe(24_000_000)
    const png = Buffer.from(fx('photo.png'))
    png.writeUInt32BE(6000, 16)
    png.writeUInt32BE(5000, 20)
    expect(reason(() => inspectImage(png))).toBe('dimensions_too_large')
    png.writeUInt32BE(4000, 20) // 24 MP exactly is allowed
    expect(inspectImage(png)).toMatchObject({ width: 6000, height: 4000 })
  })

  it('detects the WebP fixture and refuses an animated WebP', () => {
    expect(inspectImage(fx('photo.webp'))).toEqual({ mime: 'image/webp', width: 16, height: 8, ext: 'webp' })
    expect(reason(() => inspectImage(fx('animated.webp')))).toBe('unsupported_type')
  })

  it('refuses trailing data after the end marker (accepted strictness)', () => {
    expect(reason(() => inspectImage(Buffer.concat([fx('photo.png'), Buffer.from('trailer')])))).toBe('truncated')
    expect(reason(() => inspectImage(Buffer.concat([fx('photo.jpg'), Buffer.from('trailer')])))).toBe('truncated')
    expect(inspectImage(Buffer.concat([fx('photo.jpg'), Buffer.alloc(4)])).mime).toBe('image/jpeg')
  })

  it('rejects a decompression bomb header and honours the other limits', () => {
    expect(reason(() => inspectImage(fx('bomb.png')))).toBe('dimensions_too_large')
    expect(reason(() => inspectImage(fx('photo.png'), { ...DEFAULT_IMAGE_LIMITS, maxPixels: 100 }))).toBe('dimensions_too_large')
    expect(reason(() => inspectImage(fx('photo.png'), { ...DEFAULT_IMAGE_LIMITS, maxWidth: 8 }))).toBe('dimensions_too_large')
    expect(reason(() => inspectImage(fx('photo.png'), { ...DEFAULT_IMAGE_LIMITS, maxBytes: 10 }))).toBe('too_large')
  })
})

describe('imageResponseHeaders', () => {
  const ok = { mime: 'image/png', bytes: 10, sha256: 'a'.repeat(64) }
  it('sets nosniff, a fixed type from the row and an inline disposition', () => {
    const h = imageResponseHeaders(ok)!
    expect(h['X-Content-Type-Options']).toBe('nosniff')
    expect(h['Content-Type']).toBe('image/png')
    expect(h['Content-Disposition']).toBe('inline')
    expect(h['Cache-Control']).toMatch(/^private/)
  })
  it('refuses to serve SVG, HTML or malformed rows', () => {
    expect(imageResponseHeaders({ ...ok, mime: 'image/svg+xml' })).toBeNull()
    expect(imageResponseHeaders({ ...ok, mime: 'text/html' })).toBeNull()
    expect(imageResponseHeaders({ ...ok, sha256: 'x' })).toBeNull()
  })
})
