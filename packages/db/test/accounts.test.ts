// Account management (task M03) on real PostgreSQL: the credential vault (round trip, tampering, wrong AAD, wrong key, rotation, fail-closed), the OAuth
// attempt store (single use, expiry, binding), connecting, reconnecting, enabling, disconnecting, health writes and the refresh claim. Made-up keys only.
import { randomUUID } from 'node:crypto'
import { and, eq, sql } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import {
  AccountError, CredentialVault, Keyring, VaultError, claimRefresh, commitRefresh, connectAccount, consumeOAuthAttempt, createOAuthAttempt, disconnectAccount, failRefresh,
  getAccountSummary, listAccountSummaries, purgeExpiredOAuthAttempts, purgeOrphanCredentials, recordAccountHealth, removeCredentialIfUnreferenced, releaseRefresh, setAccountEnabled, loadAccountForAdapter,
  type CredentialSecrets,
} from '../src/index.ts'
import { auditLogs, marketplaceAccounts, marketplaceCredentials, marketplaceOauthStates } from '../src/schema/index.ts'
import { truncateAllPublicTables, truncateGraphileTables } from '../src/testing.ts'
import { newAccount, newListing, newProduct, newUser, newWorkspace, openDb, restoreSingleWorkspace } from './helpers.ts'

const { db, pool } = openDb()
const K1 = `k1:${'A'.repeat(43)}=`
const K2 = `k2:${'E'.repeat(43)}=`
const K3 = `k3:${'I'.repeat(43)}=`
const ring = (raw: string) => Keyring.fromEnv(raw)
const SECRETS: CredentialSecrets = { accessToken: 'tok-ACCESS-0123456789', refreshToken: 'tok-REFRESH-0123456789', accessExpiresAt: '2030-01-01T00:00:00.000Z', scopes: ['listings.write'] }
let ws: Awaited<ReturnType<typeof newWorkspace>>
let userId: string
let sessionId: string

beforeAll(() => restoreSingleWorkspace(pool))
afterAll(async () => {
  await restoreSingleWorkspace(pool)
  await pool.end()
})
beforeEach(async () => {
  await truncateAllPublicTables(pool)
  await truncateGraphileTables(pool)
  ws = await newWorkspace(db)
  userId = (await newUser(db)).id
  sessionId = randomUUID()
})

const scopeOf = (accountId: string) => ({ workspaceId: ws.id, accountId })
const code = async (p: Promise<unknown>) => {
  try {
    await p
  } catch (e) {
    return (e as VaultError).code ?? (e as Error).message
  }
  return 'no error'
}

describe('the key ring', () => {
  it('fails closed without a usable key and never echoes the value', () => {
    expect(Keyring.fromEnv(undefined).failure).toBe('vault_unconfigured')
    expect(Keyring.unconfigured().usable).toBe(false)
    const bad = ring('k1:short')
    expect(bad.failure).toBe('vault_key_invalid')
    expect(() => bad.seal(Buffer.from('x'), Buffer.from('y'))).toThrow(VaultError)
    try {
      bad.seal(Buffer.from('x'), Buffer.from('y'))
    } catch (e) {
      expect(String(e)).not.toContain('short')
      expect((e as VaultError).message).toBe('vault_key_invalid')
    }
  })
  it('seals with a fresh nonce every time and opens only with the same AAD and key', () => {
    const k = ring(K1)
    const a = k.seal(Buffer.from('aad'), Buffer.from('hello'))
    const b = k.seal(Buffer.from('aad'), Buffer.from('hello'))
    expect(a.sealed.equals(b.sealed)).toBe(false)
    expect(a.keyId).toBe('k1')
    expect(k.open('k1', Buffer.from('aad'), a.sealed).toString()).toBe('hello')
    expect(() => k.open('k1', Buffer.from('other'), a.sealed)).toThrow(/credential_unreadable/)
    expect(() => ring(K2).open('k1', Buffer.from('aad'), a.sealed)).toThrow(/vault_key_missing/)
    expect(() => ring(`k1:${'E'.repeat(43)}=`).open('k1', Buffer.from('aad'), a.sealed)).toThrow(/credential_unreadable/)
    for (const mutate of [(s: Buffer) => s.subarray(0, 20), (s: Buffer) => Buffer.concat([Buffer.from([2]), s.subarray(1)]), (s: Buffer) => { const c = Buffer.from(s); c[c.length - 1]! ^= 1; return c }]) {
      expect(() => k.open('k1', Buffer.from('aad'), mutate(a.sealed))).toThrow(/credential_unreadable/)
    }
  })
})

