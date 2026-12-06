import { describe, expect, it } from 'vitest'
import { callOperation, type AccountVault, type CredentialSecrets, type VaultFailureCode } from '../src/index.ts'
import { createProviderCatalog } from '../src/providers/index.ts'
import { MOCK_AUTH_CODE, createMockProvider } from '../src/mock/index.ts'

/** An in-memory vault bound to one account, with a switch to fail like an unconfigured vault. */
function memoryVault(options: { fail?: VaultFailureCode } = {}) {
  const store = new Map<string, CredentialSecrets>()
  const vault: AccountVault = {
    read: async (ref) => (options.fail ? { ok: false, code: options.fail } : store.has(ref) ? { ok: true, secrets: store.get(ref)! } : { ok: false, code: 'credential_not_found' }),
    write: async (ref, secrets) => (options.fail ? { ok: false, code: options.fail } : (store.set(ref, secrets), { ok: true })),
  }
  return { vault, store }
}
const state = 'S'.repeat(32)
const verifier = 'V'.repeat(43)
const redirectUri = 'https://app.example.test/api/oauth/callback'

describe('the provider catalog', () => {
  it('registers extra provider factories after the mocks and refuses a repeated key', () => {
    const other = createMockProvider()
    const manifest = { ...other.manifest, key: 'other_provider' }
    const extra = [{ manifest, create: () => ({ ...other.adapter, manifest }) }]
    const catalog = createProviderCatalog({ extra })
    expect(catalog.manifests().map((m) => m.key)).toEqual(['mock', 'mock_ledger', 'other_provider'])
    expect(catalog.get('other_provider')?.connectable).toBe(true) // derived from the manifest operations (auth.begin and auth.complete)
    expect(() => createProviderCatalog({ extra: [...extra, ...extra] })).toThrow()
  })

  it('registers the two mock providers and says which can be connected through OAuth', () => {
    const catalog = createProviderCatalog()
    expect(catalog.manifests().map((m) => m.key)).toEqual(['mock', 'mock_ledger'])
    expect(catalog.get('mock')?.connectable).toBe(true)
    expect(catalog.get('mock_ledger')?.connectable).toBe(false)
    expect(catalog.get('nope')).toBeUndefined()
  })
})

