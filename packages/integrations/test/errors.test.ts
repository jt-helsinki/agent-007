import { rng } from '@marketplace/domain/testing'
import { describe, expect, it } from 'vitest'
import { ADAPTER_ERROR_CODES, ADAPTER_ERROR_FLAGS, actionForError, adapterError, adapterErrorFromUnknown, adapterErrorSchema, err, isAdapterErrorCode, ok, resultSchema, type AdapterErrorCode } from '../src/index.ts'
import { z } from 'zod'

const issue = { path: 'title', code: 'title_required', severity: 'error' as const, message: 'A title is required.' }
const detailsFor = (code: AdapterErrorCode) =>
  code === 'validation_rejected' ? { issues: [issue] } : code === 'stale_revision' ? { currentRemoteRevision: 'r9' } : code === 'duplicate' ? { existingRemoteId: 'L-9' } : code === 'rate_limited' ? { retryAfterSeconds: 12 } : {}

describe('error vocabulary', () => {
  it('is the closed list of the contract', () => {
    expect([...ADAPTER_ERROR_CODES]).toEqual(['auth_expired', 'rate_limited', 'validation_rejected', 'not_found', 'conflict', 'stale_revision', 'duplicate', 'timeout_after_write', 'unavailable', 'unsupported_capability', 'internal'])
    expect(Object.keys(ADAPTER_ERROR_FLAGS).sort()).toEqual([...ADAPTER_ERROR_CODES].sort())
    expect(isAdapterErrorCode('rate_limited')).toBe(true)
    expect(isAdapterErrorCode('toString')).toBe(false)
    expect(isAdapterErrorCode(5)).toBe(false)
  })

  for (const code of ADAPTER_ERROR_CODES) {
    it(`${code}: flags come from the table and the error validates`, () => {
      const e = adapterError(code, detailsFor(code))
      expect(e.code).toBe(code)
      expect(e.retryable).toBe(ADAPTER_ERROR_FLAGS[code].retryable)
      expect(e.outcomeUnknown).toBe(ADAPTER_ERROR_FLAGS[code].outcomeUnknown === true)
      expect(e.message.length).toBeGreaterThan(0)
      expect(adapterErrorSchema.safeParse(e).success).toBe(true)
    })
  }

  it('timeout_after_write is never retryable and always has an unknown outcome; only rate_limited and unavailable are retryable', () => {
    const e = adapterError('timeout_after_write')
    expect(e).toMatchObject({ retryable: false, outcomeUnknown: true })
    expect(ADAPTER_ERROR_CODES.filter((c) => ADAPTER_ERROR_FLAGS[c].retryable)).toEqual(['rate_limited', 'unavailable'])
    expect(ADAPTER_ERROR_CODES.filter((c) => ADAPTER_ERROR_FLAGS[c].outcomeUnknown === true)).toEqual(['timeout_after_write'])
  })

  it('internal takes outcomeUnknown from the producer; others ignore it', () => {
    expect(adapterError('internal', { outcomeUnknown: true }).outcomeUnknown).toBe(true)
    expect(adapterError('internal').outcomeUnknown).toBe(false)
    expect(adapterError('not_found', { outcomeUnknown: true }).outcomeUnknown).toBe(false)
  })

  it('rate_limited always carries retryAfterSeconds (default 60, clamped and rounded up)', () => {
    expect(adapterError('rate_limited').retryAfterSeconds).toBe(60)
    expect(adapterError('rate_limited', { retryAfterSeconds: 2.2 }).retryAfterSeconds).toBe(3)
    expect(adapterError('rate_limited', { retryAfterSeconds: 10 ** 9 }).retryAfterSeconds).toBe(86_400)
    expect(adapterError('rate_limited', { retryAfterSeconds: -5 }).retryAfterSeconds).toBe(0)
    expect(adapterError('unavailable', { retryAfterSeconds: 30 }).retryAfterSeconds).toBe(30)
  })

  it('refuses details that do not fit the code (a programming mistake)', () => {
    expect(() => adapterError('not_found', { issues: [issue] })).toThrow(TypeError)
    expect(() => adapterError('validation_rejected')).toThrow(TypeError)
    expect(() => adapterError('not_found', { retryAfterSeconds: 3 })).toThrow(TypeError)
    expect(() => adapterError('not_found', { currentRemoteRevision: 'r1' })).toThrow(TypeError)
    expect(() => adapterError('not_found', { existingRemoteId: 'x' })).toThrow(TypeError)
  })

  it('carries field issues, the current revision and the existing id', () => {
    expect(adapterError('validation_rejected', { issues: [issue] }).issues).toEqual([issue])
    expect(adapterError('stale_revision', { currentRemoteRevision: 'r9' }).currentRemoteRevision).toBe('r9')
    expect(adapterError('conflict', { currentRemoteRevision: 'r9' }).currentRemoteRevision).toBe('r9')
    expect(adapterError('duplicate', { existingRemoteId: 'L-9' }).existingRemoteId).toBe('L-9')
  })

  it('schema rejects forged flags, unknown codes and extra fields', () => {
    const good = adapterError('timeout_after_write')
    expect(adapterErrorSchema.safeParse({ ...good, retryable: true }).success).toBe(false)
    expect(adapterErrorSchema.safeParse({ ...good, outcomeUnknown: false }).success).toBe(false)
    expect(adapterErrorSchema.safeParse({ ...good, code: 'teapot' }).success).toBe(false)
    expect(adapterErrorSchema.safeParse({ ...good, raw: { token: 'x' } }).success).toBe(false)
    expect(adapterErrorSchema.safeParse({ ...adapterError('not_found'), issues: [issue] }).success).toBe(false)
    expect(adapterErrorSchema.safeParse({ ...adapterError('not_found'), existingRemoteId: 'x' }).success).toBe(false)
    expect(adapterErrorSchema.safeParse({ ...adapterError('rate_limited'), retryAfterSeconds: undefined }).success).toBe(false)
    expect(adapterErrorSchema.safeParse({ ...adapterError('validation_rejected', { issues: [issue] }), issues: [] }).success).toBe(false)
  })

  it('never lets tokens, emails or long numbers through a message, issue message or provider code (property)', () => {
    const r = rng(77)
    const secrets = ['Bearer abc123def456ghi789', 'jane@buyer.example', '4111111111111111', 'access_token=zzz999yyy', 'https://x.example/cb?code=SECRETCODE1']
    for (let i = 0; i < 200; i++) {
      const s = r.pick(secrets)
      const code = r.pick(ADAPTER_ERROR_CODES)
      const base = detailsFor(code)
      const e = adapterError(code, { ...base, message: `provider said: ${s}`, providerCode: s, ...(code === 'validation_rejected' ? { issues: [{ ...issue, message: s }] } : {}) })
      const json = JSON.stringify(e)
      for (const needle of ['abc123def456', 'jane@', '4111111111', 'zzz999yyy', 'SECRETCODE1']) expect(json, `seed ${r.seed} ${i}`).not.toContain(needle)
    }
  })

  it('converts a thrown value to internal without raw leakage; writes are outcome unknown', () => {
    const e = adapterErrorFromUnknown(new TypeError('boom Bearer abc123def456ghi at user@example.com'))
    expect(e.code).toBe('internal')
    expect(e.outcomeUnknown).toBe(false)
    expect(e.message).toBe('TypeError: boom Bearer [redacted] at [email]')
    expect(adapterErrorFromUnknown('plain string', { write: true })).toMatchObject({ code: 'internal', outcomeUnknown: true, message: 'Error: plain string' })
    expect(adapterErrorFromUnknown({ token: 'x' }).message).toBe('Error: no message')
    const odd = new Error('x')
    odd.name = 'Bad Name With Spaces <script>'
    expect(adapterErrorFromUnknown(odd).message).toBe('Error: x')
  })

  it('result helpers build the discriminated union', () => {
    expect(ok(3)).toEqual({ ok: true, value: 3 })
    const failed = err('not_found')
    expect(failed.ok).toBe(false)
    expect(failed.error.code).toBe('not_found')
    const schema = resultSchema(z.number())
    expect(schema.safeParse(ok(3)).success).toBe(true)
    expect(schema.safeParse(ok('x')).success).toBe(false)
    expect(schema.safeParse(failed).success).toBe(true)
    expect(schema.safeParse({ ok: true, value: 3, extra: 1 }).success).toBe(false)
    expect(schema.safeParse({ ok: false, error: { code: 'x' } }).success).toBe(false)
  })

  it('actionForError: unknown outcomes are reconciled first, never retried', () => {
    expect(actionForError(adapterError('timeout_after_write'))).toBe('reconcile')
    expect(actionForError({ code: 'internal', retryable: false, outcomeUnknown: true })).toBe('reconcile')
    expect(actionForError({ code: 'unavailable', retryable: true, outcomeUnknown: true })).toBe('reconcile')
    expect(actionForError(adapterError('rate_limited'))).toBe('retry_later')
    expect(actionForError(adapterError('unavailable'))).toBe('retry_later')
    expect(actionForError(adapterError('auth_expired'))).toBe('refresh_auth')
    expect(actionForError(adapterError('validation_rejected', { issues: [issue] }))).toBe('fix_data')
    for (const c of ['stale_revision', 'conflict', 'duplicate', 'not_found'] as const) expect(actionForError(adapterError(c))).toBe('reread')
    for (const c of ['unsupported_capability', 'internal'] as const) expect(actionForError(adapterError(c))).toBe('give_up')
  })
})