describe('the credential vault', () => {
  const accountId = randomUUID()
  it('round-trips a credential and stores no plaintext', async () => {
    const vault = new CredentialVault(db, ring(K1))
    await vault.put(scopeOf(accountId), 'cred:one', SECRETS)
    expect(await vault.get(scopeOf(accountId), 'cred:one')).toEqual(SECRETS)
    const { rows } = await pool.query('select * from marketplace_credentials')
    expect(rows).toHaveLength(1)
    const dump = JSON.stringify(rows[0]) + Buffer.from(rows[0].sealed).toString('latin1')
    for (const secret of ['tok-ACCESS', 'tok-REFRESH', 'listings.write']) expect(dump).not.toContain(secret)
    expect(rows[0].key_id).toBe('k1')
  })
  it('replaces under the same reference and reports has/remove', async () => {
    const vault = new CredentialVault(db, ring(K1))
    await vault.put(scopeOf(accountId), 'cred:one', SECRETS)
    await vault.put(scopeOf(accountId), 'cred:one', { ...SECRETS, accessToken: 'tok-NEW-0123456789' })
    expect((await vault.get(scopeOf(accountId), 'cred:one')).accessToken).toBe('tok-NEW-0123456789')
    expect(await vault.has(scopeOf(accountId), 'cred:one')).toBe(true)
    expect(await vault.remove(scopeOf(accountId), 'cred:one')).toBe(true)
    expect(await vault.remove(scopeOf(accountId), 'cred:one')).toBe(false)
    expect(await code(vault.get(scopeOf(accountId), 'cred:one'))).toBe('credential_not_found')
  })
  it('refuses a bad reference or shape before anything is stored', async () => {
    const vault = new CredentialVault(db, ring(K1))
    expect(await code(vault.put(scopeOf(accountId), 'has space', SECRETS))).toBe('credential_invalid')
    expect(await code(vault.put(scopeOf(accountId), 'ok', { ...SECRETS, accessToken: '' }))).toBe('credential_invalid')
    expect(await code(vault.put(scopeOf(accountId), 'ok', { ...SECRETS, extra: 1 } as never))).toBe('credential_invalid')
    expect((await pool.query('select count(*)::int n from marketplace_credentials')).rows[0].n).toBe(0)
  })
  it('a blob moved to another account, workspace or reference does not open (AAD binding)', async () => {
    const vault = new CredentialVault(db, ring(K1))
    await vault.put(scopeOf(accountId), 'cred:one', SECRETS)
    const other = randomUUID()
    await pool.query(`update marketplace_credentials set account_id = $1`, [other])
    expect(await code(vault.get(scopeOf(other), 'cred:one'))).toBe('credential_unreadable')
    await pool.query(`update marketplace_credentials set account_id = $1, ref = 'cred:two'`, [accountId])
    expect(await code(vault.get(scopeOf(accountId), 'cred:two'))).toBe('credential_unreadable')
    await pool.query(`update marketplace_credentials set ref = 'cred:one'`)
    expect(await vault.get(scopeOf(accountId), 'cred:one')).toEqual(SECRETS)
    expect(await code(vault.get({ workspaceId: randomUUID(), accountId }, 'cred:one'))).toBe('credential_not_found')
  })
  it('refuses a tampered blob, the wrong key and an unconfigured vault with fixed codes', async () => {
    await new CredentialVault(db, ring(K1)).put(scopeOf(accountId), 'cred:one', SECRETS)
    await pool.query(`update marketplace_credentials set sealed = set_byte(sealed, 20, get_byte(sealed, 20) # 1)`)
    expect(await code(new CredentialVault(db, ring(K1)).get(scopeOf(accountId), 'cred:one'))).toBe('credential_unreadable')
    await pool.query('truncate marketplace_credentials')
    await new CredentialVault(db, ring(K1)).put(scopeOf(accountId), 'cred:one', SECRETS)
    expect(await code(new CredentialVault(db, ring(K2)).get(scopeOf(accountId), 'cred:one'))).toBe('vault_key_missing')
    const closed = new CredentialVault(db, Keyring.unconfigured())
    expect(closed.configured).toBe(false)
    expect(await code(closed.get(scopeOf(accountId), 'cred:one'))).toBe('vault_unconfigured')
    expect(await code(closed.put(scopeOf(accountId), 'cred:x', SECRETS))).toBe('vault_unconfigured')
    expect(await closed.has(scopeOf(accountId), 'cred:one')).toBe(true)
    expect(await closed.forAccount(scopeOf(accountId)).read('cred:one')).toEqual({ ok: false, code: 'vault_unconfigured' })
    expect(await new CredentialVault(db, ring(K1)).forAccount(scopeOf(accountId)).read('missing')).toEqual({ ok: false, code: 'credential_not_found' })
  })
  it('rotates blobs under the current key, keeps what it cannot open and never deletes', async () => {
    const old = new CredentialVault(db, ring(K1))
    for (const ref of ['cred:a', 'cred:b']) await old.put(scopeOf(accountId), ref, SECRETS)
    const rotating = new CredentialVault(db, ring(`${K2},${K1}`))
    expect(await rotating.rotate(ws.id, 1)).toEqual({ rotated: 1, failed: 0, remaining: 1 })
    expect(await rotating.rotate(ws.id)).toEqual({ rotated: 1, failed: 0, remaining: 0 })
    expect((await pool.query('select distinct key_id from marketplace_credentials')).rows).toEqual([{ key_id: 'k2' }])
    expect(await rotating.get(scopeOf(accountId), 'cred:a')).toEqual(SECRETS)
    // after rotation the old key can be dropped from the ring
    expect(await new CredentialVault(db, ring(K2)).get(scopeOf(accountId), 'cred:b')).toEqual(SECRETS)
    // a blob under an unknown key is reported, not touched
    await old.put(scopeOf(accountId), 'cred:c', SECRETS)
    const lonely = new CredentialVault(db, ring(K3))
    expect(await lonely.rotate(ws.id)).toMatchObject({ rotated: 0, failed: 3 })
    expect((await pool.query(`select count(*)::int n from marketplace_credentials`)).rows[0].n).toBe(3)
    expect(await code(new CredentialVault(db, Keyring.unconfigured()).rotate(ws.id))).toBe('vault_unconfigured')
  })
  it('rotation does not overwrite a concurrent writer (row lock, key re-checked)', async () => {
    const old = new CredentialVault(db, ring(K1))
    await old.put(scopeOf(accountId), 'cred:a', SECRETS)
    const next = new CredentialVault(db, ring(`${K2},${K1}`))
    await Promise.all([next.rotate(ws.id), next.put(scopeOf(accountId), 'cred:a', { ...SECRETS, accessToken: 'tok-WRITER-0123456789' })])
    expect((await next.get(scopeOf(accountId), 'cred:a')).accessToken).toMatch(/tok-(WRITER|ACCESS)/)
    expect((await pool.query('select key_id from marketplace_credentials')).rows[0].key_id).toBe('k2')
  })
  it('the credential tables have no plaintext column (only key id and sealed bytes)', async () => {
    const rows = (await pool.query(`select column_name from information_schema.columns where table_name = 'marketplace_credentials' order by 1`)).rows.map((r) => r.column_name)
    expect(rows).toEqual(['account_id', 'created_at', 'id', 'key_id', 'ref', 'sealed', 'updated_at', 'workspace_id'])
    const states = (await pool.query(`select column_name from information_schema.columns where table_name = 'marketplace_oauth_states' order by 1`)).rows.map((r) => r.column_name)
    expect(states.filter((n) => /verifier|token|secret/.test(n))).toEqual(['sealed_verifier'])
  })
})

