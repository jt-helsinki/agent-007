import { describe, expect, it } from 'vitest'
import { INTERNAL_ERROR, PublicError, toPublicError } from '../src/server/public-errors'

describe('public error mapping', () => {
  it('shows the client only internal_error and logs name and code, never the message', () => {
    const lines: string[] = []
    const failure = Object.assign(new Error('insert into "user" (email) values ($1) -- owner@example.com hunter2'), { code: '23505' })
    const mapped = toPublicError('getSession', failure, (line) => lines.push(line))
    expect(mapped.message).toBe(INTERNAL_ERROR)
    expect(mapped).not.toBe(failure)
    expect(lines).toHaveLength(1)
    expect(lines[0]).toBe('[server] getSession failed: internal_error name=Error code=23505')
    expect(lines[0]).not.toMatch(/insert|owner@example|hunter2|\$1/)
  })
  it('redacts a hostile name and code, and passes PublicError through', () => {
    const lines: string[] = []
    const hostile = Object.assign(new Error('x'), { name: 'select * from user', code: 'a b; drop' })
    toPublicError('getSession', hostile, (line) => lines.push(line))
    expect(lines[0]).toBe('[server] getSession failed: internal_error name=Error code=unknown')
    const expected = new PublicError('not_found')
    expect(toPublicError('getSession', expected, (line) => lines.push(line))).toBe(expected)
    expect(lines).toHaveLength(1)
    expect(toPublicError('x', 'a string with secret', () => {}).message).toBe(INTERNAL_ERROR)
  })
})
