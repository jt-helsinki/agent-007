// Mutation-testing additions (task C10): the length rules of the error scrubber.
import { describe, expect, it } from 'vitest'
import { describeError, scrubText } from '../src/jobs/index.ts'

describe('scrubText', () => {
  it('removes extra secrets of four or more characters only, case-sensitively and everywhere', () => {
    expect(scrubText('code abcd and abcd again', ['abcd'])).toBe('code [redacted] and [redacted] again')
    expect(scrubText('code abc stays', ['abc'])).toBe('code abc stays')
    expect(scrubText('code AbCd stays', ['abcd'])).toBe('code AbCd stays')
    expect(scrubText('x 1234 y', ['', '1234'])).toBe('x [redacted] y')
  })
  it('collapses whitespace of any kind to single spaces and trims the ends', () => {
    expect(scrubText('  a \n\t b  c  ')).toBe('a b c')
    expect(scrubText('\n\nlead')).toBe('lead')
    expect(scrubText('trail\n\n')).toBe('trail')
  })
  it('truncates only above the limit, keeping max characters including the ellipsis', () => {
    expect(scrubText('abcde', [], 5)).toBe('abcde')
    expect(scrubText('abcdef', [], 5)).toBe('abcd…')
    expect(scrubText('ab '.repeat(66).trim())).toBe('ab '.repeat(66).trim()) // 197 characters
    expect(scrubText('a b '.repeat(60)).length).toBe(200)
    expect(scrubText('a b '.repeat(60))).toMatch(/…$/)
  })
  it('masks urls, bearer tokens, key=value pairs, bot tokens and long opaque runs', () => {
    expect(scrubText('see https://user:pw@host/path?q=1 now')).toBe('see [url] now')
    expect(scrubText('Bearer abc.def-123 ok')).toBe('Bearer [redacted] ok')
    expect(scrubText('failed with password=hunter2 here')).toBe('failed with password=[redacted] here')
    expect(scrubText('call /bot123456789:AAEhBP0mRsecretsecretsecretsecret_abc/getMe')).toBe('call /[redacted]/getMe')
    expect(scrubText(`key ${'A1b2'.repeat(12)} end`)).toBe('key [redacted] end')
  })
})

describe('describeError', () => {
  it('names the error and scrubs its message, with extra secrets and a fallback name', () => {
    expect(describeError(new Error('boom 9999'), ['9999'])).toBe('Error: boom [redacted]')
    expect(describeError(new TypeError('bad'))).toBe('TypeError: bad')
    class Odd extends Error { override name = 'not a valid name!' }
    expect(describeError(new Odd('x'))).toBe('Error: x')
    expect(describeError('plain text')).toMatch(/plain text/)
    expect(describeError(new Error('a'.repeat(300))).length).toBeLessThanOrEqual(200)
  })
})