describe('the mock adapter behind a vault', () => {
  const setup = () => {
    const mock = createMockProvider()
    const catalog = createProviderCatalog({ mock })
    const { vault, store } = memoryVault()
    const adapter = catalog.get('mock')!.create(vault)
    const ctx = (credentialRef: string | null) => mock.context({ credentialRef, externalAccountId: 'mock-account-1' })
    return { mock, adapter, store, ctx, vault }
  }

  it('complete stores the credential under the returned reference; reads then work', async () => {
    const { adapter, store, ctx } = setup()
    const grant = await callOperation(adapter, 'auth.complete', ctx(null), { code: MOCK_AUTH_CODE, state, redirectUri, codeVerifier: verifier })
    expect(grant.ok).toBe(true)
    if (!grant.ok) return
    expect(store.has(grant.value.credentialRef)).toBe(true)
    expect(JSON.stringify(grant.value)).not.toContain('mock-access')
    const health = await callOperation(adapter, 'auth.health', ctx(grant.value.credentialRef), {})
    expect(health.ok && health.value.status).toBe('healthy')
  })

  it('an operation without a stored credential is auth_expired; health says reauth_required with a fixed reason', async () => {
    const { adapter, ctx } = setup()
    const read = await callOperation(adapter, 'listing.get', ctx('mock-vault:gone:v1'), { ref: { listingId: 'x', offerId: null } })
    expect(!read.ok && read.error.code).toBe('auth_expired')
    const health = await callOperation(adapter, 'auth.health', ctx('mock-vault:gone:v1'), {})
    expect(health.ok && [health.value.status, health.value.reason]).toEqual(['reauth_required', 'credential_missing'])
    const none = await callOperation(adapter, 'auth.health', ctx(null), {})
    expect(none.ok && none.value.status).toBe('reauth_required')
  })

  it('refresh rotates: it stores the new credential under the new reference', async () => {
    const { adapter, store, ctx } = setup()
    const grant = await callOperation(adapter, 'auth.complete', ctx(null), { code: MOCK_AUTH_CODE, state, redirectUri, codeVerifier: verifier })
    if (!grant.ok) throw new Error('grant')
    const refreshed = await callOperation(adapter, 'auth.refresh', ctx(grant.value.credentialRef), {})
    expect(refreshed.ok).toBe(true)
    if (!refreshed.ok) return
    expect(refreshed.value.credentialRef).not.toBe(grant.value.credentialRef)
    expect(store.get(refreshed.value.credentialRef)?.refreshToken).toBe(`mock-refresh:${refreshed.value.credentialRef}`)
  })

  it('refresh without a refresh token or without the credential is auth_expired', async () => {
    const { adapter, store, ctx } = setup()
    expect((await callOperation(adapter, 'auth.refresh', ctx('mock-vault:gone:v1'), {})).ok).toBe(false)
    store.set('mock-vault:x:v1', { accessToken: 'a', refreshToken: null, accessExpiresAt: null, scopes: [] })
    const r = await callOperation(adapter, 'auth.refresh', ctx('mock-vault:x:v1'), {})
    expect(!r.ok && r.error.code).toBe('auth_expired')
  })

  it('an unavailable vault is an outage (unavailable, retryable), never auth_expired, and complete reports it', async () => {
    const mock = createMockProvider()
    const adapter = createProviderCatalog({ mock }).get('mock')!.create(memoryVault({ fail: 'vault_key_missing' }).vault)
    const ctx = mock.context({ credentialRef: 'mock-vault:a:v1' })
    const read = await callOperation(adapter, 'listing.get', ctx, { ref: { listingId: 'x', offerId: null } })
    expect(!read.ok && [read.error.code, read.error.retryable]).toEqual(['unavailable', true])
    const done = await callOperation(adapter, 'auth.complete', mock.context({ credentialRef: null }), { code: MOCK_AUTH_CODE, state, redirectUri, codeVerifier: verifier })
    expect(!done.ok && done.error.code).toBe('unavailable')
    expect(JSON.stringify(done)).not.toMatch(/mock-access/)
  })

  it('an UNREADABLE credential (wrong or garbled key) is an operator outage in every operation, health and refresh included: never auth_expired, never reauth_required', async () => {
    const mock = createMockProvider()
    const adapter = createProviderCatalog({ mock }).get('mock')!.create(memoryVault({ fail: 'credential_unreadable' }).vault)
    const ctx = mock.context({ credentialRef: 'mock-vault:a:v1' })
    for (const [op, input] of [['listing.get', { ref: { listingId: 'x', offerId: null } }], ['auth.health', {}], ['auth.refresh', {}]] as const) {
      const r = await callOperation(adapter, op, ctx, input as never)
      expect(!r.ok && [r.error.code, r.error.retryable]).toEqual(['unavailable', true])
    }
  })

  it('a re-grant never reuses a reference that is already stored (a reconnect gets a new one)', async () => {
    const { adapter, store, ctx } = setup()
    const first = await callOperation(adapter, 'auth.complete', ctx(null), { code: MOCK_AUTH_CODE, state, redirectUri, codeVerifier: verifier })
    const second = await callOperation(adapter, 'auth.complete', ctx(null), { code: 'mock-code-two', state, redirectUri, codeVerifier: verifier })
    expect(first.ok && second.ok).toBe(true)
    if (!first.ok || !second.ok) return
    expect(second.value.credentialRef).not.toBe(first.value.credentialRef)
    expect(store.has(first.value.credentialRef) && store.has(second.value.credentialRef)).toBe(true)
  })

  it('keeps the manifest and the implemented operations of the inner adapter', () => {
    const { adapter, mock } = setup()
    expect(adapter.manifest).toBe(mock.manifest)
    expect(Object.keys(adapter).sort()).toEqual(Object.keys(mock.adapter).sort())
  })
})
