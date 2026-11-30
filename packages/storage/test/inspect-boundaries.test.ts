// Mutation-testing additions (task C10): synthetic PNG, JPEG and WebP headers for every branch of inspectImage.
import { describe, expect, it } from 'vitest'
import { DEFAULT_IMAGE_LIMITS, ImageRejectedError, inspectImage, type ImageLimits } from '../src/index.ts'

const BIG: ImageLimits = { maxBytes: 1 << 20, maxWidth: 70000, maxHeight: 70000, maxPixels: 1e12 }
const reason = (f: () => unknown) => {
  try {
    f()
    return 'ok'
  } catch (e) {
    expect(e).toBeInstanceOf(ImageRejectedError)
    expect((e as Error).name).toBe('ImageRejectedError')
    expect((e as Error).message).toBe((e as ImageRejectedError).reason)
    return (e as ImageRejectedError).reason
  }
}

const u32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255]
const u32le = (n: number) => u32(n).reverse()
const ascii = (s: string) => [...s].map((c) => c.charCodeAt(0))

function png(w: number, h: number, interlace = 0, tail: number[] = [0, 0, 0, 0, ...ascii('IEND'), 0, 0, 0, 0]): Uint8Array {
  return Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...u32(13), ...ascii('IHDR'), ...u32(w), ...u32(h), 8, 2, 0, 0, interlace, 0, 0, 0, 0, ...tail])
}
const sof = (marker: number, w: number, h: number) => [0xff, marker, 0x00, 0x0b, 0x08, h >> 8, h & 255, w >> 8, w & 255, 0x01, 0x01, 0x11, 0x00]
function jpeg(segments: number[][], eoi = true, padding = 0): Uint8Array {
  return Uint8Array.from([0xff, 0xd8, ...segments.flat(), ...(eoi ? [0xff, 0xd9] : []), ...Array(padding).fill(0)])
}
function webp(chunks: number[], riffDelta = 0): Uint8Array {
  const body = [...ascii('WEBP'), ...chunks]
  const all = [...ascii('RIFF'), ...u32le(body.length + riffDelta), ...body]
  while (all.length < 30) all.push(0)
  if (riffDelta === 0 && all.length !== body.length + 8) all.splice(4, 4, ...u32le(all.length - 8))
  return Uint8Array.from(all)
}
const vp8x = (w: number, h: number, flags = 0, extra: number[] = []) => [
  ...ascii('VP8X'), ...u32le(10), flags, 0, 0, 0, (w - 1) & 255, ((w - 1) >> 8) & 255, ((w - 1) >> 16) & 255, (h - 1) & 255, ((h - 1) >> 8) & 255, ((h - 1) >> 16) & 255, ...extra,
]
const vp8l = (w: number, h: number) => [...ascii('VP8L'), ...u32le(5), 0x2f, ...u32le((w - 1) | ((h - 1) << 14)), 0]
const vp8 = (w: number, h: number, sigAt23 = [0x9d, 0x01, 0x2a]) => [...ascii('VP8 '), ...u32le(10), 0, 0, 0, ...sigAt23, w & 255, w >> 8, h & 255, h >> 8]

describe('type detection', () => {
  it('needs the whole PNG signature and the whole JPEG and WebP magic', () => {
    expect(reason(() => inspectImage(png(1, 1).subarray(0, 7)))).toBe('unsupported_type')
    expect(reason(() => inspectImage(Uint8Array.from([0x89])))).toBe('unsupported_type')
    expect(reason(() => inspectImage(png(1, 1).subarray(0, 8)))).toBe('corrupt') // a complete signature, nothing after it
    for (const head of [[0xff, 0xd8, 0xfe], [0xff, 0xd9, 0xff], [0x00, 0xd8, 0xff], [0xff, 0x00, 0xff]]) expect(reason(() => inspectImage(Uint8Array.from([...head, 0, 0, 0, 0])))).toBe('unsupported_type')
    const riffAvi = Uint8Array.from([...ascii('RIFF'), 0, 0, 0, 0, ...ascii('AVI '), ...Array(20).fill(0)])
    const xxxWebp = Uint8Array.from([...ascii('XXXX'), 0, 0, 0, 0, ...ascii('WEBP'), ...Array(20).fill(0)])
    expect(reason(() => inspectImage(riffAvi))).toBe('unsupported_type')
    expect(reason(() => inspectImage(xxxWebp))).toBe('unsupported_type')
  })
  it('the byte limit is inclusive', () => {
    const img = png(2, 2)
    expect(reason(() => inspectImage(img, { ...BIG, maxBytes: img.length }))).toBe('ok')
    expect(reason(() => inspectImage(img, { ...BIG, maxBytes: img.length - 1 }))).toBe('too_large')
    expect(reason(() => inspectImage(new Uint8Array()))).toBe('empty')
  })
})