describe('OAuth attempts', () => {
  const keyring = ring(K1)
  const STATE = 'state-' + 'x'.repeat(30)
  const VERIFIER = 'v'.repeat(50)
  const start = (over: Partial<Parameters<typeof createOAuthAttempt>[2]> = {}) =>
    createOAuthAttempt(db, keyring, {
      workspaceId: ws.id, userId, sessionId, providerKey: 'mock', environment: 'mock', region: 'EU', label: null, reconnectAccountId: null, redirectUri: 'https://app.example.test/api/oauth/callback',
      state: STATE, verifier: VERIFIER, now: new Date(), ...over,
    })
  const consume = (over: Partial<Parameters<typeof consumeOAuthAttempt>[2]> = {}) => consumeOAuthAttempt(db, keyring, { workspaceId: ws.id, userId, sessionId, state: STATE, now: new Date(), ...over })

  it('stores only the hash of the state and the sealed verifier, and returns the verifier once', async () => {
    const { accountId } = await start()
    const { rows } = await pool.query('select * from marketplace_oauth_states')
    const dump = JSON.stringify(rows[0]) + Buffer.from(rows[0].sealed_verifier).toString('latin1')
    expect(dump).not.toContain(STATE)
    expect(dump).not.toContain(VERIFIER)
    expect(rows[0].state_hash).toMatch(/^[0-9a-f]{64}$/)
    const r = await consume()
    expect(r).toMatchObject({ ok: true, attempt: { verifier: VERIFIER, accountId, providerKey: 'mock', environment: 'mock', reconnect: false, region: 'EU' } })
  })
  it('blanks the sealed verifier when the attempt is consumed (the row stays so a replay is state_used)', async () => {
    await start()
    expect((await pool.query('select length(sealed_verifier)::int n from marketplace_oauth_states')).rows[0].n).toBeGreaterThan(0)
    expect((await consume()).ok).toBe(true)
    const { rows } = await pool.query('select length(sealed_verifier)::int n, consumed_at from marketplace_oauth_states')
    expect(rows[0].n).toBe(0)
    expect(rows[0].consumed_at).not.toBeNull()
    expect(await consume()).toEqual({ ok: false, code: 'state_used' })
  })
  it('is single use, also under concurrency', async () => {
    await start()
    const results = await Promise.all([consume(), consume(), consume()])
    expect(results.filter((r) => r.ok)).toHaveLength(1)
    expect(results.filter((r) => !r.ok).map((r) => (r as { code: string }).code).sort()).toEqual(['state_used', 'state_used'])
    expect(await consume()).toEqual({ ok: false, code: 'state_used' })
  })
  it('expires after ten minutes', async () => {
    await start()
    expect(await consume({ now: new Date(Date.now() + 10 * 60_000 + 1000) })).toEqual({ ok: false, code: 'state_expired' })
  })
  it('is bound to workspace, user and session and gives no oracle', async () => {
    await start()
    expect(await consume({ sessionId: randomUUID() })).toEqual({ ok: false, code: 'state_invalid' })
    expect(await consume({ userId: randomUUID() })).toEqual({ ok: false, code: 'state_invalid' })
    expect(await consume({ workspaceId: randomUUID() })).toEqual({ ok: false, code: 'state_invalid' })
    expect(await consume({ state: 'unknown-' + 'y'.repeat(30) })).toEqual({ ok: false, code: 'state_invalid' })
    expect(await consume({ state: 'short' })).toEqual({ ok: false, code: 'state_invalid' })
    expect(await consume({ state: 'z'.repeat(201) })).toEqual({ ok: false, code: 'state_invalid' })
    // the foreign attempts did not burn it
    expect((await consume()).ok).toBe(true)
  })
  it('a state whose verifier no longer opens is invalid (key lost)', async () => {
    await start()
    expect(await consumeOAuthAttempt(db, ring(K2), { workspaceId: ws.id, userId, sessionId, state: STATE, now: new Date() })).toEqual({ ok: false, code: 'state_invalid' })
  })
  it('refuses to start without a key and purges attempts that expired long ago', async () => {
    await expect(createOAuthAttempt(db, Keyring.unconfigured(), { workspaceId: ws.id, userId, sessionId, providerKey: 'mock', environment: 'mock', region: null, label: null, reconnectAccountId: null, redirectUri: 'https://a.test/cb', state: STATE, verifier: VERIFIER, now: new Date() })).rejects.toThrow(/vault_unconfigured/)
    await start()
    await start({ state: 'second-' + 'q'.repeat(30), now: new Date(Date.now() + 3 * 3_600_000) })
    expect((await pool.query('select count(*)::int n from marketplace_oauth_states')).rows[0].n).toBe(1)
    expect(await purgeExpiredOAuthAttempts(db, new Date(Date.now() + 10 * 3_600_000))).toBe(1)
  })
})

