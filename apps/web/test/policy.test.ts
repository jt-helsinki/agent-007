import { describe, expect, it } from 'vitest'
import { MIN_PASSWORD_LENGTH, passwordProblem } from '../src/password-policy'
import { INTERNAL_ERROR, PublicError, toPublicError } from '../src/server/public-errors'

describe('password policy', () => {
  const email = 'owner@example.com'
  it('requires at least 15 characters', () => {
    expect(MIN_PASSWORD_LENGTH).toBe(15)
    expect(passwordProblem('a'.repeat(0) + 'abcdefghijklmn', email)).toBe('too_short') // 14
    expect(passwordProblem('abcdef ghijklmno', email)).toBeNull() // 16
    expect(passwordProblem('x1'.repeat(8) + 'q', email)).toBeNull()
    expect(passwordProblem('a-1'.repeat(43), email)).toBe('too_long') // 129
  })
  it('rejects common passwords regardless of case and separators', () => {
    expect(passwordProblem('Password-Password', email)).toBe('common')
    expect(passwordProblem('1234567890123456', email)).toBe('common')
    expect(passwordProblem('correct horse battery staple', email)).toBe('common')
  })
  it('rejects the email and a single repeated character', () => {
    expect(passwordProblem('Very.Long.Owner@Example.com', 'very.long.owner@example.com')).toBe('same_as_email')
    expect(passwordProblem('a'.repeat(20), email)).toBe('repeated_character')
  })
})

describe('public error mapping', () => {
  it('shows the client only internal_error and logs name and code, never the message', () => {
    const lines: string[] = []
    const failure = Object.assign(new Error('insert into "user" (email) values ($1) -- owner@example.com hunter2'), { code: '23505' })
    const mapped = toPublicError('setupOwner', failure, (line) => lines.push(line))
    expect(mapped.message).toBe(INTERNAL_ERROR)
    expect(mapped).not.toBe(failure)
    expect(lines).toHaveLength(1)
    expect(lines[0]).toBe('[server] setupOwner failed: internal_error name=Error code=23505')
    expect(lines[0]).not.toMatch(/insert|owner@example|hunter2|\$1/)
  })
  it('redacts a hostile name and code, and passes PublicError through', () => {
    const lines: string[] = []
    const hostile = Object.assign(new Error('x'), { name: 'select * from user', code: 'a b; drop' })
    toPublicError('getSession', hostile, (line) => lines.push(line))
    expect(lines[0]).toBe('[server] getSession failed: internal_error name=Error code=unknown')
    const expected = new PublicError('not_found')
    expect(toPublicError('setupOwner', expected, (line) => lines.push(line))).toBe(expected)
    expect(lines).toHaveLength(1)
    expect(toPublicError('x', 'a string with secret', () => {}).message).toBe(INTERNAL_ERROR)
  })
})