describe('size limits', () => {
  it('rejects a zero width or height as corrupt and accepts 1 by 1', () => {
    for (const [w, h] of [[0, 5], [5, 0], [0, 0]]) expect(reason(() => inspectImage(png(w!, h!), BIG))).toBe('corrupt')
    expect(inspectImage(png(1, 1), BIG)).toEqual({ mime: 'image/png', width: 1, height: 1, ext: 'png' })
  })
  it('width, height and pixel limits are inclusive', () => {
    const lim: ImageLimits = { maxBytes: 1 << 20, maxWidth: 100, maxHeight: 50, maxPixels: 4000 }
    expect(reason(() => inspectImage(png(100, 40), lim))).toBe('ok')
    expect(reason(() => inspectImage(png(101, 10), lim))).toBe('dimensions_too_large')
    expect(reason(() => inspectImage(png(80, 50), lim))).toBe('ok')
    expect(reason(() => inspectImage(png(10, 51), lim))).toBe('dimensions_too_large')
    expect(reason(() => inspectImage(png(80, 50), { ...lim, maxPixels: 3999 }))).toBe('dimensions_too_large')
    expect(reason(() => inspectImage(png(80, 50), { ...lim, maxPixels: 4000 }))).toBe('ok')
  })
  it('the heavy limit applies to interlaced PNG, progressive JPEG and lossless WebP only, and is inclusive', () => {
    const lim: ImageLimits = { ...BIG, maxPixelsHeavy: 1000 }
    expect(reason(() => inspectImage(png(40, 25, 1), lim))).toBe('ok')
    expect(reason(() => inspectImage(png(41, 25, 1), lim))).toBe('dimensions_too_large')
    expect(reason(() => inspectImage(png(41, 25, 0), lim))).toBe('ok')
    expect(reason(() => inspectImage(png(41, 25, 1), BIG))).toBe('ok') // no heavy limit configured
    for (const marker of [0xc0, 0xc1]) expect(reason(() => inspectImage(jpeg([sof(marker, 41, 25)]), lim))).toBe('ok')
    for (const marker of [0xc2, 0xc3, 0xc5, 0xcf]) expect(reason(() => inspectImage(jpeg([sof(marker, 41, 25)]), lim))).toBe('dimensions_too_large')
    expect(reason(() => inspectImage(jpeg([sof(0xc2, 40, 25)]), lim))).toBe('ok')
    expect(reason(() => inspectImage(webp(vp8l(41, 25)), lim))).toBe('dimensions_too_large')
    expect(reason(() => inspectImage(webp(vp8l(40, 25)), lim))).toBe('ok')
    expect(reason(() => inspectImage(webp(vp8(41, 25)), lim))).toBe('ok')
  })
})

describe('declared extension', () => {
  it('accepts the aliases of the detected type, with or without a leading dot, in any case', () => {
    expect(inspectImage(jpeg([sof(0xc0, 4, 4)]), BIG, 'jpeg').ext).toBe('jpg')
    expect(inspectImage(jpeg([sof(0xc0, 4, 4)]), BIG, '.JPG').ext).toBe('jpg')
    expect(inspectImage(png(1, 1), BIG, '.png').ext).toBe('png')
    expect(inspectImage(webp(vp8(4, 4)), BIG, 'WEBP').ext).toBe('webp')
  })
  it('refuses any other name, including dots elsewhere', () => {
    for (const ext of ['jpg', 'jpeg', 'webp', '', 'x', 'p.ng', '..png', 'png ', 'pn']) expect(reason(() => inspectImage(png(1, 1), BIG, ext))).toBe('extension_mismatch')
    for (const ext of ['png', 'jp.g', 'jpg2']) expect(reason(() => inspectImage(jpeg([sof(0xc0, 4, 4)]), BIG, ext))).toBe('extension_mismatch')
    expect(reason(() => inspectImage(webp(vp8(4, 4)), BIG, 'png'))).toBe('extension_mismatch')
  })
})

