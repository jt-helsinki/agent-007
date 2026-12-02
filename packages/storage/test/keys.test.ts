import { describe, expect, it } from 'vitest'
import { derivativeKey, exportKey, originalKey, validateKey } from '../src/index.ts'

const ws = '11111111-1111-4111-8111-111111111111'
const pr = '22222222-2222-4222-8222-222222222222'
const im = '33333333-3333-4333-8333-333333333333'

describe('key validation', () => {
  it('builds and accepts the documented layout', () => {
    expect(originalKey({ workspaceId: ws, productId: pr, imageId: im, ext: 'jpg' })).toBe(`originals/${ws}/${pr}/${im}.jpg`)
    expect(derivativeKey({ workspaceId: ws, productId: pr, imageId: im, ext: 'webp', variant: 'thumb-256' })).toBe(`derivatives/${ws}/${pr}/${im}/thumb-256.webp`)
  })

  it.each([
    '../etc/passwd', '/etc/passwd', 'originals/../tmp/x', 'originals/a/../../b', 'originals/./a', 'originals//a', 'originals/a/', 'originals',
    'tmp/abc.part', 'other/a', 'originals/a\0b', 'originals\\a', 'originals/a\\..\\b', 'originals/..', 'originals/a..b', 'originals/.hidden',
    'originals/%2e%2e/a', 'originals/a b', '', 'originals/' + 'x'.repeat(600),
  ])('rejects %j', (key) => {
    expect(() => validateKey(key)).toThrow(expect.objectContaining({ code: 'invalid_key' }))
  })

  it('rejects non-strings and bad parts', () => {
    expect(() => validateKey(undefined)).toThrow()
    expect(() => validateKey(42)).toThrow()
    expect(() => originalKey({ workspaceId: '../x', productId: pr, imageId: im, ext: 'jpg' })).toThrow()
    expect(() => originalKey({ workspaceId: ws, productId: pr, imageId: im, ext: 'j/pg' })).toThrow()
    expect(() => derivativeKey({ workspaceId: ws, productId: pr, imageId: im, ext: 'jpg', variant: '../x' })).toThrow()
  })
})

describe('exportKey (task RPT03)', () => {
  const ex = '22222222-2222-4222-8222-222222222222'
  it('builds exports/<workspace>/<export>.<ext> and validates', () => {
    expect(exportKey({ workspaceId: ws, exportId: ex, ext: 'xlsx' })).toBe(`exports/${ws}/${ex}.xlsx`)
    expect(validateKey(`exports/${ws}/${ex}.csv`)).toBe(`exports/${ws}/${ex}.csv`)
  })
  it('refuses a bad id or extension', () => {
    expect(() => exportKey({ workspaceId: 'x', exportId: ex, ext: 'csv' })).toThrow()
    expect(() => exportKey({ workspaceId: ws, exportId: '../..', ext: 'csv' })).toThrow()
    expect(() => exportKey({ workspaceId: ws, exportId: ex, ext: 'c/v' })).toThrow()
  })
})