describe('connecting, enabling and disconnecting', () => {
  const vault = () => new CredentialVault(db, ring(K1))
  const attemptOf = (over: Record<string, unknown> = {}) => ({ accountId: randomUUID(), reconnect: false, providerKey: 'mock', environment: 'mock' as const, region: 'EU', label: null, ...over })
  const grantOf = (over: Record<string, unknown> = {}) => ({ credentialRef: 'mock-vault:ext-1:v1', externalAccountId: 'ext-1', region: 'EU', grantedScopes: ['listings.write', 'orders.read'], accessExpiresAt: new Date('2030-01-01T00:00:00Z'), ...over })
  const connect = async (over: { attempt?: Record<string, unknown>; grant?: Record<string, unknown>; health?: 'healthy' | null } = {}) => {
    const attempt = attemptOf(over.attempt)
    const grant = grantOf(over.grant)
    await vault().put(scopeOf(attempt.accountId), grant.credentialRef, SECRETS)
    return connectAccount(db, {
      workspaceId: ws.id, actor: { type: 'user', userId }, attempt, grant, manifest: { key: 'mock', operations: ['auth.health'] }, displayName: 'Mock marketplace (mock)',
      health: over.health === null ? null : { status: 'healthy', reason: null, checkedAt: new Date('2029-01-01T00:00:00Z') }, now: new Date('2029-01-01T00:00:00Z'),
    })
  }

  it('creates a DISABLED account with the manifest copy, scopes, health and an audit event, and exposes no reference', async () => {
    const a = await connect()
    expect(a).toMatchObject({ providerKey: 'mock', environment: 'mock', enabled: false, health: 'healthy', hasCredential: true, version: 1, listingCount: 0, remoteListingCount: 0 })
    expect(a.capabilities).toEqual({ key: 'mock', operations: ['auth.health'] })
    expect(a.grantedScopes).toEqual(['listings.write', 'orders.read'])
    expect(a.lastSyncAt?.toISOString()).toBe('2029-01-01T00:00:00.000Z')
    expect(Object.keys(a)).not.toContain('credentialRef')
    expect(JSON.stringify(a)).not.toContain('mock-vault')
    const audit = await db.select().from(auditLogs).where(eq(auditLogs.action, 'account.connected'))
    expect(audit).toHaveLength(1)
    expect(JSON.stringify(audit[0]!.change)).not.toMatch(/mock-vault|tok-|ext-1/)
    expect((await listAccountSummaries(db, ws.id)).map((x) => x.id)).toEqual([a.id])
    expect(await getAccountSummary(db, randomUUID(), a.id)).toBeNull()
    expect(await loadAccountForAdapter(db, ws.id, a.id)).toMatchObject({ credentialRef: 'mock-vault:ext-1:v1', grantedScopes: ['listings.write', 'orders.read'] })
  })
  it('keeps health unknown when no check could be made and does not move last_sync_at', async () => {
    const a = await connect({ health: null })
    expect(a).toMatchObject({ health: 'unknown', lastSyncAt: null, healthCheckedAt: null })
  })
  it('refuses a second connection of the same provider account and environment', async () => {
    await connect()
    await expect(connect({ grant: { credentialRef: 'mock-vault:ext-1:v2' } })).rejects.toMatchObject({ code: 'account_exists' })
    // the second grant is the same external account in another environment: allowed
    await expect(connect({ attempt: { environment: 'sandbox' }, grant: { credentialRef: 'mock-vault:ext-1:v3' } })).resolves.toMatchObject({ environment: 'sandbox' })
  })
  it('reconnects the same account, keeps enabled and the label, replaces the credential and checks the identity', async () => {
    const first = await connect()
    const on = await setAccountEnabled(db, { workspaceId: ws.id, userId, accountId: first.id, enabled: true, expectedVersion: first.version })
    expect(on.ok).toBe(true)
    await vault().put(scopeOf(first.id), 'mock-vault:ext-1:v2', { ...SECRETS, accessToken: 'tok-RECONNECT-0123' })
    const again = await connectAccount(db, {
      workspaceId: ws.id, actor: { type: 'user', userId }, attempt: attemptOf({ accountId: first.id, reconnect: true }), grant: grantOf({ credentialRef: 'mock-vault:ext-1:v2' }),
      manifest: { key: 'mock', operations: ['auth.health', 'listing.get'] }, displayName: 'ignored', health: { status: 'degraded', reason: 'scope_missing', checkedAt: new Date() }, now: new Date(),
    })
    expect(again).toMatchObject({ id: first.id, enabled: true, displayName: 'Mock marketplace (mock)', health: 'degraded', healthReason: 'scope_missing', version: 3 })
    expect(await vault().has(scopeOf(first.id), 'mock-vault:ext-1:v1')).toBe(false)
    expect((await vault().get(scopeOf(first.id), 'mock-vault:ext-1:v2')).accessToken).toBe('tok-RECONNECT-0123')
    await expect(connectAccount(db, {
      workspaceId: ws.id, actor: { type: 'user', userId }, attempt: attemptOf({ accountId: first.id, reconnect: true }), grant: grantOf({ externalAccountId: 'someone-else' }),
      manifest: {}, displayName: 'x', health: null, now: new Date(),
    })).rejects.toMatchObject({ code: 'account_mismatch' })
    await expect(connectAccount(db, {
      workspaceId: ws.id, actor: { type: 'user', userId }, attempt: attemptOf({ accountId: randomUUID(), reconnect: true }), grant: grantOf(), manifest: {}, displayName: 'x', health: null, now: new Date(),
    })).rejects.toBeInstanceOf(AccountError)
  })
  it('enables and disables with a version check and an audit event; refuses to enable what cannot work', async () => {
    const a = await connect()
    const stale = await setAccountEnabled(db, { workspaceId: ws.id, userId, accountId: a.id, enabled: true, expectedVersion: 99 })
    expect(stale).toMatchObject({ ok: false, code: 'version_conflict', latest: { id: a.id, version: 1 } })
    const on = await setAccountEnabled(db, { workspaceId: ws.id, userId, accountId: a.id, enabled: true, expectedVersion: 1 })
    expect(on).toMatchObject({ ok: true, account: { enabled: true, version: 2 } })
    const same = await setAccountEnabled(db, { workspaceId: ws.id, userId, accountId: a.id, enabled: true, expectedVersion: 2 })
    expect(same).toMatchObject({ ok: true, account: { version: 2 } })
    expect((await db.select().from(auditLogs).where(eq(auditLogs.action, 'account.enabled'))).length).toBe(1)
    await recordAccountHealth(db, { workspaceId: ws.id, accountId: a.id, credentialRef: 'mock-vault:ext-1:v1', status: 'reauth_required', reason: 'token_expired', checkedAt: new Date() })
    await setAccountEnabled(db, { workspaceId: ws.id, userId, accountId: a.id, enabled: false, expectedVersion: 2 })
    expect(await setAccountEnabled(db, { workspaceId: ws.id, userId, accountId: a.id, enabled: true, expectedVersion: 3 })).toEqual({ ok: false, code: 'account_reauth_required' })
    await expect(setAccountEnabled(db, { workspaceId: ws.id, userId, accountId: randomUUID(), enabled: true, expectedVersion: 1 })).rejects.toMatchObject({ code: 'not_found' })
    await expect(setAccountEnabled(db, { workspaceId: randomUUID(), userId, accountId: a.id, enabled: true, expectedVersion: 1 })).rejects.toMatchObject({ code: 'not_found' })
  })
  it('disconnect deletes the credential and disables the account but leaves every listing alone, and records the acknowledgement', async () => {
    const a = await connect()
    await setAccountEnabled(db, { workspaceId: ws.id, userId, accountId: a.id, enabled: true, expectedVersion: 1 })
    const product = await newProduct(db, ws.id)
    const listing = await newListing(db, ws.id, product.id, a.id, { externalListingId: 'LG-1', observedState: 'active', desiredState: 'active' })
    await expect(disconnectAccount(db, { workspaceId: ws.id, userId, accountId: a.id, expectedVersion: 2, acknowledged: false as never })).rejects.toMatchObject({ code: 'invalid_input' })
    expect(await disconnectAccount(db, { workspaceId: ws.id, userId, accountId: a.id, expectedVersion: 1, acknowledged: true })).toMatchObject({ ok: false, code: 'version_conflict' })
    // a pending reconnect attempt for this account, and one for another account
    const keyring = ring(K1)
    const mk = (state: string, reconnectAccountId: string | null) => createOAuthAttempt(db, keyring, { workspaceId: ws.id, userId, sessionId: randomUUID(), providerKey: 'mock', environment: 'mock', region: null, label: null, reconnectAccountId, redirectUri: 'https://a.test/cb', state, verifier: 'v'.repeat(43), now: new Date() })
    await mk('pending-for-this-account-' + 'a'.repeat(20), a.id)
    await mk('pending-for-another-one-' + 'b'.repeat(20), null)
    const done = await disconnectAccount(db, { workspaceId: ws.id, userId, accountId: a.id, expectedVersion: 2, acknowledged: true })
    expect((await pool.query('select account_id from marketplace_oauth_states')).rows.map((r) => r.account_id)).not.toContain(a.id)
    expect((await pool.query('select count(*)::int n from marketplace_oauth_states')).rows[0].n).toBe(1)
    expect(done).toMatchObject({ ok: true, account: { enabled: false, hasCredential: false, health: 'unknown', healthReason: 'disconnected', grantedScopes: [], remoteListingCount: 1, listingCount: 1, version: 3 } })
    expect((await pool.query('select count(*)::int n from marketplace_credentials')).rows[0].n).toBe(0)
    const [row] = await pool.query('select desired_state, observed_state, external_listing_id from listings where id = $1', [listing.id]).then((r) => r.rows)
    expect(row).toEqual({ desired_state: 'active', observed_state: 'active', external_listing_id: 'LG-1' })
    const audit = await db.select().from(auditLogs).where(eq(auditLogs.action, 'account.disconnected'))
    expect(audit[0]!.change).toMatchObject({ acknowledgedRemoteListingsRemain: true, remoteListingsRemaining: 1 })
    // repeating changes nothing and does not enable
    expect(await disconnectAccount(db, { workspaceId: ws.id, userId, accountId: a.id, expectedVersion: 3, acknowledged: true })).toMatchObject({ ok: true, account: { version: 3 } })
    expect((await db.select().from(auditLogs).where(eq(auditLogs.action, 'account.disconnected'))).length).toBe(1)
    expect(await setAccountEnabled(db, { workspaceId: ws.id, userId, accountId: a.id, enabled: true, expectedVersion: 3 })).toEqual({ ok: false, code: 'account_disconnected' })
  })
})

