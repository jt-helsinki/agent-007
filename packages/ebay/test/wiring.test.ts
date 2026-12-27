import { describe, expect, it } from 'vitest'
import { createEbayFetch, EBAY_ENV_NAMES, EBAY_PRODUCTION_ENABLED, ebayKeysetsFromEnv, parsePendingCreate, parseRecordedOutcome } from '../src/index.ts'

const SBX_ID = 'Owner-AppName-SBX-abcd1234-EFGH5678'
const PRD_ID = 'Owner-AppName-PRD-abcd1234-EFGH5678'
const SECRET = 'CertId-secret-9876543210'
const RUNAME = 'Some_Owner-SomeApp-prodli-abcdefg'
const sandbox = { EBAY_APP_ID: SBX_ID, EBAY_CERT_ID: SECRET, EBAY_RUNAME: RUNAME }
const production = { EBAY_APP_ID: PRD_ID, EBAY_CERT_ID: SECRET, EBAY_RUNAME: RUNAME }

describe('ebayKeysetsFromEnv', () => {
  it('reads eBay\'s own three names (the Dev ID is not one of them)', () => {
    expect([...EBAY_ENV_NAMES].sort()).toEqual(['EBAY_APP_ID', 'EBAY_CERT_ID', 'EBAY_RUNAME'])
    expect(ebayKeysetsFromEnv({ ...sandbox, EBAY_DEV_ID: 'ignored-dev-id-123' })).toEqual({ sandbox: { clientId: SBX_ID, clientSecret: SECRET, ruName: RUNAME } })
  })
  it('is undefined when no variable is set (eBay is not wired)', () => {
    expect(ebayKeysetsFromEnv({})).toBeUndefined()
    expect(ebayKeysetsFromEnv({ EBAY_APP_ID: '  ', EBAY_RUNAME: '' })).toBeUndefined()
    expect(ebayKeysetsFromEnv({ EBAY_DEV_ID: 'only-a-dev-id-123' })).toBeUndefined()
  })
  it('the environment comes from the App ID: -SBX- is the sandbox keyset, trimmed', () => {
    expect(ebayKeysetsFromEnv({ ...sandbox, EBAY_APP_ID: ` ${SBX_ID.toLowerCase()} ` })).toEqual({ sandbox: { clientId: SBX_ID.toLowerCase(), clientSecret: SECRET, ruName: RUNAME } })
  })
  it('production is code-gated until task E05: a -PRD- App ID throws, naming the variable and never a value', () => {
    expect(EBAY_PRODUCTION_ENABLED).toBe(false)
    let message = ''
    try { ebayKeysetsFromEnv(production) } catch (e) { message = String(e) }
    expect(message).toMatch(/^Error: EBAY_APP_ID is a Production App ID: eBay production is not enabled until task E05/)
    for (const v of Object.values(production)) expect(message).not.toContain(v)
  })
  it('an App ID that is neither -SBX- nor -PRD- is refused rather than guessed, without echoing it', () => {
    const odd = 'Owner-AppName-XYZ-abcd1234-EFGH5678'
    let message = ''
    try { ebayKeysetsFromEnv({ ...sandbox, EBAY_APP_ID: odd }) } catch (e) { message = String(e) }
    expect(message).toContain('EBAY_APP_ID is neither a Sandbox nor a Production App ID')
    expect(message).not.toContain(odd)
  })
  it('refuses a partial set, naming the variables but never a value', () => {
    for (const partial of [{ EBAY_APP_ID: SBX_ID }, { EBAY_CERT_ID: SECRET }, { EBAY_APP_ID: SBX_ID, EBAY_RUNAME: RUNAME }]) {
      let message = ''
      try { ebayKeysetsFromEnv(partial) } catch (e) { message = String(e) }
      expect(message).toContain('EBAY_APP_ID, EBAY_CERT_ID, EBAY_RUNAME must all be set together')
      for (const v of Object.values(partial)) expect(message).not.toContain(v)
    }
  })
  it('refuses a value of the wrong shape without echoing it', () => {
    for (const bad of ['short', 'has space in it', 'x'.repeat(201), 'new\nline-value-1']) {
      for (const name of Object.keys(sandbox)) {
        let message = ''
        try { ebayKeysetsFromEnv({ ...sandbox, [name]: bad }) } catch (e) { message = String(e) }
        expect(message, `${name}=${bad.slice(0, 8)}`).toContain(`${name} must be`)
        expect(message).not.toContain(bad)
        expect(message).not.toContain(SECRET)
      }
    }
  })
})

