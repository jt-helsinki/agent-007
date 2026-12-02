import { describe, expect, it } from 'vitest'
import { RETRY_OUTCOMES, RETRY_REASON_CODES, isRetryReasonCode, isRetryableDbError, retryReasonCode } from '../src/index.ts'

describe('retryReasonCode', () => {
  it('maps structure, never free text', () => {
    expect(retryReasonCode(Object.assign(new Error('deadlock detected'), { code: '40P01' }))).toBe('db_deadlock')
    expect(retryReasonCode(Object.assign(new Error('x'), { code: '40001' }))).toBe('db_serialization')
    expect(retryReasonCode(Object.assign(new Error('x'), { code: '23505' }))).toBe('db_error')
    expect(retryReasonCode(Object.assign(new Error('x'), { code: 'rate_limited' }))).toBe('rate_limited')
    expect(retryReasonCode(Object.assign(new Error('x'), { code: 'not in the vocabulary' }))).toBe('handler_error')
    expect(retryReasonCode(Object.assign(new Error('x'), { name: 'TimeoutError' }))).toBe('timeout')
    expect(retryReasonCode(Object.assign(new Error('x'), { name: 'AbortError' }))).toBe('aborted')
    expect(retryReasonCode(new Error('orders poll: internal'))).toBe('internal')
    expect(retryReasonCode(new Error('account health: vault_unavailable'))).toBe('vault_unavailable')
  })
  it('never lets a provider or buyer text through, even when it looks like a code', () => {
    expect(retryReasonCode(new Error('orders poll: buyer_private_42'))).toBe('handler_error')
    expect(retryReasonCode(new Error('failed for token=abc: secret'))).toBe('handler_error')
    expect(retryReasonCode('a string')).toBe('handler_error')
    expect(retryReasonCode(null)).toBe('handler_error')
    expect(retryReasonCode(undefined)).toBe('handler_error')
  })
  it('keeps every code in the vocabulary in the stored format', () => {
    for (const code of RETRY_REASON_CODES) {
      expect(code).toMatch(/^[a-z][a-z0-9_]{0,63}$/)
      expect(isRetryReasonCode(code)).toBe(true)
    }
    expect(isRetryReasonCode('nope')).toBe(false)
    expect(RETRY_OUTCOMES).toEqual(['retry_scheduled', 'deferred', 'exhausted', 'non_retryable'])
  })
  it('recognises the retryable database errors', () => {
    expect(isRetryableDbError({ code: '40P01' })).toBe(true)
    expect(isRetryableDbError({ code: '40001' })).toBe(true)
    expect(isRetryableDbError({ cause: { code: '40P01' } })).toBe(true)
    expect(isRetryableDbError({ code: '23505' })).toBe(false)
    expect(isRetryableDbError(null)).toBe(false)
    expect(isRetryableDbError(new Error('x'))).toBe(false)
  })
})