describe('health writes', () => {
  it('stores status, reason and times, moves last_sync_at only on success, audits changes only, never bumps the version', async () => {
    const a = await newAccount(db, ws.id, { credentialRef: 'r1', enabled: true })
    const t1 = new Date('2031-01-01T00:00:00Z')
    expect(await recordAccountHealth(db, { workspaceId: ws.id, accountId: a.id, credentialRef: 'r1', status: 'healthy', reason: null, checkedAt: t1, accessExpiresAt: new Date('2031-02-01T00:00:00Z') })).toEqual({ recorded: true, changed: true, code: 'recorded' })
    expect(await recordAccountHealth(db, { workspaceId: ws.id, accountId: a.id, credentialRef: 'r1', status: 'healthy', reason: null, checkedAt: new Date('2031-01-02T00:00:00Z') })).toEqual({ recorded: true, changed: false, code: 'recorded' })
    const t3 = new Date('2031-01-03T00:00:00Z')
    expect(await recordAccountHealth(db, { workspaceId: ws.id, accountId: a.id, credentialRef: 'r1', status: 'failing', reason: 'unavailable', checkedAt: t3 })).toEqual({ recorded: true, changed: true, code: 'recorded' })
    const row = (await getAccountSummary(db, ws.id, a.id))!
    expect(row).toMatchObject({ health: 'failing', healthReason: 'unavailable', version: 1 })
    expect(row.healthCheckedAt?.toISOString()).toBe(t3.toISOString())
    expect(row.lastSyncAt?.toISOString()).toBe('2031-01-02T00:00:00.000Z')
    expect(row.accessExpiresAt?.toISOString()).toBe('2031-02-01T00:00:00.000Z')
    expect((await db.select().from(auditLogs).where(eq(auditLogs.action, 'account.health_changed'))).length).toBe(2)
  })
  it('leaves a disconnected or foreign account alone and rejects a malformed reason in the database', async () => {
    const a = await newAccount(db, ws.id)
    expect(await recordAccountHealth(db, { workspaceId: ws.id, accountId: a.id, credentialRef: 'r', status: 'healthy', reason: null, checkedAt: new Date() })).toEqual({ recorded: false, changed: false, code: 'disconnected' })
    expect(await recordAccountHealth(db, { workspaceId: randomUUID(), accountId: a.id, credentialRef: 'r', status: 'healthy', reason: null, checkedAt: new Date() })).toEqual({ recorded: false, changed: false, code: 'disconnected' })
    await pool.query(`update marketplace_accounts set credential_ref = 'r' where id = $1`, [a.id])
    await expect(recordAccountHealth(db, { workspaceId: ws.id, accountId: a.id, credentialRef: 'r', status: 'healthy', reason: 'Bad Reason!', checkedAt: new Date() })).rejects.toThrow()
  })
})

