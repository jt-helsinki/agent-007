import { createHash } from 'node:crypto'
import { describe, expect, it } from 'vitest'
import { CanonicalError, canonicalJson, hasLoneSurrogate, hashCanonical, sha256Hex, sha256Bytes } from '../src/index.ts'
import { rng } from '../src/testing.ts'

describe('sha256', () => {
  it('matches the published test vectors', () => {
    expect(sha256Hex('')).toBe('e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855')
    expect(sha256Hex('abc')).toBe('ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad')
    expect(sha256Hex('abcdbcdecdefdefgefghfghighijhijkijkljklmklmnlmnomnopnopq')).toBe('248d6a61d20638b8e5c026930c3e6039a33ce45964ff2167f6ecedd419db06c1')
  })
  it('agrees with node:crypto exactly at the padding block boundaries (55, 56, 63, 64, 65 bytes and multiples)', () => {
    for (const length of [0, 1, 54, 55, 56, 57, 63, 64, 65, 119, 120, 127, 128, 129, 1000]) {
      const bytes = new Uint8Array(length).fill(0x61)
      expect(sha256Bytes(bytes), `length ${length}`).toBe(createHash('sha256').update(bytes).digest('hex'))
    }
  })
  it('agrees with node:crypto for random inputs around every padding boundary', () => {
    const r = rng(7)
    for (let length = 0; length <= 200; length++) {
      const bytes = Uint8Array.from({ length }, () => r.int(0, 255))
      expect(sha256Bytes(bytes), `length ${length}`).toBe(createHash('sha256').update(bytes).digest('hex'))
    }
    for (const text of ['héllo wörld', '日本語のテキスト', '😀'.repeat(40), 'a'.repeat(100000)]) {
      expect(sha256Hex(text)).toBe(createHash('sha256').update(text, 'utf8').digest('hex'))
    }
  })
})

describe('canonicalJson', () => {
  it('sorts keys at every depth and writes no whitespace', () => {
    expect(canonicalJson({ b: 1, a: { d: [3, { z: 1, y: 2 }], c: null } })).toBe('{"a":{"c":null,"d":[3,{"y":2,"z":1}]},"b":1}')
  })
  it('is independent of key insertion order', () => {
    expect(canonicalJson({ a: 1, b: 2, c: { x: 1, y: 2 } })).toBe(canonicalJson({ c: { y: 2, x: 1 }, b: 2, a: 1 }))
  })
  it('keeps array order significant', () => {
    expect(canonicalJson([1, 2])).not.toBe(canonicalJson([2, 1]))
  })
  it('writes bigints as decimal strings and normalises -0', () => {
    expect(canonicalJson({ minor: 12345678901234567890n })).toBe('{"minor":"12345678901234567890"}')
    expect(canonicalJson(-0)).toBe('0')
    expect(canonicalJson(-5)).toBe('-5')
  })
  it('escapes strings like JSON and does not normalise Unicode', () => {
    expect(canonicalJson('a"b\n ')).toBe(JSON.stringify('a"b\n '))
    expect(canonicalJson('é')).not.toBe(canonicalJson('é'))
  })
  it('refuses floats, NaN, Infinity, undefined, Date, Map, functions, symbols and class instances', () => {
    const bad: unknown[] = [1.5, NaN, Infinity, -Infinity, 2 ** 53, undefined, new Date(), new Map(), new Set(), () => 1, Symbol('x'), new (class A {})(), { a: undefined }, [undefined]]
    for (const value of bad) expect(() => canonicalJson(value), String(value)).toThrow(CanonicalError)
  })
  it('refuses a too deep or cyclic structure', () => {
    const cyc: Record<string, unknown> = {}
    cyc.self = cyc
    expect(() => canonicalJson(cyc)).toThrow(/deeper/)
  })
  it('accepts a null-prototype object', () => {
    const o = Object.create(null) as Record<string, number>
    o.a = 1
    expect(canonicalJson(o)).toBe('{"a":1}')
  })
  it('hash is stable across runs (a pinned value) and sensitive to any change', () => {
    const value = { title: 'Vintage lamp', price: { minor: 1250n, currency: 'EUR' }, images: [{ id: 'a', primary: true }] }
    expect(hashCanonical(value)).toBe(sha256Hex('{"images":[{"id":"a","primary":true}],"price":{"currency":"EUR","minor":"1250"},"title":"Vintage lamp"}'))
    expect(hashCanonical(value)).toBe('5146718cff72ff626503b7602fa1eacf4952e2a008018cf9e00b19c7e046bf74') // pinned: a change here means every stored payload_hash would change
    expect(hashCanonical({ ...value, title: 'Vintage lamp ' })).not.toBe(hashCanonical(value))
  })

  it('refuses lone surrogates in strings and keys, accepts paired ones', () => {
    for (const bad of ['\ud800', '\udc00', 'a\ud83d', '\ude00b', '\ud83d\ud83d', '\ude00\ud83d']) {
      expect(hasLoneSurrogate(bad), JSON.stringify(bad)).toBe(true)
      expect(() => canonicalJson(bad)).toThrow(CanonicalError)
      expect(() => canonicalJson({ [bad]: 1 })).toThrow(/lone surrogate/)
    }
    expect(hasLoneSurrogate('\ud83d\ude00')).toBe(false)
    expect(canonicalJson('\ud83d\ude00')).toBe(JSON.stringify('\ud83d\ude00'))
  })
  it('refuses sparse arrays, symbol keys and getters', () => {
    // eslint-disable-next-line no-sparse-arrays
    expect(() => canonicalJson([1, , 3])).toThrow(/sparse/)
    expect(() => canonicalJson(new Array(2))).toThrow(/sparse/)
    expect(() => canonicalJson({ [Symbol('k')]: 1 })).toThrow(/symbol keys/)
    expect(() => canonicalJson({ get a() { return 1 } })).toThrow(/getters/)
    expect(() => canonicalJson(Object.defineProperty({}, 'a', { set() {}, enumerable: true }))).toThrow(/getters/)
  })
  it('treats an own __proto__ key (as JSON.parse makes it) as an ordinary key', () => {
    const parsed = JSON.parse('{"b":2,"__proto__":{"a":1}}') as unknown
    expect(canonicalJson(parsed)).toBe('{"__proto__":{"a":1},"b":2}')
    expect(Object.getPrototypeOf(parsed)).toBe(Object.prototype) // parsing did not pollute anything
  })
  it('orders keys by UTF-16 code unit: an astral key sorts before U+FF5E (code point order would put it after)', () => {
    expect(canonicalJson({ '\uff5e': 1, '\u{1f600}': 2, a: 3, '\u00e9': 4, Z: 5 })).toBe(
      JSON.stringify({ Z: 5, a: 3, '\u00e9': 4, '\u{1f600}': 2, '\uff5e': 1 }),
    )
  })
  it('depth: 64 nested arrays are accepted, 65 refused, and a cyclic array is refused', () => {
    const nest = (n: number) => Array.from({ length: n }).reduce<unknown>((inner) => [inner], 1)
    expect(canonicalJson(nest(64)).length).toBe(64 * 2 + 1)
    expect(() => canonicalJson(nest(65))).toThrow(/deeper/)
    const cyc: unknown[] = []
    cyc.push(cyc)
    expect(() => canonicalJson(cyc)).toThrow(/deeper/)
  })
  it('does not normalise Unicode: NFC and NFD hash differently (written as escapes so a formatter cannot change them)', () => {
    expect(hashCanonical('\u00e9')).not.toBe(hashCanonical('e\u0301'))
  })
})
