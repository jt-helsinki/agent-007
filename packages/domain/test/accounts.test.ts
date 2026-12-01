import { describe, expect, it } from 'vitest'
import {
  connectionState, defaultAccountLabel, enableRefusal, environmentAllowed, judgeOAuthState, needsRefresh, OAUTH_STATE_TTL_MS, parseAdapterInstant, parseCredentialKeys, REFRESH_CALL_TIMEOUT_MS, REFRESH_LEASE_MS, summariseScopes, CREDENTIAL_REF_PATTERN, MAX_KEYS,
} from '../src/index.ts'

const K1 = 'A'.repeat(43) + '='
const K2 = 'E'.repeat(43) + '='
const K3 = 'I'.repeat(43) + '='

describe('parseCredentialKeys', () => {
  it('a missing or blank value is unconfigured', () => {
    for (const v of [undefined, '', '   ']) expect(parseCredentialKeys(v)).toEqual({ ok: false, code: 'vault_unconfigured' })
  })
  it('the first entry is the current key, the others are previous keys', () => {
    expect(parseCredentialKeys(` k2:${K2} , k1:${K1}`)).toEqual({ ok: true, keys: [{ id: 'k2', material: K2 }, { id: 'k1', material: K1 }] })
  })
  it.each([
    ['no separator', K1], ['empty id', `:${K1}`], ['upper-case id', `K1:${K1}`], ['id with a digit first', `1k:${K1}`], ['id too long', `a${'b'.repeat(24)}:${K1}`],
    ['short material', 'k1:abcd'], ['material without padding', `k1:${'A'.repeat(44)}`], ['url-safe alphabet', `k1:${'-'.repeat(43)}=`], ['placeholder', 'k1:replace-with-a-generated-key'],
    ['trailing comma', `k1:${K1},`], ['duplicate id', `k1:${K1},k1:${K2}`], ['duplicate material', `k1:${K1},k2:${K1}`],
  ])('refuses %s without echoing it', (_name, value) => {
    const r = parseCredentialKeys(value)
    expect(r).toEqual({ ok: false, code: 'vault_key_invalid' })
    expect(JSON.stringify(r)).not.toContain(K1)
  })
  it('refuses non-canonical base64 (spare bits set) so one key has one text', () => {
    // 'B' as the last character sets spare bits: it decodes to the same bytes as 'A', so it is a second text for one key.
    expect(parseCredentialKeys(`k1:${'A'.repeat(42)}B=`)).toEqual({ ok: false, code: 'vault_key_invalid' })
    expect(parseCredentialKeys(`k1:${'A'.repeat(42)}E=`).ok).toBe(true)
  })
  it('accepts at most MAX_KEYS entries', () => {
    const entry = (n: number) => `k${n}:${'AEIMQUY'[n]!.repeat(43)}=`
    expect(parseCredentialKeys(Array.from({ length: MAX_KEYS }, (_, i) => entry(i)).join(',')).ok).toBe(true)
    expect(parseCredentialKeys(Array.from({ length: MAX_KEYS + 1 }, (_, i) => entry(i)).join(',')).ok).toBe(false)
    void K3
  })
})

describe('judgeOAuthState', () => {
  const expected = { workspaceId: 'w', userId: 'u', sessionId: 's', nowMs: 1_000 }
  const facts = { workspaceId: 'w', userId: 'u', sessionId: 's', expiresAtMs: 1_000 + OAUTH_STATE_TTL_MS, consumed: false }
  it('accepts a live state of the same session', () => expect(judgeOAuthState(facts, expected)).toBeNull())
  it('answers state_invalid for unknown and foreign states (no oracle)', () => {
    expect(judgeOAuthState(null, expected)).toBe('state_invalid')
    for (const other of [{ workspaceId: 'x' }, { userId: 'x' }, { sessionId: 'x' }]) expect(judgeOAuthState({ ...facts, ...other, consumed: true }, expected)).toBe('state_invalid')
  })
  it('refuses a used state and an expired one (the expiry instant itself is expired)', () => {
    expect(judgeOAuthState({ ...facts, consumed: true }, expected)).toBe('state_used')
    expect(judgeOAuthState({ ...facts, expiresAtMs: 1_000 }, expected)).toBe('state_expired')
    expect(judgeOAuthState({ ...facts, expiresAtMs: 1_001 }, expected)).toBeNull()
  })
})

describe('connection state and enabling', () => {
  it('derives the owner-facing state', () => {
    expect(connectionState({ enabled: true, hasCredential: false, health: 'healthy' })).toBe('disconnected')
    expect(connectionState({ enabled: true, hasCredential: true, health: 'reauth_required' })).toBe('reauth_required')
    expect(connectionState({ enabled: false, hasCredential: true, health: 'healthy' })).toBe('disabled')
    expect(connectionState({ enabled: true, hasCredential: true, health: 'degraded' })).toBe('connected')
  })
  it('refuses to enable a disconnected or reauth-required account', () => {
    expect(enableRefusal({ enabled: false, hasCredential: false, health: 'unknown' })).toBe('account_disconnected')
    expect(enableRefusal({ enabled: false, hasCredential: true, health: 'reauth_required' })).toBe('account_reauth_required')
    expect(enableRefusal({ enabled: false, hasCredential: true, health: 'unknown' })).toBeNull()
  })
})

describe('small rules', () => {
  it('environmentAllowed needs the manifest to list it', () => {
    expect(environmentAllowed(['mock'], 'mock')).toBe(true)
    expect(environmentAllowed(['mock'], 'production')).toBe(false)
    expect(environmentAllowed(['production'], 'live')).toBe(false)
  })
  it('needsRefresh', () => {
    expect(needsRefresh(null, 5)).toBe(false)
    expect(needsRefresh(1_000_000, 1_000_000 - 300_000)).toBe(true)
    expect(needsRefresh(1_000_000, 1_000_000 - 300_001)).toBe(false)
  })
  it('summariseScopes', () => {
    expect(summariseScopes(['a'], ['a', 'b', 'b'])).toEqual({ granted: 1, requested: 2, missing: ['b'] })
  })
  it('defaultAccountLabel marks non-production environments and is bounded', () => {
    expect(defaultAccountLabel('Shop', 'production')).toBe('Shop')
    expect(defaultAccountLabel('Shop', 'sandbox')).toBe('Shop (sandbox)')
    expect(defaultAccountLabel('  ', 'mock')).toBe('Account (mock)')
    expect(defaultAccountLabel('x'.repeat(200), 'mock')).toHaveLength(80)
  })
  it('credential references are reference-shaped', () => {
    expect(CREDENTIAL_REF_PATTERN.test('mock-vault:acct-1:v1')).toBe(true)
    expect(CREDENTIAL_REF_PATTERN.test('has space')).toBe(false)
    expect(CREDENTIAL_REF_PATTERN.test('a'.repeat(201))).toBe(false)
  })
})

describe('adapter-supplied values', () => {
  it('parseAdapterInstant gives a valid Date or null, never throws', () => {
    expect(parseAdapterInstant('2030-01-01T00:00:00.000Z')?.getTime()).toBe(Date.UTC(2030, 0, 1))
    for (const bad of ['', 'not a date', '2030-13-45T99:00:00Z', 'x'.repeat(100), null, undefined, 5, {}]) expect(parseAdapterInstant(bad)).toBeNull()
  })
  it('a refresh call is bounded well under the claim lease', () => {
    expect(REFRESH_CALL_TIMEOUT_MS * 3).toBeLessThanOrEqual(REFRESH_LEASE_MS)
  })
})
