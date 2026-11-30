// Mutation-testing additions (task C10): key shape rules, each part checked on its own.
import { describe, expect, it } from 'vitest'
import { derivativeKey, MAX_KEY_LENGTH, originalKey, validateKey } from '../src/index.ts'

const ws = '11111111-1111-4111-8111-111111111111'
const pr = '22222222-2222-4222-8222-222222222222'
const im = '33333333-3333-4333-8333-333333333333'
const refused = (fn: () => unknown) => expect(fn).toThrow(expect.objectContaining({ code: 'invalid_key', message: 'invalid_key', name: 'StorageError' }))

describe('validateKey length', () => {
  it('accepts exactly the maximum length and refuses one more', () => {
    const prefix = 'originals/'
    const seg = (n: number) => 'a'.repeat(n)
    const key = `${prefix}${seg(100)}/${seg(100)}/${seg(100)}/${seg(100)}/${seg(MAX_KEY_LENGTH - prefix.length - 400 - 4)}`
    expect(key.length).toBe(MAX_KEY_LENGTH)
    expect(validateKey(key)).toBe(key)
    refused(() => validateKey(`${key}a`))
  })
  it('refuses the empty string, a lone root and non-strings', () => {
    for (const bad of ['', 'originals', 'derivatives', null, undefined, 5, {}, ['originals/a']]) refused(() => validateKey(bad))
    expect(validateKey('derivatives/a')).toBe('derivatives/a')
    expect(validateKey('originals/a.b-c_d')).toBe('originals/a.b-c_d')
  })
  it('a segment is at most 128 characters', () => {
    expect(validateKey(`originals/${'a'.repeat(128)}`)).toBeTruthy()
    refused(() => validateKey(`originals/${'a'.repeat(129)}`))
  })
})

describe('originalKey and derivativeKey parts', () => {
  const base = { workspaceId: ws, productId: pr, imageId: im, ext: 'jpg' }
  it.each([['workspaceId'], ['productId'], ['imageId']])('%s must be a whole lower-case uuid', (name) => {
    for (const bad of ['abc', `${ws}x`, `x${ws}`, ws.toUpperCase().replace(/[0-9]/g, '1').replace('1111', 'ABCD'), 'a'.repeat(36), '']) {
      refused(() => originalKey({ ...base, [name]: bad }))
      refused(() => derivativeKey({ ...base, [name]: bad, variant: 'thumb' }))
    }
  })
  it('the extension is 1 to 5 lower-case letters or digits', () => {
    expect(originalKey({ ...base, ext: 'a' })).toMatch(/\.a$/)
    expect(originalKey({ ...base, ext: 'abcd5' })).toMatch(/\.abcd5$/)
    for (const bad of ['', 'abcdef', 'JPG', 'j.g', 'j/g', 'jp g', '.jpg']) {
      refused(() => originalKey({ ...base, ext: bad }))
      refused(() => derivativeKey({ ...base, ext: bad, variant: 'thumb' }))
    }
  })
  it('the variant is a lower-case word with hyphens, 1 to 32 characters, not starting with a hyphen', () => {
    expect(derivativeKey({ ...base, variant: 'a' })).toMatch(/\/a\.jpg$/)
    expect(derivativeKey({ ...base, variant: `a${'b'.repeat(31)}` })).toMatch(/\.jpg$/)
    for (const bad of ['', `a${'b'.repeat(32)}`, '-a', 'A', 'a_b', 'a.b', 'a/b', 'a b', '../x']) refused(() => derivativeKey({ ...base, variant: bad }))
  })
})