describe('health writes are fenced on the credential reference', () => {
  it('a check that ran against the old credential changes nothing once the account points elsewhere (status, expiry, check time)', async () => {
    const a = await newAccount(db, ws.id, { credentialRef: 'old-ref', enabled: true })
    await pool.query(`update marketplace_accounts set credential_ref = 'new-ref', health = 'unknown', access_expires_at = '2040-01-01T00:00:00Z' where id = $1`, [a.id])
    const stale = await recordAccountHealth(db, {
      workspaceId: ws.id, accountId: a.id, credentialRef: 'old-ref', status: 'reauth_required', reason: 'token_expired', checkedAt: new Date('2031-01-01T00:00:00Z'), accessExpiresAt: new Date('2020-01-01T00:00:00Z'),
    })
    expect(stale).toEqual({ recorded: false, changed: false, code: 'superseded' })
    const row = (await getAccountSummary(db, ws.id, a.id))!
    expect(row).toMatchObject({ health: 'unknown', healthReason: null, healthCheckedAt: null })
    expect(row.accessExpiresAt?.toISOString()).toBe('2040-01-01T00:00:00.000Z')
    expect(await db.select().from(auditLogs).where(eq(auditLogs.action, 'account.health_changed'))).toHaveLength(0)
    expect(await recordAccountHealth(db, { workspaceId: ws.id, accountId: a.id, credentialRef: 'new-ref', status: 'healthy', reason: null, checkedAt: new Date('2031-01-02T00:00:00Z') })).toMatchObject({ recorded: true, code: 'recorded' })
  })
})

