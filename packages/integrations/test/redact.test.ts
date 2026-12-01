import { rng } from '@marketplace/domain/testing'
import { describe, expect, it } from 'vitest'
import { MAX_MESSAGE_LENGTH, redactText } from '../src/index.ts'

describe('redactText', () => {
  const cases: [string, string, string][] = [
    ['bearer token', 'call failed: Bearer abcDEF123456xyz.ABC', 'Bearer [redacted]'],
    ['basic auth', 'Authorization: Basic dXNlcjpwYXNzd29yZA==', 'Authorization=[redacted]'],
    ['access token pair', 'got access_token=abc123def456 in response', 'access_token=[redacted]'],
    ['json secret', '{"client_secret": "s3cr3tvalue", "x": 1}', 'client_secret=[redacted]'],
    ['password', 'password: hunter2', 'password=[redacted]'],
    ['jwt', 'token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.sig_nature-1 end', '[token]'],
    ['email', 'buyer jane.doe+shop@mail.example.com wrote', '[email]'],
    ['long digit run', 'order 12345678 failed', '[number]'],
    ['grouped digits (card)', 'card 4111 1111 1111 1111', '[number]'],
    ['dashed phone', 'call 555-123-4567', '[number]'],
    ['url query', 'GET https://api.market.example/v1/x?code=abc&state=def failed', 'https://api.market.example/v1/x?[redacted]'],
    ['url user info', 'https://user:pw@host.example/path', '//[redacted]@'],
    ['prefixed key', 'key sk_live_abcdefghij1234', '[token]'],
    ['opaque hex', 'id 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08', '[token]'],
  ]
  for (const [name, input, expected] of cases) {
    it(`masks ${name}`, () => {
      const out = redactText(input)
      expect(out).toContain(expected)
      for (const secret of ['abcDEF123456xyz', 'dXNlcjpwYXNzd29yZA', 'abc123def456', 's3cr3tvalue', 'hunter2', 'sig_nature', 'jane.doe', '12345678', '4111', '555-123', 'code=abc', 'pw@', 'abcdefghij1234', '9f86d081']) expect(out).not.toContain(secret)
    })
  }

  it('keeps ordinary text, short numbers and long plain words', () => {
    expect(redactText('Title is too long (max 80 characters), quantity 7.')).toBe('Title is too long (max 80 characters), quantity 7.')
    expect(redactText('Donaudampfschifffahrtsgesellschaft')).toBe('Donaudampfschifffahrtsgesellschaft')
    expect(redactText('seven digits 1234567 stay')).toBe('seven digits 1234567 stay')
  })

  it('is idempotent and bounded (property)', () => {
    const r = rng(20260101)
    const pieces = ['Bearer abc123def456ghi', 'a@b.example', '1234567890123', 'https://h.example/p?q=1', 'token=zzzz', 'plain words', '\n\t', 'x'.repeat(40), '9'.repeat(30), '𝒳']
    for (let i = 0; i < 300; i++) {
      const text = Array.from({ length: r.int(1, 8) }, () => r.pick(pieces)).join(' ')
      const once = redactText(text)
      expect(redactText(once), `seed ${r.seed} case ${i}`).toBe(once)
      expect(once.length).toBeLessThanOrEqual(MAX_MESSAGE_LENGTH)
      expect(once).not.toMatch(/[\u0000-\u001f]/)
      expect(once).not.toMatch(/\d{8}/)
      expect(once).not.toMatch(/@b\.example/)
    }
  })

  it('removes control characters, collapses whitespace and truncates with an ellipsis', () => {
    expect(redactText('a\u0000b\n\nc')).toBe('a b c')
    const long = redactText('word '.repeat(200))
    expect(long.length).toBe(MAX_MESSAGE_LENGTH)
    expect(long.endsWith('…')).toBe(true)
    expect(redactText('abcdef', 4)).toBe('abc…')
  })
})
