import { describe, expect, it } from 'vitest'
import { createEtsyFetch, etsyAppKeyFromEnv, parsePendingCreate, parseRecordedOutcome } from '../src/index.ts'

const SECRET_LOOKING = 'abcd1234EFGH5678'

describe('etsyAppKeyFromEnv', () => {
  it('is undefined when neither variable is set (Etsy is not wired)', () => {
    expect(etsyAppKeyFromEnv({})).toBeUndefined()
    expect(etsyAppKeyFromEnv({ ETSY_API_KEY: '  ', ETSY_SHARED_SECRET: '' })).toBeUndefined()
  })
  it('returns the trimmed key when both are valid', () => {
    expect(etsyAppKeyFromEnv({ ETSY_API_KEY: ` ${SECRET_LOOKING} `, ETSY_SHARED_SECRET: 'sharedSecret_1' })).toEqual({ keystring: SECRET_LOOKING, sharedSecret: 'sharedSecret_1' })
  })
  it('refuses one without the other, naming the variables but never a value', () => {
    for (const env of [{ ETSY_API_KEY: SECRET_LOOKING }, { ETSY_SHARED_SECRET: SECRET_LOOKING }]) {
      expect(() => etsyAppKeyFromEnv(env)).toThrow(/ETSY_API_KEY and ETSY_SHARED_SECRET must be set together/)
      try { etsyAppKeyFromEnv(env) } catch (e) { expect(String(e)).not.toContain(SECRET_LOOKING) }
    }
  })
  it('refuses a value of the wrong shape without echoing it', () => {
    for (const bad of ['short', 'has space in it', 'with/slash12345', 'x'.repeat(129)]) {
      for (const env of [{ ETSY_API_KEY: bad, ETSY_SHARED_SECRET: SECRET_LOOKING }, { ETSY_API_KEY: SECRET_LOOKING, ETSY_SHARED_SECRET: bad }]) {
        let message = ''
        try { etsyAppKeyFromEnv(env) } catch (e) { message = String(e) }
        expect(message).toMatch(/ETSY_(API_KEY|SHARED_SECRET) must be/)
        expect(message).not.toContain(bad)
        expect(message).not.toContain(SECRET_LOOKING)
      }
    }
  })
})

describe('createEtsyFetch', () => {
  const seen: Array<{ url: string; redirect?: RequestRedirect }> = []
  const inner = async (url: string, init: RequestInit) => { seen.push({ url, redirect: init.redirect }); return new Response('{}') }
  const guarded = createEtsyFetch(inner)

  it('reaches api.etsy.com and never follows a redirect', async () => {
    await guarded('https://api.etsy.com/v3/application/openapi-ping', { headers: { 'x-api-key': 'k' } })
    expect(seen.at(-1)).toEqual({ url: 'https://api.etsy.com/v3/application/openapi-ping', redirect: 'error' })
  })
  it('refuses every other destination before any request is made', () => {
    seen.length = 0
    for (const url of [
      'http://api.etsy.com/v3/x', 'https://www.etsy.com/oauth/connect', 'https://api.etsy.com.evil.example/', 'https://api.etsy.com@evil.example/', 'https://evil.example/api.etsy.com',
      'https://api.etsy.com:8443/v3/x', 'file:///etc/passwd', 'not a url', '',
    ]) expect(() => guarded(url, {}), url).toThrow(/Etsy request refused/)
    expect(seen).toEqual([])
  })
})

describe('store parsers', () => {
  it('accept a pending create and refuse a different shape', () => {
    expect(parsePendingCreate({ fingerprint: 'abc', id: '1234567890' })).toEqual({ fingerprint: 'abc', id: '1234567890' })
    for (const v of [null, 'x', {}, { fingerprint: 'abc' }, { fingerprint: 'abc', id: 'not-a-number' }, { fingerprint: 'abc', id: '1', extra: true }]) expect(parsePendingCreate(v)).toBeUndefined()
  })
  it('refuse a recorded outcome that is not a full remote listing', () => {
    for (const v of [null, {}, { fingerprint: 'abc' }, { fingerprint: 'abc', listing: {} }, { fingerprint: '', listing: {} }]) expect(parseRecordedOutcome(v)).toBeUndefined()
  })
})
