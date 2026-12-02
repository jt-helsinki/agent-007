import { describe, expect, it } from 'vitest'
import { CORRELATION_ID_PATTERN, JOB_RETRY_REFUSALS, fixedCode, jobErrorCode, jobRetryDecision } from '../src/index.ts'

const base = { status: 'failed', knownTask: true, hasQueueJob: true, locked: false, intentStatus: null as string | null }

describe('jobRetryDecision', () => {
  it('allows a failed job whose queue row exists, with no intent or an open one', () => {
    expect(jobRetryDecision(base)).toEqual({ ok: true })
    expect(jobRetryDecision({ ...base, intentStatus: 'pending' })).toEqual({ ok: true })
    expect(jobRetryDecision({ ...base, intentStatus: 'in_progress' })).toEqual({ ok: true })
  })
  it('refuses with a fixed code, checking in a fixed order', () => {
    for (const status of ['queued', 'running', 'succeeded', 'cancelled']) expect(jobRetryDecision({ ...base, status })).toEqual({ ok: false, code: 'not_failed' })
    expect(jobRetryDecision({ ...base, knownTask: false })).toEqual({ ok: false, code: 'unknown_task' })
    expect(jobRetryDecision({ ...base, hasQueueJob: false })).toEqual({ ok: false, code: 'no_queue_job' })
    expect(jobRetryDecision({ ...base, locked: true })).toEqual({ ok: false, code: 'job_busy' })
    expect(jobRetryDecision({ ...base, intentStatus: 'uncertain' })).toEqual({ ok: false, code: 'intent_uncertain' })
    for (const intentStatus of ['succeeded', 'failed', 'cancelled', 'whatever']) expect(jobRetryDecision({ ...base, intentStatus })).toEqual({ ok: false, code: 'intent_not_open' })
    expect(jobRetryDecision({ ...base, status: 'succeeded', knownTask: false })).toEqual({ ok: false, code: 'not_failed' })
    for (const r of [jobRetryDecision({ ...base, hasQueueJob: false, locked: true })]) expect(JOB_RETRY_REFUSALS).toContain((r as { code: string }).code)
  })
})

describe('jobErrorCode', () => {
  it('prefers the retry event reason when it is in the vocabulary', () => {
    expect(jobErrorCode('Error: x', 'timeout')).toBe('timeout')
    expect(jobErrorCode('Error: x', 'not a code')).toBe('handler_error')
  })
  it('derives a code from the ledger line prefix and never returns text', () => {
    expect(jobErrorCode('ReconcileLost: gone', null)).toBe('queue_lost')
    expect(jobErrorCode('ReconcileAdopted: x', null)).toBe('queue_adopted')
    expect(jobErrorCode('TaskError: ECONNREFUSED https://x', null)).toBe('handler_error')
    expect(jobErrorCode(null, null)).toBeNull()
    expect(jobErrorCode('', null)).toBeNull()
  })
})

describe('fixedCode', () => {
  it('keeps a code and reduces anything else to unknown', () => {
    expect(fixedCode('network')).toBe('network')
    expect(fixedCode('retries_exhausted:timeout')).toBe('retries_exhausted:timeout')
    expect(fixedCode('product_closed')).toBe('product_closed')
    expect(fixedCode('Network error at https://x')).toBe('unknown')
    expect(fixedCode('network down')).toBe('unknown')
    expect(fixedCode('a'.repeat(65))).toBe('unknown')
    expect(fixedCode(null)).toBeNull()
    expect(fixedCode('')).toBeNull()
  })
})

describe('CORRELATION_ID_PATTERN', () => {
  it('accepts ids and uuids and refuses spaces, quotes and long text', () => {
    expect(CORRELATION_ID_PATTERN.test('sale-77')).toBe(true)
    expect(CORRELATION_ID_PATTERN.test('3f2b8c1e-0b8e-4a56-9b4f-111111111111')).toBe(true)
    expect(CORRELATION_ID_PATTERN.test('a b')).toBe(false)
    expect(CORRELATION_ID_PATTERN.test("a'b")).toBe(false)
    expect(CORRELATION_ID_PATTERN.test('x'.repeat(101))).toBe(false)
    expect(CORRELATION_ID_PATTERN.test('')).toBe(false)
  })
})
