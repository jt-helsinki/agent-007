import { describe, expect, it } from 'vitest'
import {
  IdempotencyKeyError, MAX_KEY_LENGTH, MOVEMENT_REASONS, SALE_TRANSITIONS, aiInputHash, aiInputScopeKey, commandMovementKey, eventDedupKey, keySegment,
  operationIntentKey, orderLineMovementKey,
} from '../src/index.ts'
import { rng } from '../src/testing.ts'

const NASTY = Array.from(new Set(['a', 'A', 'a:b', '%41', '%3A', '%3a', ':', 'e\u0301', '\u00e9', '\u{1f600}', 'a:b', 'a%3Ab', ':', '::', '%', '%25', 'a b', 'é', 'é', '日本', '😀', 'a/b', 'a\nb', ' ', 'A', 'a.b', 'a~b-c_d', '0', '00']))

describe('documented formats and stability', () => {
  it('builds the documented shapes', () => {
    expect(orderLineMovementKey({ orderLineId: '3f2a', transition: 'reservation_to_sale' })).toBe('mov:v1:line:3f2a:reservation_to_sale')
    expect(commandMovementKey({ reason: 'manual_adjustment', clientKey: 'form-1' })).toBe('mov:v1:cmd:manual_adjustment:form-1')
    expect(eventDedupKey({ kind: 'order.paid', externalId: '123' })).toBe('evt:v1:order.paid:123')
    expect(eventDedupKey({ kind: 'order.paid', externalId: '123', externalVersion: '2026-11-28T10:00:00Z' })).toBe('evt:v1:order.paid:123:2026-11-28T10%3A00%3A00Z')
    expect(operationIntentKey({ operationType: 'delist', targetType: 'listing', targetId: 'L1', discriminator: 'mov:v1:line:X:sale' })).toBe('op:v1:delist:listing:L1:mov%3Av1%3Aline%3AX%3Asale')
    expect(aiInputScopeKey({ workspaceId: 'w', productId: 'p', inputHash: 'h', provider: 'openai', model: 'm-1', promptVersion: 'v2', schemaVersion: 3 })).toBe('ai:v1:w:p:h:openai:m-1:v2:3')
  })
  it('is stable: the same input always builds the same key (no clock, no randomness)', () => {
    const a = orderLineMovementKey({ orderLineId: 'x', transition: 'sale' })
    for (let i = 0; i < 5; i++) expect(orderLineMovementKey({ orderLineId: 'x', transition: 'sale' })).toBe(a)
  })
  it('cancellation and return_restock take an optional discriminator; other transitions refuse one', () => {
    expect(orderLineMovementKey({ orderLineId: 'L1', transition: 'cancellation' })).toBe('mov:v1:line:L1:cancellation')
    expect(orderLineMovementKey({ orderLineId: 'L1', transition: 'cancellation', discriminator: 'evt-9' })).toBe('mov:v1:line:L1:cancellation:evt-9')
    expect(orderLineMovementKey({ orderLineId: 'L1', transition: 'return_restock', discriminator: 'refund:2' })).toBe('mov:v1:line:L1:return_restock:refund%3A2')
    expect(orderLineMovementKey({ orderLineId: 'L1', transition: 'cancellation', discriminator: 'a' })).not.toBe(orderLineMovementKey({ orderLineId: 'L1', transition: 'cancellation', discriminator: 'b' }))
    for (const transition of ['reservation', 'reservation_release', 'reservation_to_sale', 'sale'] as const) {
      expect(() => orderLineMovementKey({ orderLineId: 'L1', transition, discriminator: 'x' }), transition).toThrow(/no discriminator/)
    }
    expect(() => orderLineMovementKey({ orderLineId: 'L1', transition: 'cancellation', discriminator: '' })).toThrow(IdempotencyKeyError)
  })
  it('refuses lone surrogates (they would collide through U+FFFD) but accepts paired ones', () => {
    expect(() => keySegment('a\ud800')).toThrow(/well-formed/)
    expect(() => keySegment('\udc00')).toThrow(/well-formed/)
    expect(keySegment('\ud83d\ude00')).toBe('%F0%9F%98%80')
    expect(() => eventDedupKey({ kind: 'k', externalId: '\ud800' })).toThrow(IdempotencyKeyError)
  })
  it('the key length limit is exact, counted AFTER percent expansion', () => {
    const prefix = 'evt:v1:k:'.length
    expect(eventDedupKey({ kind: 'k', externalId: 'x'.repeat(MAX_KEY_LENGTH - prefix) })).toHaveLength(MAX_KEY_LENGTH)
    expect(() => eventDedupKey({ kind: 'k', externalId: 'x'.repeat(MAX_KEY_LENGTH - prefix + 1) })).toThrow(/longer/)
    const wide = '\u00e9'.repeat(Math.floor((MAX_KEY_LENGTH - prefix) / 6)) // each is %C3%A9, 6 characters
    expect(eventDedupKey({ kind: 'k', externalId: wide })).toHaveLength(prefix + 6 * Math.floor((MAX_KEY_LENGTH - prefix) / 6))
    const room = (MAX_KEY_LENGTH - prefix) % 6
    expect(eventDedupKey({ kind: 'k', externalId: wide + 'x'.repeat(room) })).toHaveLength(MAX_KEY_LENGTH)
    expect(() => eventDedupKey({ kind: 'k', externalId: wide + 'x'.repeat(room + 1) })).toThrow(/longer/)
    expect(() => eventDedupKey({ kind: 'k', externalId: wide + '\u00e9' })).toThrow(/longer/) // 1 non-ASCII char would be 6 more
  })
  it('refuses empty segments, unknown transitions and reasons, and over-long keys', () => {
    expect(() => keySegment('')).toThrow(IdempotencyKeyError)
    expect(() => orderLineMovementKey({ orderLineId: '', transition: 'sale' })).toThrow(IdempotencyKeyError)
    expect(() => orderLineMovementKey({ orderLineId: 'x', transition: 'bogus' as never })).toThrow(IdempotencyKeyError)
    expect(() => commandMovementKey({ reason: 'bogus' as never, clientKey: 'x' })).toThrow(IdempotencyKeyError)
    expect(() => eventDedupKey({ kind: 'k', externalId: 'x'.repeat(MAX_KEY_LENGTH) })).toThrow(/longer/)
    expect(() => aiInputScopeKey({ workspaceId: 'w', productId: 'p', inputHash: 'h', provider: 'a', model: 'b', promptVersion: 'c', schemaVersion: 0 })).toThrow(IdempotencyKeyError)
  })
  it('segments contain only unreserved characters and percent escapes, so the delimiter never occurs inside one', () => {
    for (const s of NASTY) expect(keySegment(s), s).toMatch(/^([A-Za-z0-9._~-]|%[0-9A-F]{2})+$/)
  })
})

