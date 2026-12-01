import { describe, expect, it } from 'vitest'
import { buildReport, checkDraftAgainstManifest, issue, issuesFromZod, listingDraftSchema, zodPath } from '../src/index.ts'
import { draft, manifest, NOW } from './fixtures.ts'

const codes = (d: unknown, m = manifest()) => checkDraftAgainstManifest(m, d).map((i) => `${i.path}:${i.code}`)

describe('checkDraftAgainstManifest', () => {
  it('a good draft has no issue', () => {
    expect(codes(draft())).toEqual([])
  })
  it('reports field-level issues with path, code, severity and message', () => {
    const issues = checkDraftAgainstManifest(manifest(), draft({ title: 'x'.repeat(81) }))
    expect(issues).toEqual([{ path: 'title', code: 'title_too_long', severity: 'error', message: 'The title is longer than 80 characters.' }])
  })
  it('title boundary: 80 passes, 81 fails, blank fails', () => {
    expect(codes(draft({ title: 'x'.repeat(80) }))).toEqual([])
    expect(codes(draft({ title: '   ' }))).toEqual(['title:title_required'])
  })
  it('quantity boundaries', () => {
    expect(codes(draft({ quantity: 0 }))).toEqual([])
    expect(codes(draft({ quantity: 999 }))).toEqual([])
    expect(codes(draft({ quantity: 1000 }))).toEqual(['quantity:quantity_out_of_range'])
    expect(codes(draft({ quantity: 0 }), manifest({ limits: { ...manifest().limits, quantityMin: 1 } }))).toEqual(['quantity:quantity_out_of_range'])
  })
  it('price: positive, supported currency', () => {
    expect(codes(draft({ price: { minor: '0', currency: 'EUR' } }))).toEqual(['price.minor:price_not_positive'])
    expect(codes(draft({ price: { minor: '-5', currency: 'EUR' } }))).toEqual(['price.minor:price_not_positive'])
    expect(codes(draft({ price: { minor: '5', currency: 'JPY' } }))).toEqual(['price.currency:currency_unsupported'])
  })
  it('mode, category and condition', () => {
    expect(codes(draft({ mode: 'auction' }))).toEqual(['mode:mode_unsupported'])
    expect(codes(draft({ categoryId: null }))).toEqual(['categoryId:category_required'])
    expect(codes(draft({ condition: null }))).toEqual(['condition:condition_required'])
    const lax = manifest({ listing: { ...manifest().listing, requiresCategory: false, requiresCondition: false } })
    expect(codes(draft({ categoryId: null, condition: null }), lax)).toEqual([])
  })
  it('description length', () => {
    expect(codes(draft({ description: 'x'.repeat(5001) }))).toEqual(['description:description_too_long'])
    expect(codes(draft({ description: 'x'.repeat(5000) }))).toEqual([])
  })
  it('media count, size and type with indexed paths; video refused when the limit is 0', () => {
    const img = (i: number, bytes: number, mimeType: string) => ({ imageId: `00000000-0000-4000-8000-00000000000${i}`, mimeType, bytes })
    expect(codes(draft({ images: [img(1, 10_000_001, 'image/jpeg'), img(2, 5, 'image/gif')] }))).toEqual(['images[0].bytes:images_too_large', 'images[1].mimeType:images_type_unsupported'])
    expect(codes(draft({ images: Array.from({ length: 13 }, (_, i) => img(i % 10, 5, 'image/png')) }))).toEqual(['images:images_too_many'])
    expect(codes(draft({ images: Array.from({ length: 12 }, (_, i) => img(i % 10, 10_000_000, 'image/png')) }))).toEqual([])
    expect(codes(draft({ video: [img(1, 1, 'video/mp4')] }))).toEqual(['video:video_too_many', 'video[0].mimeType:video_type_unsupported'])
  })
  it('collects every problem at once and never throws on user data', () => {
    expect(codes(draft({ title: '', quantity: 5000, categoryId: null })).length).toBe(3)
    for (const junk of [null, undefined, 5, 'x', [], {}, { title: 3 }, { ...draft(), price: { minor: 'abc', currency: 'EUR' } }]) {
      const issues = checkDraftAgainstManifest(manifest(), junk)
      expect(issues.length).toBeGreaterThan(0)
      expect(issues.every((i) => i.code === 'invalid_shape' && i.severity === 'error' && i.path.length > 0)).toBe(true)
    }
  })
  it('issue messages never echo the offending value', () => {
    const issues = checkDraftAgainstManifest(manifest(), { ...draft(), sku: 'secret value here', price: { minor: 'Bearer abc123def456ghi', currency: 'EUR' } })
    expect(JSON.stringify(issues)).not.toMatch(/Bearer|abc123|secret value/)
  })
})

describe('report helpers', () => {
  it('buildReport: valid means no error issue; bounded to 100', () => {
    expect(buildReport([], NOW)).toEqual({ valid: true, issues: [], checkedAt: NOW })
    expect(buildReport([issue('a', 'w', 'warning', 'm'), issue('a', 'i', 'info', 'm')], NOW).valid).toBe(true)
    expect(buildReport([issue('a', 'e', 'error', 'm')], NOW).valid).toBe(false)
    expect(buildReport(Array.from({ length: 150 }, () => issue('a', 'e', 'error', 'm')), NOW).issues.length).toBe(100)
  })
  it('issue() redacts its message and keeps a fallback', () => {
    expect(issue('a', 'c', 'error', 'bad user@example.com').message).toBe('bad [email]')
    expect(issue('a', 'c', 'error', '').message).toBe('See the field.')
  })
  it('zodPath formats nested and indexed paths', () => {
    expect(zodPath([])).toBe('$')
    expect(zodPath(['images', 2, 'mimeType'])).toBe('images[2].mimeType')
    expect(zodPath([0, 'a'])).toBe('[0].a')
    expect(zodPath(['we ird/key'])).toBe('we_ird_key')
    const r = listingDraftSchema.safeParse({ ...draft(), images: [{ imageId: 'x' }] })
    expect(r.success ? [] : issuesFromZod(r.error).map((i) => i.path)).toContain('images[0].imageId')
  })
})
