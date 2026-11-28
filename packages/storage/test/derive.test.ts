import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { DEFAULT_IMAGE_LIMITS, inspectImage } from '../src/index.ts'
import { deriveImage } from '../src/derive.ts'

const fx = (n: string) => new Uint8Array(readFileSync(join(__dirname, 'fixtures', n)))
const has = (b: Uint8Array, s: string) => Buffer.from(b).includes(Buffer.from(s))
const reason = async (p: Promise<unknown>) => p.then(() => 'ok', (e) => (e as { reason?: string }).reason ?? `other:${String(e)}`)

describe('deriveImage', () => {
  it('produces thumb and web variants that never upscale, with a checksum, for a PNG', async () => {
    const r = await deriveImage(fx('photo.png'))
    expect(r.source).toMatchObject({ mime: 'image/png', width: 16, height: 8 })
    expect(r.variants.map((v) => [v.variant, v.width, v.height, v.mime])).toEqual([
      ['thumb-320', 16, 8, 'image/png'],
      ['web-1600', 16, 8, 'image/png'],
    ])
    for (const v of r.variants) {
      expect(inspectImage(v.bytes)).toMatchObject({ mime: 'image/png', width: v.width, height: v.height })
      expect(v.sha256).toMatch(/^[0-9a-f]{64}$/)
    }
  })

  it('shrinks to the longest edge and keeps the aspect ratio', async () => {
    const r = await deriveImage(fx('photo.png'), { variants: [{ variant: 'small-4', maxEdge: 4 }] })
    expect(r.variants[0]).toMatchObject({ width: 4, height: 2 })
  })

  it.each(['photo.png', 'photo-exif-rotated.jpg', 'photo.webp'])('is deterministic for %s and records the recipe', async (name) => {
    const a = await deriveImage(fx(name))
    const b = await deriveImage(fx(name))
    expect(a.variants.map((v) => v.sha256)).toEqual(b.variants.map((v) => v.sha256))
    expect(a.variants.map((v) => Buffer.from(v.bytes).equals(Buffer.from(b.variants[a.variants.indexOf(v)]!.bytes)))).toEqual([true, true])
    for (const v of a.variants) expect(v.recipe).toMatch(/^v1\|@jsquash\/(jpeg|png|webp)@\d+\.\d+\.\d+\|box\|(q\d+|lossless)$/)
  })

  it('round-trips WebP: variants, sizes, metadata dropped', async () => {
    const input = fx('photo.webp')
    expect(has(input, 'GPSLatitude')).toBe(true)
    const r = await deriveImage(input)
    expect(r.source).toMatchObject({ mime: 'image/webp', width: 16, height: 8 })
    expect(r.variants.map((v) => [v.variant, v.width, v.height, v.mime, v.recipe])).toEqual([
      ['thumb-320', 16, 8, 'image/webp', 'v1|@jsquash/webp@1.5.0|box|q80'],
      ['web-1600', 16, 8, 'image/webp', 'v1|@jsquash/webp@1.5.0|box|q80'],
    ])
    for (const v of r.variants) {
      expect(inspectImage(v.bytes)).toMatchObject({ mime: 'image/webp', width: 16, height: 8 })
      for (const s of ['EXIF', 'GPS', 'SN-12345']) expect(has(v.bytes, s), s).toBe(false)
    }
  })

  it('refuses an animated WebP before decoding', async () => {
    expect(await reason(deriveImage(fx('animated.webp')))).toBe('unsupported_type')
  })

  it('drops EXIF, GPS, comments and applies the orientation before dropping it (JPEG)', async () => {
    const input = fx('photo-exif-rotated.jpg')
    expect(has(input, 'Exif')).toBe(true)
    expect(has(input, 'GPSLatitude')).toBe(true)
    expect(has(input, 'camera-owner-secret')).toBe(true)
    const r = await deriveImage(input)
    // stored 16x8 with orientation 6 (rotate 90 clockwise): displayed 8x16
    expect(r.source).toMatchObject({ mime: 'image/jpeg', width: 16, height: 8 })
    for (const v of r.variants) {
      expect(inspectImage(v.bytes)).toMatchObject({ mime: 'image/jpeg', width: 8, height: 16 })
      expect(v).toMatchObject({ width: 8, height: 16 })
      for (const s of ['Exif', 'GPS', 'camera-owner-secret', 'SN-12345', 'ICC_PROFILE']) expect(has(v.bytes, s), s).toBe(false)
    }
  })

  it('rotates in the right direction (orientation 6 = 90 degrees clockwise)', async () => {
    // Fixture pixel (x, y) is (red = 16x, green = 30y). After a clockwise turn the original top-left lands at the top-right.
    const { variants } = await deriveImage(fx('photo-exif-rotated.jpg'), { variants: [{ variant: 'full', maxEdge: 100 }] })
    const jpeg = await import('@jsquash/jpeg/decode.js')
    const wasm = await import('node:fs/promises').then((f) => f.readFile(join(__dirname, '../node_modules/@jsquash/jpeg/codec/dec/mozjpeg_dec.wasm')))
    await jpeg.init(await WebAssembly.compile(wasm))
    const raw = variants[0]!.bytes
    const img = await jpeg.default(raw.buffer.slice(raw.byteOffset, raw.byteOffset + raw.byteLength) as ArrayBuffer, { preserveOrientation: false })
    const px = (x: number, y: number) => [img.data[(y * img.width + x) * 4]!, img.data[(y * img.width + x) * 4 + 1]!]
    const [r0, g0] = px(img.width - 1, 0)
    const [r1, g1] = px(0, 0)
    expect(r0).toBeLessThan(40); expect(g0).toBeLessThan(40) // original (0,0)
    expect(g1).toBeGreaterThan(150) // original bottom-left (0,7)
  })

  it('re-encodes WebP and PNG output without the input metadata strings', async () => {
    const png = fx('photo.png')
    const withText = Buffer.concat([png.subarray(0, png.length - 12), Buffer.from('0000000a74455874636f6d6d656e7400736563726574ffffffff', 'hex'), png.subarray(png.length - 12)])
    expect(has(withText, 'comment')).toBe(true)
    const r = await deriveImage(withText)
    expect(has(r.variants[0]!.bytes, 'comment')).toBe(false)
  })

  it('rejects SVG, non-images, truncated files, wrong extensions and oversized pixels BEFORE decoding', async () => {
    expect(await reason(deriveImage(fx('vector.svg')))).toBe('unsupported_type')
    expect(await reason(deriveImage(new TextEncoder().encode('not an image')))).toBe('unsupported_type')
    const png = fx('photo.png')
    expect(await reason(deriveImage(png.subarray(0, png.length - 20)))).toBe('truncated')
    expect(await reason(deriveImage(fx('photo.png'), { declaredExt: 'jpg' }))).toBe('extension_mismatch')
    expect(await reason(deriveImage(fx('bomb.png')))).toBe('dimensions_too_large')
    expect(await reason(deriveImage(fx('photo.png'), { limits: { ...DEFAULT_IMAGE_LIMITS, maxPixels: 100 } }))).toBe('dimensions_too_large')
  })

  it('reports a valid header over garbage data as corrupt, not a crash', async () => {
    const png = Buffer.from(fx('photo.png'))
    png.fill(0x41, 40, 100)
    expect(await reason(deriveImage(png))).toBe('corrupt')
  })
})