describe('the refresh claim', () => {
  const T0 = new Date('2032-01-01T00:00:00Z')
  const LEASE = 60_000
  const seed = () => newAccount(db, ws.id, { credentialRef: 'old', enabled: true, health: 'reauth_required' })
  it('lets exactly one refresher in at a time (also concurrently) and returns the reference to refresh', async () => {
    const a = await seed()
    const claims = await Promise.all([1, 2, 3, 4].map(() => claimRefresh(db, { workspaceId: ws.id, accountId: a.id, now: T0, leaseMs: LEASE })))
    expect(claims.filter(Boolean)).toHaveLength(1)
    expect(claims.find(Boolean)).toMatchObject({ credentialRef: 'old' })
    expect(claims.find(Boolean)).toHaveProperty('accessExpiresAt', null)
    expect(await claimRefresh(db, { workspaceId: ws.id, accountId: a.id, now: new Date(T0.getTime() + LEASE - 1), leaseMs: LEASE })).toBeNull()
  })
  it('an expired lease is taken over, and the old holder can commit nothing', async () => {
    const a = await seed()
    const first = (await claimRefresh(db, { workspaceId: ws.id, accountId: a.id, now: T0, leaseMs: LEASE }))!
    const second = (await claimRefresh(db, { workspaceId: ws.id, accountId: a.id, now: new Date(T0.getTime() + LEASE), leaseMs: LEASE }))!
    expect(second.claim).not.toBe(first.claim)
    expect(await commitRefresh(db, { workspaceId: ws.id, accountId: a.id, claim: first.claim, newRef: 'stale', grantedScopes: [], accessExpiresAt: null, now: T0 })).toBe(false)
    expect(await failRefresh(db, { workspaceId: ws.id, accountId: a.id, claim: first.claim, reauth: true, reason: 'x', now: T0 })).toBe(false)
    expect(await commitRefresh(db, { workspaceId: ws.id, accountId: a.id, claim: second.claim, newRef: 'new', grantedScopes: ['s'], accessExpiresAt: new Date('2033-01-01T00:00:00Z'), now: T0 })).toBe(true)
    const row = await loadAccountForAdapter(db, ws.id, a.id)
    expect(row).toMatchObject({ credentialRef: 'new', grantedScopes: ['s'], health: 'unknown' })
  })
  it('commit swaps the reference and deletes the replaced blob in one step', async () => {
    const a = await seed()
    const vault = new CredentialVault(db, ring(K1))
    await vault.put(scopeOf(a.id), 'old', SECRETS)
    await vault.put(scopeOf(a.id), 'new', { ...SECRETS, accessToken: 'tok-ROTATED-0123456789' })
    const c = (await claimRefresh(db, { workspaceId: ws.id, accountId: a.id, now: T0, leaseMs: LEASE }))!
    expect(await commitRefresh(db, { workspaceId: ws.id, accountId: a.id, claim: c.claim, newRef: 'new', grantedScopes: [], accessExpiresAt: null, now: T0 })).toBe(true)
    expect(await vault.has(scopeOf(a.id), 'old')).toBe(false)
    expect((await vault.get(scopeOf(a.id), 'new')).accessToken).toBe('tok-ROTATED-0123456789')
    // the claim is free again
    expect(await claimRefresh(db, { workspaceId: ws.id, accountId: a.id, now: T0, leaseMs: LEASE })).not.toBeNull()
  })
  it('a failed refresh marks reauth_required once (audited) and releases the claim; a transient one only releases it', async () => {
    const a = await newAccount(db, ws.id, { credentialRef: 'old', enabled: true, health: 'healthy' })
    const c1 = (await claimRefresh(db, { workspaceId: ws.id, accountId: a.id, now: T0, leaseMs: LEASE }))!
    expect(await failRefresh(db, { workspaceId: ws.id, accountId: a.id, claim: c1.claim, reauth: false, reason: 'unavailable', now: T0 })).toBe(true)
    expect((await getAccountSummary(db, ws.id, a.id))!.health).toBe('healthy')
    const c2 = (await claimRefresh(db, { workspaceId: ws.id, accountId: a.id, now: T0, leaseMs: LEASE }))!
    expect(await failRefresh(db, { workspaceId: ws.id, accountId: a.id, claim: c2.claim, reauth: true, reason: 'refresh_refused', now: T0 })).toBe(true)
    expect((await getAccountSummary(db, ws.id, a.id))).toMatchObject({ health: 'reauth_required', healthReason: 'refresh_refused', version: 1 })
    const c3 = (await claimRefresh(db, { workspaceId: ws.id, accountId: a.id, now: T0, leaseMs: LEASE }))!
    await failRefresh(db, { workspaceId: ws.id, accountId: a.id, claim: c3.claim, reauth: true, reason: 'refresh_refused', now: T0 })
    expect((await db.select().from(auditLogs).where(eq(auditLogs.action, 'account.health_changed'))).length).toBe(1)
  })
  it('refuses accounts without a credential or of another workspace, and release only frees the holder', async () => {
    const bare = await newAccount(db, ws.id)
    expect(await claimRefresh(db, { workspaceId: ws.id, accountId: bare.id, now: T0, leaseMs: LEASE })).toBeNull()
    const a = await seed()
    expect(await claimRefresh(db, { workspaceId: randomUUID(), accountId: a.id, now: T0, leaseMs: LEASE })).toBeNull()
    const c = (await claimRefresh(db, { workspaceId: ws.id, accountId: a.id, now: T0, leaseMs: LEASE }))!
    await releaseRefresh(db, { workspaceId: ws.id, accountId: a.id, claim: randomUUID() })
    expect(await claimRefresh(db, { workspaceId: ws.id, accountId: a.id, now: T0, leaseMs: LEASE })).toBeNull()
    await releaseRefresh(db, { workspaceId: ws.id, accountId: a.id, claim: c.claim })
    expect(await claimRefresh(db, { workspaceId: ws.id, accountId: a.id, now: T0, leaseMs: LEASE })).not.toBeNull()
  })
  it('the database keeps claim and claim time together', async () => {
    const a = await seed()
    await expect(pool.query(`update marketplace_accounts set refresh_claim = gen_random_uuid() where id = $1`, [a.id])).rejects.toMatchObject({ constraint: 'marketplace_accounts_refresh_claim_pair' })
  })
})