describe('createEbayFetch', () => {
  const seen: Array<{ url: string; redirect?: RequestRedirect }> = []
  const inner = async (url: string, init: RequestInit) => { seen.push({ url, redirect: init.redirect }); return new Response('{}') }
  const guarded = createEbayFetch(inner)

  it('reaches the exact eBay API hosts and never follows a redirect', async () => {
    for (const url of ['https://api.ebay.com/sell/inventory/v1/offer', 'https://api.sandbox.ebay.com/identity/v1/oauth2/token', 'https://apiz.ebay.com/commerce/identity/v1/user/', 'https://apiz.sandbox.ebay.com/commerce/identity/v1/user/']) {
      await guarded(url, { headers: { authorization: 'Bearer x' } })
      expect(seen.at(-1)).toEqual({ url, redirect: 'error' })
    }
  })
  it('overrides a redirect mode the caller asked for', async () => {
    await guarded('https://api.ebay.com/x', { redirect: 'follow' })
    expect(seen.at(-1)?.redirect).toBe('error')
  })
  it('refuses every other destination before any request is made', () => {
    seen.length = 0
    for (const url of [
      'http://api.ebay.com/sell/x', 'https://www.ebay.com/', 'https://auth.ebay.com/oauth2/authorize', 'https://apiz.ebay.com.evil.example/x', 'https://apiz.sandbox.ebay.com@evil.example/', 'https://apiz.ebay.com:8443/x', 'https://user:p@apiz.ebay.com/x', 'http://apiz.ebay.com/x', 'https://apim.ebay.com/x', 'https://evil-apiz.ebay.com/', 'https://api.ebay.com.evil.example/', 'https://api.ebay.com@evil.example/',
      'https://user:pass@api.ebay.com/x', 'https://api.ebay.com:8443/x', 'https://evil.example/api.ebay.com', 'https://evil-api.ebay.com/', 'https://api.ebay.com.sandbox.ebay.com/',
      'https://API.EBAY.COM.evil.example/', 'https://api.sandbox.ebay.com.evil.example/', 'https://api%2eebay.com@evil.example/', 'file:///etc/passwd', 'ftp://api.ebay.com/', 'not a url', '',
    ]) expect(() => guarded(url, {}), url).toThrow(/eBay request refused/)
    expect(seen).toEqual([])
  })
  it('accepts a host written in capitals and passes the normalised URL on', async () => {
    await guarded('https://API.EBAY.COM/x', {})
    expect(seen.at(-1)?.url).toBe('https://api.ebay.com/x')
  })
})

describe('store parsers', () => {
  it('accept a pending create and refuse a different shape', () => {
    expect(parsePendingCreate({ fingerprint: 'abc', id: '5000000001' })).toEqual({ fingerprint: 'abc', id: '5000000001' })
    for (const v of [null, 'x', {}, { fingerprint: 'abc' }, { fingerprint: 'abc', id: 'not-a-number' }, { fingerprint: 'abc', id: '../1' }, { fingerprint: 'abc', id: '1', extra: true }]) expect(parsePendingCreate(v)).toBeUndefined()
  })
  it('refuse a recorded outcome that is not a full remote listing', () => {
    for (const v of [null, {}, { fingerprint: 'abc' }, { fingerprint: 'abc', listing: {} }, { fingerprint: '', listing: {} }]) expect(parseRecordedOutcome(v)).toBeUndefined()
  })
})
