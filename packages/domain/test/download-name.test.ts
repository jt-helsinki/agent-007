import { describe, expect, it } from 'vitest'
import {
  attachmentDisposition, downloadCollisionIndex, downloadFileName, downloadTimestamp, productSlugForDownload, slugifyForDownload,
} from '../src/index.ts'

describe('slugifyForDownload', () => {
  const cases: [string, string, string][] = [
    ['plain', 'Brass Candle Holder', 'brass-candle-holder'],
    ['accents folded', 'Crème brûlée Ünïcode ñ', 'creme-brulee-unicode-n'],
    ['double quotes', 'The "best" lamp', 'the-best-lamp'],
    ['single quote and semicolon', "Bob's; lamp", 'bob-s-lamp'],
    ['CR LF', 'lamp\r\nSet-Cookie: x=1', 'lamp-set-cookie-x-1'],
    ['path separators', '../../etc/passwd\\evil', 'etc-passwd-evil'],
    ['dots and extension tricks', 'photo.jpg.exe', 'photo-jpg-exe'],
    ['percent and unicode escapes', '100%25 ‮ gnp', '100-25-gnp'],
    ['non-latin only', '台灣 ランプ', ''],
    ['emoji only', '🙂🙂', ''],
    ['empty and whitespace', '   ', ''],
    ['control characters', '\u0000\u0007\t', ''],
    ['repeated separators', 'a---b___c   d', 'a-b-c-d'],
  ]
  it.each(cases)('%s', (_n, input, expected) => expect(slugifyForDownload(input)).toBe(expected))

  it('is bounded and never ends with a hyphen after the cut', () => {
    const long = `${'a'.repeat(59)} bbbbbbbb`
    const slug = slugifyForDownload(long)
    expect(slug).toBe('a'.repeat(59))
    expect(slugifyForDownload('x'.repeat(500)).length).toBe(60)
  })
  it('output is always [a-z0-9-] without edge hyphens', () => {
    for (const s of ['é"\r\n/\;', 'A'.repeat(100) + '!!!', '-a-', '\ud800 lone surrogate']) expect(slugifyForDownload(s)).toMatch(/^(|[a-z0-9]+(-[a-z0-9]+)*)$/)
  })
})

describe('productSlugForDownload', () => {
  it('prefers the title, then the original title, then the SKU, then a fixed word', () => {
    expect(productSlugForDownload({ title: 'New Title', originalTitle: 'Old', sku: 'P-1' })).toBe('new-title')
    expect(productSlugForDownload({ title: null, originalTitle: 'Old Lamp', sku: 'P-1' })).toBe('old-lamp')
    expect(productSlugForDownload({ title: '台灣', originalTitle: '🙂', sku: 'P-12' })).toBe('p-12')
    expect(productSlugForDownload({ title: '', originalTitle: '🙂', sku: '台' })).toBe('product')
  })
})

describe('downloadTimestamp', () => {
  it('is the UTC date and time, never local', () => {
    expect(downloadTimestamp('2026-01-02T03:04:05.678Z')).toBe('2026-01-02-030405')
    expect(downloadTimestamp('2026-12-31T23:59:59+05:00')).toBe('2026-12-31-185959')
    expect(downloadTimestamp(Date.UTC(2026, 11, 31, 23, 59, 59))).toBe('2026-12-31-235959')
    expect(downloadTimestamp('nope')).toBeNull()
  })
})

describe('downloadFileName', () => {
  const at = '2026-03-04T05:06:07.000Z'
  it('builds the name with extension from the mime and a suffix from the second collision', () => {
    expect(downloadFileName({ createdAt: at, slug: 'lamp', mime: 'image/jpeg' })).toBe('2026-03-04-050607-lamp.jpg')
    expect(downloadFileName({ createdAt: at, slug: 'lamp', mime: 'image/png', index: 1 })).toBe('2026-03-04-050607-lamp.png')
    expect(downloadFileName({ createdAt: at, slug: 'lamp', mime: 'image/webp', index: 3 })).toBe('2026-03-04-050607-lamp-3.webp')
  })
  it('re-sanitises the slug, falls back when empty, and refuses unknown mimes and dates', () => {
    expect(downloadFileName({ createdAt: at, slug: '"x"\r\n/y', mime: 'image/png' })).toBe('2026-03-04-050607-x-y.png')
    expect(downloadFileName({ createdAt: at, slug: '', mime: 'image/png' })).toBe('2026-03-04-050607-product.png')
    expect(downloadFileName({ createdAt: at, slug: 'a', mime: 'image/svg+xml' })).toBeNull()
    expect(downloadFileName({ createdAt: 'bad', slug: 'a', mime: 'image/png' })).toBeNull()
  })
})

describe('downloadCollisionIndex', () => {
  const sib = [
    { id: 'c', createdAt: '2026-03-04T05:06:07.900Z' },
    { id: 'a', createdAt: '2026-03-04T05:06:07.100Z' },
    { id: 'b', createdAt: '2026-03-04T05:06:07.100Z' },
    { id: 'd', createdAt: '2026-03-04T05:06:08.000Z' },
  ]
  it('orders by created time, then id, within the same UTC second only', () => {
    expect(['a', 'b', 'c', 'd'].map((id) => downloadCollisionIndex(id, sib))).toEqual([1, 2, 3, 1])
    expect(downloadCollisionIndex('zzz', sib)).toBe(1)
  })
  it('does not depend on the input order', () => {
    expect(['a', 'b', 'c'].map((id) => downloadCollisionIndex(id, [...sib].reverse()))).toEqual([1, 2, 3])
  })
  it('compares seconds in UTC (an offset spelling of the same second collides)', () => {
    expect(downloadCollisionIndex('y', [{ id: 'x', createdAt: '2026-03-04T05:06:07Z' }, { id: 'y', createdAt: '2026-03-04T07:06:07.500+02:00' }])).toBe(2)
  })
})

describe('attachmentDisposition', () => {
  it('quotes a safe ASCII name', () => expect(attachmentDisposition('2026-03-04-050607-lamp.jpg')).toBe('attachment; filename="2026-03-04-050607-lamp.jpg"'))
  it.each(['a"b.jpg', 'a\r\nb.jpg', 'a/b.jpg', 'a\\b.jpg', 'ä.jpg', '', '.hidden', 'a;b.jpg', 'a..b.jpg', 'a b.jpg'])('refuses %j', (name) => {
    expect(() => attachmentDisposition(name)).toThrow()
  })
})