describe('PNG structure', () => {
  it('needs IHDR, a full header and the IEND trailer', () => {
    expect(reason(() => inspectImage(png(1, 1).subarray(0, 32), BIG))).toBe('corrupt')
    expect(reason(() => inspectImage(png(1, 1).subarray(0, 33), BIG))).toBe('truncated')
    const noIhdr = png(1, 1)
    noIhdr[12] = 0x58
    expect(reason(() => inspectImage(noIhdr, BIG))).toBe('corrupt')
    for (let k = 0; k < 8; k++) {
      const tail = [0, 0, 0, 0, ...ascii('IEND'), 0, 0, 0, 0]
      tail[k] = k < 4 ? 1 : 0x58
      expect(reason(() => inspectImage(png(2, 2, 0, tail), BIG))).toBe('truncated')
    }
    expect(inspectImage(png(2, 3), BIG)).toMatchObject({ width: 2, height: 3 })
    expect(inspectImage(png(70000, 3), BIG)).toMatchObject({ width: 70000 })
  })
})

describe('JPEG structure', () => {
  const app = (len: number) => [0xff, 0xe0, len >> 8, len & 255, ...Array(Math.max(0, len - 2)).fill(0)]
  it('needs the EOI marker last (zero padding allowed)', () => {
    expect(reason(() => inspectImage(jpeg([sof(0xc0, 4, 4)], false), BIG))).toBe('truncated')
    expect(reason(() => inspectImage(jpeg([sof(0xc0, 4, 4)], true, 5), BIG))).toBe('ok')
    expect(reason(() => inspectImage(Uint8Array.from([0xff, 0xd8, 0xff, 0xd9, 0xff]), BIG))).toBe('truncated')
    expect(reason(() => inspectImage(Uint8Array.from([0xff, 0xd8, 0xff, 0xd9]), BIG))).toBe('corrupt')
  })
  it('skips fill bytes, restart markers, TEM and nested SOI without a length', () => {
    for (const filler of [[0xff], [0xff, 0xff], [0xff, 0xd0], [0xff, 0xd3], [0xff, 0xd7], [0xff, 0x01], [0xff, 0xd8]]) {
      expect(inspectImage(jpeg([filler, sof(0xc0, 30, 20)]), BIG)).toMatchObject({ width: 30, height: 20 })
    }
  })
  it('skips segments by their length and ignores DHT, JPG and DAC markers when looking for the frame', () => {
    expect(inspectImage(jpeg([app(2), app(10), sof(0xc0, 7, 9)]), BIG)).toMatchObject({ width: 7, height: 9 })
    for (const marker of [0xc4, 0xc8, 0xcc]) expect(inspectImage(jpeg([[0xff, marker, 0x00, 0x04, 1, 2], sof(0xc0, 7, 9)]), BIG)).toMatchObject({ width: 7, height: 9 })
    for (const marker of [0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf]) {
      expect(inspectImage(jpeg([sof(marker, 11, 13)]), BIG)).toMatchObject({ width: 11, height: 13 })
    }
  })
  it('refuses garbage between segments, a bad length, and a scan or end before any frame', () => {
    expect(reason(() => inspectImage(jpeg([app(2), [0x00, 0x01, 0x02, 0x03], sof(0xc0, 4, 4)]), BIG))).toBe('corrupt')
    expect(reason(() => inspectImage(jpeg([app(0)]), BIG))).toBe('corrupt')
    expect(reason(() => inspectImage(jpeg([[0xff, 0xe0, 0x00, 0x01, 0, 0], sof(0xc0, 4, 4)]), BIG))).toBe('corrupt')
    expect(reason(() => inspectImage(jpeg([[0xff, 0xda, 0x00, 0x08, 1, 2, 3, 4, 5, 6]]), BIG))).toBe('corrupt')
    expect(reason(() => inspectImage(jpeg([[0xff, 0xd9, 0x00, 0x08], sof(0xc0, 4, 4)]), BIG))).toBe('corrupt')
    expect(reason(() => inspectImage(jpeg([app(2)]), BIG))).toBe('corrupt')
  })
  it('a frame header cut off by the end of the file is truncated; exactly complete is fine', () => {
    expect(reason(() => inspectImage(Uint8Array.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0xff, 0xd9]), BIG))).toBe('truncated')
    expect(inspectImage(Uint8Array.from([0xff, 0xd8, 0xff, 0xc0, 0x00, 0x0b, 0x08, 0x00, 0x10, 0xff, 0xd9]), BIG)).toMatchObject({ width: 0xffd9, height: 16 })
  })
})