describe('injectivity: different inputs never collide', () => {
  it('segments (nasty strings, pairwise)', () => {
    const seen = new Map<string, string>()
    for (const s of NASTY) {
      const k = keySegment(s)
      expect(seen.get(k), `${s} collides with ${seen.get(k)}`).toBeUndefined()
      seen.set(k, s)
    }
  })
  it('across families, shapes and delimiter-injection attempts', () => {
    const keys: [string, string][] = []
    const add = (label: string, key: string) => keys.push([label, key])
    for (const t of SALE_TRANSITIONS) for (const id of NASTY) add(`line ${id} ${t}`, orderLineMovementKey({ orderLineId: id, transition: t }))
    for (const reason of MOVEMENT_REASONS) for (const id of NASTY) add(`cmd ${reason} ${id}`, commandMovementKey({ reason, clientKey: id }))
    for (const a of NASTY) {
      for (const b of NASTY) {
        add(`evt ${a}|${b}`, eventDedupKey({ kind: a, externalId: b }))
        add(`evt+v ${a}|${b}|v`, eventDedupKey({ kind: a, externalId: b, externalVersion: 'v' }))
        add(`op ${a}|${b}`, operationIntentKey({ operationType: a, targetType: 'listing', targetId: b, discriminator: 'd' }))
      }
    }
    // the classic attack: moving the delimiter between neighbouring fields
    add('evt a:b|c', eventDedupKey({ kind: 'a:b', externalId: 'c' }))
    add('evt a|b:c', eventDedupKey({ kind: 'a', externalId: 'b:c' }))
    const byKey = new Map<string, string>()
    for (const [label, key] of keys) {
      const previous = byKey.get(key)
      expect(previous, `${label} collides with ${previous}`).toBeUndefined()
      byKey.set(key, label)
    }
    expect(byKey.size).toBeGreaterThan(1000)
  })
  it('generated random inputs over EVERY key family and across families (property, seeded)', () => {
    const r = rng(11)
    const alphabet = ['a', 'A', 'b', ':', '%', '%41', '%3A', '%3a', '/', ' ', '\u00e9', 'e\u0301', '\u{1f600}', '1', '.', '-', '~']
    const word = () => Array.from({ length: r.int(1, 5) }, () => r.pick(alphabet)).join('')
    const seen = new Map<string, string>()
    const check = (signature: string, key: string) => {
      const previous = seen.get(key)
      expect(previous === undefined || previous === signature, `seed 11: ${signature} collides with ${previous}`).toBe(true)
      seen.set(key, signature)
    }
    for (let i = 0; i < 12000; i++) {
      const a = word()
      const b = word()
      const c = word()
      const maybe = r.next() < 0.5 ? word() : undefined
      check(JSON.stringify(['evt', a, b, maybe]), eventDedupKey({ kind: a, externalId: b, externalVersion: maybe }))
      check(JSON.stringify(['op', a, b, c, maybe ?? 'd']), operationIntentKey({ operationType: a, targetType: b, targetId: c, discriminator: maybe ?? 'd' }))
      check(JSON.stringify(['line', a, 'sale']), orderLineMovementKey({ orderLineId: a, transition: 'sale' }))
      check(JSON.stringify(['line', a, 'cancellation', maybe]), orderLineMovementKey({ orderLineId: a, transition: 'cancellation', discriminator: maybe }))
      check(JSON.stringify(['line', a, 'return_restock', maybe]), orderLineMovementKey({ orderLineId: a, transition: 'return_restock', discriminator: maybe }))
      check(JSON.stringify(['cmd', a]), commandMovementKey({ reason: 'manual_adjustment', clientKey: a }))
      check(JSON.stringify(['ai', a, b, c]), aiInputScopeKey({ workspaceId: a, productId: b, inputHash: c, provider: 'p', model: 'm', promptVersion: 'v', schemaVersion: 1 }))
    }
    expect(seen.size).toBeGreaterThan(20000)
  })
  it('a line that is reserved and later sold has different keys; two lines never share one', () => {
    expect(orderLineMovementKey({ orderLineId: 'L1', transition: 'reservation' })).not.toBe(orderLineMovementKey({ orderLineId: 'L1', transition: 'reservation_to_sale' }))
    expect(orderLineMovementKey({ orderLineId: 'L1', transition: 'sale' })).not.toBe(orderLineMovementKey({ orderLineId: 'L2', transition: 'sale' }))
  })
})

