// Mutation-testing additions (task C10): exact pixel arithmetic of the box resize, the recipe strings and the limits that deriveImage honours.
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { createRequire } from 'node:module'
import { describe, expect, it } from 'vitest'
import { boxResize, deriveImage, recipeFor } from '../src/derive.ts'

const fx = (n: string) => new Uint8Array(readFileSync(join(__dirname, 'fixtures', n)))
const bitmap = (width: number, height: number, px: number[][]) => ({ width, height, data: Uint8ClampedArray.from(px.flat()) })
const pixels = (b: { data: Uint8ClampedArray }) => [...b.data]

describe('boxResize', () => {
  it('averages whole blocks (4x4 down to 2x2, opaque)', () => {
    const src = bitmap(4, 4, [
      [0, 0, 0, 255], [100, 0, 0, 255], [10, 10, 10, 255], [30, 10, 10, 255],
      [200, 0, 0, 255], [100, 0, 0, 255], [20, 10, 10, 255], [0, 10, 10, 255],
      [0, 0, 100, 255], [0, 0, 200, 255], [255, 255, 255, 255], [255, 255, 255, 255],
      [0, 0, 100, 255], [0, 0, 100, 255], [255, 255, 255, 255], [255, 255, 255, 255],
    ])
    const out = boxResize(src, 2, 2)
    expect(out.width).toBe(2)
    expect(out.height).toBe(2)
    expect(pixels(out)).toEqual([100, 0, 0, 255, 15, 10, 10, 255, 0, 0, 125, 255, 255, 255, 255, 255])
  })
  it('weights fractional overlaps (3 pixels down to 2) in both directions', () => {
    const row = bitmap(3, 1, [[0, 0, 0, 255], [90, 90, 90, 255], [180, 180, 180, 255]])
    // output pixel 0 covers source 0..1.5: (0 * 1 + 90 * 0.5) / 1.5 = 30; pixel 1 covers 1.5..3: (90 * 0.5 + 180 * 1) / 1.5 = 150
    expect(pixels(boxResize(row, 2, 1))).toEqual([30, 30, 30, 255, 150, 150, 150, 255])
    const col = bitmap(1, 3, [[0, 0, 0, 255], [90, 90, 90, 255], [180, 180, 180, 255]])
    expect(pixels(boxResize(col, 1, 2))).toEqual([30, 30, 30, 255, 150, 150, 150, 255])
  })
  it('weights colour by alpha and averages alpha plainly', () => {
    const src = bitmap(2, 1, [[200, 0, 0, 255], [0, 200, 0, 0]])
    // the transparent pixel contributes no colour; alpha is the mean
    expect(pixels(boxResize(src, 1, 1))).toEqual([200, 0, 0, 128])
    const half = bitmap(2, 1, [[100, 0, 0, 100], [0, 100, 0, 255]])
    const out = pixels(boxResize(half, 1, 1))
    // colour weights are 100 and 255: r = 100*100/355, g = 100*255/355, alpha = 177.5
    expect(out.slice(0, 3)).toEqual([Math.round((100 * 100) / 355), Math.round((100 * 255) / 355), 0])
    expect(out[3]).toBe(178)
  })
  it('a fully transparent area stays transparent black', () => {
    const src = bitmap(2, 2, Array.from({ length: 4 }, () => [50, 60, 70, 0]))
    expect(pixels(boxResize(src, 1, 1))).toEqual([0, 0, 0, 0])
  })
  it('lays the output out row by row with four channels per pixel', () => {
    const src = bitmap(2, 2, [[1, 2, 3, 255], [4, 5, 6, 255], [7, 8, 9, 255], [10, 11, 12, 255]])
    const out = boxResize(src, 2, 2)
    expect(pixels(out)).toEqual(pixels(src))
    expect(out.data.length).toBe(16)
    const wide = boxResize(bitmap(4, 2, Array.from({ length: 8 }, (_, i) => [i * 10, 0, 0, 255])), 2, 1)
    expect(pixels(wide)).toEqual([Math.round((0 + 10 + 40 + 50) / 4), 0, 0, 255, Math.round((20 + 30 + 60 + 70) / 4), 0, 0, 255])
  })
})

describe('recipeFor', () => {
  const req = createRequire(import.meta.url)
  const v = (name: string) => (req(`${name}/package.json`) as { version: string }).version
  it('names the codec package version and the settings', () => {
    expect(recipeFor('image/jpeg')).toBe(`v1|@jsquash/jpeg@${v('@jsquash/jpeg')}|box|q82`)
    expect(recipeFor('image/png')).toBe(`v1|@jsquash/png@${v('@jsquash/png')}|box|lossless`)
    expect(recipeFor('image/webp')).toBe(`v1|@jsquash/webp@${v('@jsquash/webp')}|box|q80`)
  })
})

describe('deriveImage options', () => {
  it('honours the limits it is given (and not only the defaults)', async () => {
    const rejected = await deriveImage(fx('photo.png'), { limits: { maxBytes: 1 << 20, maxWidth: 8, maxHeight: 100, maxPixels: 1000 } }).then(() => 'ok', (e) => (e as { reason?: string }).reason)
    expect(rejected).toBe('dimensions_too_large')
    const ok = await deriveImage(fx('photo.png'), { limits: { maxBytes: 1 << 20, maxWidth: 16, maxHeight: 8, maxPixels: 128 } })
    expect(ok.source).toMatchObject({ width: 16, height: 8 })
  })
  it('records the recipe of each variant', async () => {
    const r = await deriveImage(fx('photo.jpg'), { variants: [{ variant: 'only', maxEdge: 8 }] })
    expect(r.variants).toHaveLength(1)
    expect(r.variants[0]).toMatchObject({ variant: 'only', width: 8, height: 4, mime: 'image/jpeg', ext: 'jpg', recipe: recipeFor('image/jpeg') })
  })
})