describe('WebP structure', () => {
  it('needs 30 bytes and a RIFF size that matches', () => {
    expect(reason(() => inspectImage(Uint8Array.from([...ascii('RIFF'), 0, 0, 0, 0, ...ascii('WEBP'), ...Array(17).fill(0)])))).toBe('truncated')
    expect(reason(() => inspectImage(webp(vp8(4, 4), 1), BIG))).toBe('truncated')
    expect(reason(() => inspectImage(webp(vp8(4, 4), -1), BIG))).toBe('truncated')
    expect(inspectImage(webp(vp8(4, 4)), BIG)).toMatchObject({ mime: 'image/webp', width: 4, height: 4 })
  })
  it('reads 24-bit VP8X sizes and refuses animation', () => {
    expect(inspectImage(webp(vp8x(70000, 300)), BIG)).toMatchObject({ width: 70000, height: 300 })
    expect(reason(() => inspectImage(webp(vp8x(5, 5, 0x02)), BIG))).toBe('unsupported_type')
    expect(reason(() => inspectImage(webp(vp8x(5, 5, 0x01)), BIG))).toBe('ok')
    expect(reason(() => inspectImage(webp(vp8x(5, 5, 0xfd)), BIG))).toBe('ok')
  })
  it('finds a lossless chunk after other chunks (odd sizes are padded) and treats it as heavy', () => {
    const lim: ImageLimits = { ...BIG, maxPixelsHeavy: 10 }
    const iccp = [...ascii('ICCP'), ...u32le(3), 1, 2, 3, 0]
    const alph = [...ascii('ALPH'), ...u32le(4), 1, 2, 3, 4]
    expect(reason(() => inspectImage(webp([...vp8x(5, 5), ...iccp, ...vp8l(5, 5)]), lim))).toBe('dimensions_too_large')
    expect(reason(() => inspectImage(webp([...vp8x(5, 5), ...alph, ...iccp, ...vp8l(5, 5)]), lim))).toBe('dimensions_too_large')
    expect(reason(() => inspectImage(webp([...vp8x(5, 5), ...iccp, ...alph, ...vp8(5, 5)]), lim))).toBe('ok')
    expect(reason(() => inspectImage(webp([...vp8x(5, 5), ...vp8l(5, 5)]), lim))).toBe('dimensions_too_large')
    expect(reason(() => inspectImage(webp(vp8x(5, 5)), lim))).toBe('ok')
  })
  it('reads lossless and lossy sizes', () => {
    expect(inspectImage(webp(vp8l(100, 50)), BIG)).toMatchObject({ width: 100, height: 50 })
    expect(inspectImage(webp(vp8l(16384, 2)), BIG)).toMatchObject({ width: 16384, height: 2 })
    const bad = webp(vp8l(4, 4))
    bad[20] = 0x2e
    expect(reason(() => inspectImage(bad, BIG))).toBe('corrupt')
    const lossy = webp(vp8(300, 200))
    expect(inspectImage(lossy, BIG)).toMatchObject({ width: 300, height: 200 })
    const scaled = webp(vp8(300, 200))
    scaled[27] = scaled[27]! | 0xc0
    scaled[29] = scaled[29]! | 0x40
    expect(inspectImage(scaled, BIG)).toMatchObject({ width: 300, height: 200 })
    for (const sig of [[0x00, 0x01, 0x2a], [0x9d, 0x00, 0x2a], [0x9d, 0x01, 0x00]]) expect(reason(() => inspectImage(webp(vp8(4, 4, sig)), BIG))).toBe('corrupt')
    expect(reason(() => inspectImage(webp([...ascii('XXXX'), ...u32le(10), ...Array(10).fill(0)]), BIG))).toBe('corrupt')
  })
})

describe('defaults', () => {
  it('limits are the documented ones', () => {
    expect(DEFAULT_IMAGE_LIMITS).toEqual({ maxBytes: 25 * 1024 * 1024, maxWidth: 12000, maxHeight: 12000, maxPixels: 24_000_000, maxPixelsHeavy: 16_000_000 })
    expect(reason(() => inspectImage(png(12001, 1)))).toBe('dimensions_too_large')
    expect(reason(() => inspectImage(png(12000, 2000)))).toBe('ok')
    expect(reason(() => inspectImage(png(12000, 2001)))).toBe('dimensions_too_large')
  })
})