describe('AI input hash and scope', () => {
  const input = { imageHashes: ['a'.repeat(64), 'b'.repeat(64)], title: 'Lamp', notes: null, confirmedFacts: { material: 'brass', age: 40 } }
  it('is stable, ignores key order of the facts, and has the hash format', () => {
    expect(aiInputHash(input)).toMatch(/^[0-9a-f]{64}$/)
    expect(aiInputHash({ ...input, confirmedFacts: { age: 40, material: 'brass' } })).toBe(aiInputHash(input))
  })
  it('changes with every AI-visible input, including image order', () => {
    const base = aiInputHash(input)
    for (const changed of [
      { ...input, imageHashes: [...input.imageHashes].reverse() },
      { ...input, imageHashes: [input.imageHashes[0]!] },
      { ...input, title: 'Lamp 2' },
      { ...input, title: null },
      { ...input, notes: 'fragile' },
      { ...input, confirmedFacts: { material: 'brass' } },
    ]) expect(aiInputHash(changed)).not.toBe(base)
  })
  it('scope key changes with model, prompt, schema, product and workspace, and with nothing else', () => {
    const scope = { workspaceId: 'w', productId: 'p', inputHash: 'h', provider: 'x', model: 'm', promptVersion: 'v1', schemaVersion: 1 }
    const base = aiInputScopeKey(scope)
    expect(aiInputScopeKey({ ...scope })).toBe(base)
    for (const changed of [{ model: 'm2' }, { promptVersion: 'v2' }, { schemaVersion: 2 }, { productId: 'p2' }, { workspaceId: 'w2' }, { provider: 'y' }, { inputHash: 'h2' }]) {
      expect(aiInputScopeKey({ ...scope, ...changed })).not.toBe(base)
    }
  })
})