describe('orphans', () => {
  it('purges unreferenced blobs older than the cut-off and never the live one', async () => {
    const a = await newAccount(db, ws.id, { credentialRef: 'live' })
    const vault = new CredentialVault(db, ring(K1))
    await vault.put(scopeOf(a.id), 'live', SECRETS)
    await vault.put(scopeOf(a.id), 'superseded', SECRETS)
    await vault.put(scopeOf(randomUUID()), 'abandoned', SECRETS)
    expect(await purgeOrphanCredentials(db, new Date(Date.now() - 3_600_000))).toBe(0)
    expect(await purgeOrphanCredentials(db, new Date(Date.now() + 1000))).toBe(2)
    const left = await db.select({ ref: marketplaceCredentials.ref }).from(marketplaceCredentials)
    expect(left).toEqual([{ ref: 'live' }])
    void and; void sql; void marketplaceAccounts; void marketplaceOauthStates
  })
  it('a reference that is written again is as young as its latest write, so it is not purged between put and connect', async () => {
    const vault = new CredentialVault(db, ring(K1))
    const accountId = randomUUID()
    await vault.put(scopeOf(accountId), 'reused', SECRETS)
    // the table has an updated_at trigger: switch it off to backdate the row
    await pool.query('alter table marketplace_credentials disable trigger marketplace_credentials_set_updated_at')
    await pool.query(`update marketplace_credentials set created_at = now() - interval '5 hours', updated_at = now() - interval '5 hours'`)
    await pool.query('alter table marketplace_credentials enable trigger marketplace_credentials_set_updated_at')
    await vault.put(scopeOf(accountId), 'reused', { ...SECRETS, accessToken: 'tok-AGAIN-0123456789' })
    expect(await purgeOrphanCredentials(db, new Date(Date.now() - 3_600_000))).toBe(0)
    expect(await vault.has(scopeOf(accountId), 'reused')).toBe(true)
  })
  it('removes one blob only while no account points at it', async () => {
    const a = await newAccount(db, ws.id, { credentialRef: 'live' })
    const vault = new CredentialVault(db, ring(K1))
    await vault.put(scopeOf(a.id), 'live', SECRETS)
    await vault.put(scopeOf(a.id), 'other', SECRETS)
    expect(await removeCredentialIfUnreferenced(db, scopeOf(a.id), 'live')).toBe(false)
    expect(await removeCredentialIfUnreferenced(db, scopeOf(a.id), 'other')).toBe(true)
    expect(await removeCredentialIfUnreferenced(db, { workspaceId: ws.id, accountId: randomUUID() }, 'live')).toBe(false)
    expect(await vault.has(scopeOf(a.id), 'live')).toBe(true)
  })
})
