// Account upkeep in the worker (task M03) on real PostgreSQL as the app role: token refresh (one refresher, rotation, refusal, outage), connection
// health, the real adapter resolver (vault-backed, refresh-on-auth_expired, no loops) and the maintenance task. The M02 MOCK provider, a manual clock, fake keys.
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { after, before, beforeEach, describe, test } from 'node:test'
import { CredentialVault, Keyring, claimRefresh, connectAccount, disconnectAccount, type Db } from '@marketplace/db'
import { callOperation, type AccountContext } from '@marketplace/integrations'
import { createManualClock, createMockProvider, type MockProvider } from '@marketplace/integrations/mock'
import { createProviderCatalog, type ProviderCatalog } from '@marketplace/integrations/providers'
import { ConfigError, readCredentialKeys, readSettings } from '../src/config.ts'
import { checkAccountHealthNow } from '../src/accounts/health.ts'
import { refreshAccountCredential } from '../src/accounts/refresh.ts'
import { createAccountAdapterResolver } from '../src/accounts/resolver.ts'
import type { AccountRuntime } from '../src/accounts/runtime.ts'
import { accountCheckHealth, accountMaintenance, accountRefreshCredential, ensureMaintenanceScheduled } from '../src/tasks/accounts.ts'
import type { WorkerServices } from '../src/media/services.ts'
import { FakeTelegramFileClient } from '../src/telegram/fake-file-client.ts'
import { makeContext } from '../test-support/media.ts'
import { openPools, prepare, skipDb, type Handles } from '../test-support/helpers.ts'

const K1 = `k1:${'A'.repeat(43)}=`
const K2 = `k2:${'E'.repeat(43)}=`
let h: Handles
let workspaceId: string
let userId: string
let mock: MockProvider
let clock: ReturnType<typeof createManualClock>
let catalog: ProviderCatalog
let vault: CredentialVault
let rt: AccountRuntime
const db = (): Db => h.appDb

before(async () => {
  if (skipDb) return
  await prepare()
  h = openPools()
})
after(async () => {
  await h?.close()
})
beforeEach(async () => {
  if (skipDb) return
  await h.reset()
  await h.owner.query('create unique index if not exists workspaces_single on workspaces ((true))')
  workspaceId = (await h.owner.query(`insert into workspaces (name) values ('accounts test') returning id`)).rows[0].id as string
  userId = (await h.owner.query(`insert into "user" (name, email) values ('Owner', 'owner-${randomUUID().slice(0, 8)}@example.test') returning id`)).rows[0].id as string
  clock = createManualClock()
  mock = createMockProvider({ clock })
  catalog = createProviderCatalog({ mock })
  vault = new CredentialVault(h.appDb, Keyring.fromEnv(K1))
  rt = { db: h.appDb, vault, catalog, now: () => mock.clock.now() }
})

/** Connects a mock account the way the callback does: the adapter stores the credential in the vault, then the account row is written. */
async function connected(over: { enabled?: boolean } = {}) {
  const accountId = randomUUID()
  const scope = { providerKey: 'mock', externalAccountId: `new-${accountId}`, region: 'EU', environment: 'mock' as const, credentialRef: null, grantedScopes: [] }
  const adapter = catalog.get('mock')!.create(vault.forAccount({ workspaceId, accountId }))
  const grant = await callOperation(adapter, 'auth.complete', { accountId, scope, now: () => mock.clock.now() }, { code: `mock-code-${(codes += 1)}`, state: 'S'.repeat(32), redirectUri: 'https://app.example.test/api/oauth/callback', codeVerifier: 'V'.repeat(43) })
  assert.ok(grant.ok)
  const now = mock.clock.now()
  await connectAccount(h.appDb, {
    workspaceId, actor: { type: 'user', userId }, attempt: { accountId, reconnect: false, providerKey: 'mock', environment: 'mock', region: 'EU', label: null },
    grant: { credentialRef: grant.value.credentialRef, externalAccountId: grant.value.externalAccountId, region: grant.value.region, grantedScopes: grant.value.grantedScopes, accessExpiresAt: new Date(grant.value.accessExpiresAt!) },
    manifest: JSON.parse(JSON.stringify(mock.manifest)), displayName: 'Mock', health: { status: 'healthy', reason: null, checkedAt: now }, now,
  })
  if (over.enabled !== false) await h.owner.query('update marketplace_accounts set enabled = true where id = $1', [accountId])
  return { accountId, ref: grant.value.credentialRef as string }
}
const rowOf = async (id: string) => (await h.owner.query('select * from marketplace_accounts where id = $1', [id])).rows[0]
const blobs = async () => (await h.owner.query('select ref from marketplace_credentials order by ref')).rows.map((r) => r.ref as string)
const svc = (extra: Partial<WorkerServices> = {}): WorkerServices => ({ storage: null, sweepTmp: null, telegramFiles: new FakeTelegramFileClient(), derive: async () => { throw new Error('not used') }, accounts: rt, ...extra })
const MIN = 60_000
let codes = 0

describe('config', { skip: skipDb }, () => {
  test('MARKETPLACE_CREDENTIAL_KEYS: unset means no vault, a malformed value stops the worker without echoing it', () => {
    assert.equal(readCredentialKeys({}), undefined)
    assert.equal(readCredentialKeys({ MARKETPLACE_CREDENTIAL_KEYS: '  ' }), undefined)
    assert.equal(readCredentialKeys({ MARKETPLACE_CREDENTIAL_KEYS: K1 }), K1)
    for (const bad of ['k1:short', 'nonsense-value-123', `${K1},${K1}`]) {
      assert.throws(() => readSettings({ DATABASE_URL: 'postgres://x:y@h/z', MARKETPLACE_CREDENTIAL_KEYS: bad }), (e: unknown) => e instanceof ConfigError && !e.message.includes(bad) && /MARKETPLACE_CREDENTIAL_KEYS/.test(e.message))
    }
  })
})

describe('refresh', { skip: skipDb }, () => {
  test('a fresh token is left alone; one near expiry is refreshed: new reference, new expiry, the replaced credential deleted, health reset', async () => {
    const { accountId, ref } = await connected()
    assert.equal(await refreshAccountCredential(rt, { workspaceId, accountId, force: false }), 'not_needed')
    assert.equal(mock.scenarios.callCount('auth.refresh'), 0)
    clock.advance(56 * MIN)
    assert.equal(await refreshAccountCredential(rt, { workspaceId, accountId, force: false }), 'refreshed')
    const row = await rowOf(accountId)
    assert.notEqual(row.credential_ref, ref)
    assert.equal(row.refresh_claim, null)
    assert.ok(new Date(row.access_expires_at).getTime() > mock.clock.now().getTime() + 50 * MIN)
    assert.deepEqual(await blobs(), [row.credential_ref])
    const secrets = await vault.get({ workspaceId, accountId }, row.credential_ref)
    assert.equal(secrets.refreshToken, `mock-refresh:${row.credential_ref}`)
    assert.notEqual(secrets.refreshToken, `mock-refresh:${ref}`)
  })
  test('a forced refresh runs even when the token is fresh', async () => {
    const { accountId } = await connected()
    assert.equal(await refreshAccountCredential(rt, { workspaceId, accountId, force: true }), 'refreshed')
    assert.equal(mock.scenarios.callCount('auth.refresh'), 1)
  })
  test('only one refresher at a time: the second sees the claim and does not call the provider', async () => {
    const { accountId } = await connected()
    const held = await claimRefresh(h.appDb, { workspaceId, accountId, now: mock.clock.now(), leaseMs: 60_000 })
    assert.ok(held)
    assert.equal(await refreshAccountCredential(rt, { workspaceId, accountId, force: true }), 'busy')
    assert.equal(mock.scenarios.callCount('auth.refresh'), 0)
    // a claim older than its lease (a crashed refresher) is taken over
    assert.equal(await refreshAccountCredential({ ...rt, now: () => new Date(mock.clock.now().getTime() + 120_000) }, { workspaceId, accountId, force: true }), 'refreshed')
    assert.equal(mock.scenarios.callCount('auth.refresh'), 1)
  })
  test('a refused refresh marks reauth_required once, audits it, releases the claim and is not repeated by the job', async () => {
    const { accountId } = await connected()
    mock.scenarios.next('auth.refresh', { kind: 'auth_expired' })
    const ctx = makeContext(h.appDb, svc())
    await accountRefreshCredential({ workspaceId, accountId }, ctx)
    const row = await rowOf(accountId)
    assert.equal(row.health, 'reauth_required')
    assert.equal(row.health_reason, 'refresh_refused')
    assert.equal(row.refresh_claim, null)
    assert.equal(mock.scenarios.callCount('auth.refresh'), 1)
    assert.equal((await h.owner.query(`select count(*)::int n from audit_logs where action = 'account.health_changed'`)).rows[0].n, 1)
    assert.ok(ctx.lines.every((l) => !/mock-|token/i.test(l)), ctx.lines.join('\n'))
  })
  test('an outage releases the claim, leaves the health alone and makes the job retry (bounded by its attempts)', async () => {
    const { accountId } = await connected()
    mock.scenarios.next('auth.refresh', { kind: 'unavailable' })
    assert.equal(await refreshAccountCredential(rt, { workspaceId, accountId, force: true }), 'transient_failure')
    const row = await rowOf(accountId)
    assert.equal(row.health, 'healthy')
    assert.equal(row.refresh_claim, null)
    mock.scenarios.next('auth.refresh', { kind: 'unavailable' })
    await assert.rejects(accountRefreshCredential({ workspaceId, accountId }, makeContext(h.appDb, svc())), /transient_failure/)
  })
  test('an unusable vault or a missing credential is not a verdict on the account', async () => {
    const { accountId } = await connected()
    const closed = { ...rt, vault: new CredentialVault(h.appDb, Keyring.unconfigured()) }
    assert.equal(await refreshAccountCredential(closed, { workspaceId, accountId, force: true }), 'vault_unavailable')
    assert.equal((await rowOf(accountId)).health, 'healthy')
    await h.owner.query('truncate marketplace_credentials')
    assert.equal(await refreshAccountCredential(rt, { workspaceId, accountId, force: true }), 'reauth_required')
    assert.equal((await rowOf(accountId)).health_reason, 'refresh_refused')
    await h.owner.query('update marketplace_accounts set credential_ref = null where id = $1', [accountId])
    assert.equal(await refreshAccountCredential(rt, { workspaceId, accountId, force: true }), 'disconnected')
    assert.equal(await refreshAccountCredential(rt, { workspaceId, accountId: randomUUID(), force: true }), 'disconnected')
  })
  test('a claim that cannot be released after a failure is logged by class and code, and the original error still surfaces (task H04)', async () => {
    const { accountId } = await connected()
    let broken = false
    const flakyDb = new Proxy(h.appDb, {
      get: (target, prop) => {
        const value = Reflect.get(target, prop, target)
        if (!broken || typeof value !== 'function') return value
        return () => { throw Object.assign(new Error('connection lost h04-secret-text'), { code: 'XX000' }) }
      },
    }) as Db
    const logged: string[] = []
    const flakyVault = { failure: null, forAccount: (scope: { workspaceId: string; accountId: string }) => vault.forAccount(scope), has: async () => { broken = true; throw new Error('vault exploded h04-secret-text') } } as unknown as CredentialVault
    const flaky: AccountRuntime = { ...rt, db: flakyDb, vault: flakyVault, log: (line) => logged.push(line) }
    await assert.rejects(refreshAccountCredential(flaky, { workspaceId, accountId, force: true }), /vault exploded/)
    assert.ok(logged.some((l) => /could not release the claim after a failure: Error code=XX000/.test(l)), logged.join('\n'))
    assert.doesNotMatch(logged.join('\n'), /h04-secret-text/)
  })
  test('a different workspace id cannot refresh the account', async () => {
    const { accountId } = await connected()
    assert.equal(await refreshAccountCredential(rt, { workspaceId: randomUUID(), accountId, force: true }), 'disconnected')
  })
})

describe('health', { skip: skipDb }, () => {
  test('records a healthy account with the check time and last successful check', async () => {
    const { accountId } = await connected()
    clock.advance(5 * MIN)
    assert.deepEqual(await checkAccountHealthNow(rt, { workspaceId, accountId }), { kind: 'recorded', status: 'healthy' })
    const row = await rowOf(accountId)
    assert.equal(new Date(row.health_checked_at).toISOString(), mock.clock.now().toISOString())
    assert.equal(new Date(row.last_sync_at).toISOString(), mock.clock.now().toISOString())
  })
  test('missing scopes degrade it with a fixed reason; a revoked grant needs reconnecting', async () => {
    const { accountId } = await connected()
    await h.owner.query(`update marketplace_accounts set granted_scopes = '["orders.read"]' where id = $1`, [accountId])
    assert.deepEqual(await checkAccountHealthNow(rt, { workspaceId, accountId }), { kind: 'recorded', status: 'degraded' })
    assert.equal((await rowOf(accountId)).health_reason, 'scope_missing')
    mock.remote.revokeAuth()
    assert.deepEqual(await checkAccountHealthNow(rt, { workspaceId, accountId }), { kind: 'recorded', status: 'reauth_required' })
    assert.equal((await rowOf(accountId)).health, 'reauth_required')
  })
  test('auth_expired during the check refreshes once and repeats it', async () => {
    const { accountId } = await connected()
    mock.scenarios.next('auth.health', { kind: 'auth_expired' })
    assert.deepEqual(await checkAccountHealthNow(rt, { workspaceId, accountId }), { kind: 'recorded', status: 'healthy' })
    assert.equal(mock.scenarios.callCount('auth.refresh'), 1)
    assert.equal(mock.scenarios.callCount('auth.health'), 2)
  })
  test('auth_expired that a refresh does not cure is reauth_required, without a loop', async () => {
    const { accountId } = await connected()
    mock.scenarios.add({ operation: 'auth.health', fault: { kind: 'auth_expired' }, times: Infinity })
    mock.scenarios.next('auth.refresh', { kind: 'auth_expired' })
    assert.deepEqual(await checkAccountHealthNow(rt, { workspaceId, accountId }), { kind: 'recorded', status: 'reauth_required' })
    assert.equal(mock.scenarios.callCount('auth.refresh'), 1)
    assert.equal(mock.scenarios.callCount('auth.health'), 1)
  })
  test('a token near expiry is refreshed before the check', async () => {
    const { accountId, ref } = await connected()
    clock.advance(58 * MIN)
    assert.deepEqual(await checkAccountHealthNow(rt, { workspaceId, accountId }), { kind: 'recorded', status: 'healthy' })
    assert.notEqual((await rowOf(accountId)).credential_ref, ref)
  })
  test('an outage is "failing" with a fixed reason; a rate limit changes nothing and the job retries', async () => {
    const { accountId } = await connected()
    mock.scenarios.next('auth.health', { kind: 'unavailable' })
    assert.deepEqual(await checkAccountHealthNow(rt, { workspaceId, accountId }), { kind: 'recorded', status: 'failing' })
    assert.equal((await rowOf(accountId)).health_reason, 'provider_unavailable')
    mock.scenarios.next('auth.health', { kind: 'rate_limited', retryAfterSeconds: 30 })
    assert.deepEqual(await checkAccountHealthNow(rt, { workspaceId, accountId }), { kind: 'rate_limited', retryAfterSeconds: 30 })
    assert.equal((await rowOf(accountId)).health, 'failing')
    clock.advance(60_000)
    mock.scenarios.next('auth.health', { kind: 'rate_limited', retryAfterSeconds: 30, sticky: false })
    await assert.rejects(accountCheckHealth({ workspaceId, accountId }, makeContext(h.appDb, svc())), /rate_limited/)
  })
  test('a disconnected account and an unconfigured vault are skipped without touching the provider', async () => {
    const { accountId } = await connected()
    assert.deepEqual(await checkAccountHealthNow({ ...rt, vault: new CredentialVault(h.appDb, Keyring.unconfigured()) }, { workspaceId, accountId }), { kind: 'vault_unavailable' })
    await h.owner.query('update marketplace_accounts set credential_ref = null where id = $1', [accountId])
    assert.deepEqual(await checkAccountHealthNow(rt, { workspaceId, accountId }), { kind: 'disconnected' })
    assert.equal(mock.scenarios.callCount('auth.health'), 0)
  })
  test('the handlers need the account services', async () => {
    await assert.rejects(accountCheckHealth({ workspaceId, accountId: randomUUID() }, makeContext(h.appDb, svc({ accounts: undefined }))), /not configured/)
    await assert.rejects(accountRefreshCredential({ workspaceId, accountId: randomUUID() }, makeContext(h.appDb, svc({ accounts: undefined }))), /not configured/)
  })
})

/** A promise whose resolution the test controls. */
const deferred = () => {
  let release!: () => void
  const promise = new Promise<void>((resolve) => { release = resolve })
  return { promise, release }
}
/** A vault that waits on `gate` before every write (the adapter's rotated credential lands late). Everything else is the real vault. */
const lateWrites = (real: CredentialVault, gate: Promise<void>, onWrite: () => void): CredentialVault =>
  new Proxy(real, {
    get(target, prop) {
      if (prop === 'forAccount') {
        return (scope: { workspaceId: string; accountId: string }) => {
          const v = target.forAccount(scope)
          return { read: v.read, write: async (ref: string, secrets: never) => { onWrite(); await gate; return v.write(ref, secrets) } }
        }
      }
      const value = Reflect.get(target, prop, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
/** A database whose first direct UPDATE (the refresh claim) waits on `gate`, after telling the test it got that far. */
const claimGate = (real: Db, gate: Promise<void>, reached: () => void): Db => {
  const delayed = (b: object): object =>
    new Proxy(b, {
      get(t, p) {
        const v = Reflect.get(t, p, t)
        if (p === 'returning') return (...a: unknown[]) => { const q = (v as (...x: unknown[]) => unknown).apply(t, a); return gate.then(() => q) }
        return typeof v === 'function' ? (...a: unknown[]) => delayed((v as (...x: unknown[]) => object).apply(t, a)) : v
      },
    })
  return new Proxy(real, {
    get(t, p) {
      const v = Reflect.get(t, p, t)
      if (p === 'update') return (...a: unknown[]) => { reached(); return delayed((v as (...x: unknown[]) => object).apply(t, a)) }
      return typeof v === 'function' ? v.bind(t) : v
    },
  }) as Db
}

describe('stale writes and races (security review of M03)', { skip: skipDb }, () => {
  test('a health check that started before a reconnect cannot write onto the new connection', async () => {
    const { accountId } = await connected()
    const gate = deferred()
    const entered = deferred()
    const base = catalog.get('mock')!
    const slow: ProviderCatalog = {
      ...catalog,
      get: (key) => key !== 'mock' ? catalog.get(key) : {
        ...base,
        create: (v) => {
          const inner = base.create(v)
          return { ...inner, checkHealth: async (c: AccountContext, i: never) => { entered.release(); await gate.promise; return inner.checkHealth!(c, i) } } as never
        },
      },
    }
    mock.scenarios.next('auth.health', { kind: 'unavailable' })
    const check = checkAccountHealthNow({ ...rt, catalog: slow }, { workspaceId, accountId })
    await entered.promise
    // the owner reconnects meanwhile: a new credential, a healthy state and a later expiry
    await h.owner.query(`update marketplace_accounts set credential_ref = 'reconnected-ref', health = 'healthy', health_reason = null, access_expires_at = '2040-01-01T00:00:00Z' where id = $1`, [accountId])
    gate.release()
    assert.deepEqual(await check, { kind: 'superseded' })
    const row = await rowOf(accountId)
    assert.equal(row.health, 'healthy')
    assert.equal(row.health_reason, null)
    assert.equal(new Date(row.access_expires_at).toISOString(), '2040-01-01T00:00:00.000Z')
    assert.equal((await h.owner.query(`select count(*)::int n from audit_logs where action = 'account.health_changed'`)).rows[0].n, 0)
  })

  test('a refresh in flight when the account is disconnected leaves no live token behind', async () => {
    const { accountId } = await connected()
    const gate = deferred()
    const entered = deferred()
    const late = { ...rt, vault: lateWrites(vault, gate.promise, () => entered.release()) }
    const refresh = refreshAccountCredential(late, { workspaceId, accountId, force: true })
    await entered.promise
    const before = await rowOf(accountId)
    const done = await disconnectAccount(h.appDb, { workspaceId, userId, accountId, expectedVersion: before.version, acknowledged: true })
    assert.equal(done.ok, true)
    assert.deepEqual(await blobs(), [])
    gate.release() // the rotated credential is written NOW, after the disconnect
    assert.equal(await refresh, 'busy')
    assert.deepEqual(await blobs(), [], 'no credential may survive a disconnect')
    assert.equal((await rowOf(accountId)).credential_ref, null)
  })

  test('a refresh that lost its claim to a takeover removes its own blob and keeps the account credential', async () => {
    const { accountId, ref } = await connected()
    const gate = deferred()
    const entered = deferred()
    const slowRt = { ...rt, vault: lateWrites(vault, gate.promise, () => entered.release()) }
    const first = refreshAccountCredential(slowRt, { workspaceId, accountId, force: true })
    await entered.promise
    // the lease runs out and a second refresher takes over and commits first
    const later = { ...rt, now: () => new Date(mock.clock.now().getTime() + 120_000) }
    assert.equal(await refreshAccountCredential(later, { workspaceId, accountId, force: true }), 'refreshed')
    const afterSecond = (await rowOf(accountId)).credential_ref as string
    gate.release()
    assert.equal(await first, 'busy')
    assert.deepEqual(await blobs(), [afterSecond])
    assert.notEqual(afterSecond, ref)
  })

  test('a refresher that waited for the claim re-checks the token the claim holder just refreshed', async () => {
    const { accountId } = await connected()
    clock.advance(56 * MIN)
    const gate = deferred()
    const reached = deferred()
    const waiting = refreshAccountCredential({ ...rt, db: claimGate(h.appDb, gate.promise, () => reached.release()) }, { workspaceId, accountId, force: false })
    await reached.promise // it has read the row (near expiry) and is about to claim
    assert.equal(await refreshAccountCredential(rt, { workspaceId, accountId, force: false }), 'refreshed')
    gate.release()
    assert.equal(await waiting, 'not_needed')
    assert.equal(mock.scenarios.callCount('auth.refresh'), 1)
    assert.equal((await rowOf(accountId)).refresh_claim, null)
  })

  test('an unreadable credential (wrong key) is an operator outage: never reauth_required, retryable', async () => {
    const { accountId } = await connected()
    const wrongKey = { ...rt, vault: new CredentialVault(h.appDb, Keyring.fromEnv(`k1:${'E'.repeat(43)}=`)) }
    assert.equal(await refreshAccountCredential(wrongKey, { workspaceId, accountId, force: true }), 'transient_failure')
    assert.deepEqual(await checkAccountHealthNow(wrongKey, { workspaceId, accountId }), { kind: 'recorded', status: 'failing' })
    const row = await rowOf(accountId)
    assert.notEqual(row.health, 'reauth_required')
    assert.equal(row.health_reason, 'provider_unavailable')
    assert.equal(row.refresh_claim, null)
    // the resolver's call path: not a token verdict either
    const resolved = await createAccountAdapterResolver(wrongKey).resolve({ id: accountId, workspaceId, providerKey: 'mock' } as never)
    assert.ok(resolved)
    const r = await callOperation(resolved.adapter, 'auth.health', resolved.ctx, {})
    assert.ok(!r.ok && r.error.code === 'unavailable')
  })
})

describe('the adapter resolver', { skip: skipDb }, () => {
  const resolverOf = (r: AccountRuntime = rt) => createAccountAdapterResolver(r)
  const infoOf = async (accountId: string) => {
    const r = await rowOf(accountId)
    return { id: accountId, workspaceId, providerKey: r.provider_key as string, externalAccountId: r.external_account_id as string, region: r.region as string | null, environment: 'mock' as const, credentialRef: r.credential_ref as string | null }
  }
  const getRef = { ref: { listingId: 'nope', offerId: null } }

  test('builds the adapter with the credential reference only (no secret anywhere in the context) and the vault serves its calls', async () => {
    const { accountId, ref } = await connected()
    const resolved = await resolverOf().resolve(await infoOf(accountId))
    assert.ok(resolved)
    assert.equal(resolved.ctx.scope.credentialRef, ref)
    assert.equal(resolved.ctx.accountId, accountId)
    assert.doesNotMatch(JSON.stringify(resolved.ctx), /mock-access|mock-refresh|accessToken|refreshToken/)
    const read = await callOperation(resolved.adapter, 'listing.get', resolved.ctx, getRef)
    assert.ok(!read.ok && read.error.code === 'not_found')
    const created = await callOperation(resolved.adapter, 'listing.validate', resolved.ctx, mock.draft())
    assert.ok(created.ok)
  })
  test('is null for an unregistered provider, a disconnected account and an unusable vault', async () => {
    const { accountId } = await connected()
    const info = await infoOf(accountId)
    assert.equal(await resolverOf().resolve({ ...info, providerKey: 'unknown' }), null)
    assert.equal(await resolverOf({ ...rt, vault: new CredentialVault(h.appDb, Keyring.unconfigured()) }).resolve(info), null)
    assert.equal(await resolverOf().resolve({ ...info, id: randomUUID() }), null)
    await h.owner.query('update marketplace_accounts set credential_ref = null where id = $1', [accountId])
    assert.equal(await resolverOf().resolve(info), null)
  })
  test('refreshes a token that is about to expire before handing the adapter out', async () => {
    const { accountId, ref } = await connected()
    clock.advance(57 * MIN)
    const resolved = await resolverOf().resolve(await infoOf(accountId))
    assert.ok(resolved)
    assert.notEqual(resolved.ctx.scope.credentialRef, ref)
    assert.equal(mock.scenarios.callCount('auth.refresh'), 1)
  })
  test('on auth_expired it refreshes ONCE and repeats the call once with the new reference', async () => {
    const { accountId, ref } = await connected()
    const resolved = (await resolverOf().resolve(await infoOf(accountId)))!
    mock.remote.revokeAuth()
    const result = await callOperation(resolved.adapter, 'listing.get', resolved.ctx, getRef)
    assert.ok(!result.ok && result.error.code === 'not_found', 'the repeated call reached the provider')
    assert.equal(mock.scenarios.callCount('auth.refresh'), 1)
    assert.equal(mock.scenarios.callCount('listing.get'), 2)
    assert.notEqual((await rowOf(accountId)).credential_ref, ref)
  })
  test('when the refresh is refused the auth_expired stands, the account needs reconnecting and nothing loops', async () => {
    const { accountId } = await connected()
    const resolved = (await resolverOf().resolve(await infoOf(accountId)))!
    mock.scenarios.add({ operation: 'listing.get', fault: { kind: 'auth_expired' }, times: Infinity })
    mock.scenarios.next('auth.refresh', { kind: 'auth_expired' })
    const result = await callOperation(resolved.adapter, 'listing.get', resolved.ctx, getRef)
    assert.ok(!result.ok && result.error.code === 'auth_expired')
    assert.equal(mock.scenarios.callCount('auth.refresh'), 1)
    assert.equal(mock.scenarios.callCount('listing.get'), 1)
    assert.equal((await rowOf(accountId)).health, 'reauth_required')
  })
  test('a credential that was deleted behind its back is auth_expired and ends in reauth_required (never an error that leaks)', async () => {
    const { accountId } = await connected()
    const resolved = (await resolverOf().resolve(await infoOf(accountId)))!
    await h.owner.query('truncate marketplace_credentials')
    const result = await callOperation(resolved.adapter, 'listing.get', resolved.ctx, getRef)
    assert.ok(!result.ok && result.error.code === 'auth_expired')
    assert.equal((await rowOf(accountId)).health, 'reauth_required')
    assert.doesNotMatch(JSON.stringify(result), /mock-vault|mock-access/)
  })
})

describe('maintenance', { skip: skipDb }, () => {
  const queued = async () => (await h.owner.query(`select task_identifier from graphile_worker.jobs order by task_identifier`)).rows.map((r) => r.task_identifier as string)
  const ctxOf = (services: Partial<WorkerServices> = {}) => makeContext(h.appDb, svc(services))

  test('is seeded once, reschedules itself first and queues refreshes and health checks by account', async () => {
    assert.equal(await ensureMaintenanceScheduled(h.appDb), true)
    assert.equal(await ensureMaintenanceScheduled(h.appDb), true)
    assert.deepEqual(await queued(), ['account.maintenance'])
    const due = await connected()
    await connected({ enabled: false })
    clock.advance(58 * MIN)
    const ctx = ctxOf()
    await accountMaintenance({}, ctx)
    const tasks = await queued()
    assert.equal(tasks.filter((t) => t === 'account.maintenance').length, 1)
    assert.equal(tasks.filter((t) => t === 'account.refresh_credential').length, 2)
    assert.equal(tasks.filter((t) => t === 'account.check_health').length, 1)
    await accountMaintenance({}, ctx)
    assert.equal((await queued()).filter((t) => t !== 'account.maintenance').length, 3, 'a repeat adds no duplicates (job keys)')
    void due
    assert.match(ctx.lines.join('\n'), /refresh\(es\) and 1 check\(s\) queued/)
  })
  test('re-encrypts credentials under the current key with one audit event of counts, and purges stale attempts and orphans', async () => {
    const { accountId } = await connected()
    const rotating = new CredentialVault(h.appDb, Keyring.fromEnv(`${K2},${K1}`))
    const age = async (who: string, hours: number) => {
      // the table has an updated_at trigger: switch it off to backdate a row
      await h.owner.query('alter table marketplace_credentials disable trigger marketplace_credentials_set_updated_at')
      await h.owner.query(`update marketplace_credentials set created_at = now() - make_interval(hours => $2), updated_at = now() - make_interval(hours => $2) where account_id = $1`, [who, hours])
      await h.owner.query('alter table marketplace_credentials enable trigger marketplace_credentials_set_updated_at')
    }
    await age(accountId, 2)
    const orphan = randomUUID()
    await vault.put({ workspaceId, accountId: orphan }, 'abandoned', { accessToken: 'tok-ORPHAN-0123', refreshToken: null, accessExpiresAt: null, scopes: [] })
    await age(orphan, 3)
    await h.owner.query(
      `insert into marketplace_oauth_states (workspace_id, user_id, session_id, provider_key, environment, account_id, redirect_uri, state_hash, key_id, sealed_verifier, created_at, expires_at)
       values ($1, $2, $3, 'mock', 'mock', $4, 'https://a.test/cb', $5, 'k1', decode(repeat('01', 40), 'hex'), now() - interval '5 hours', now() - interval '4 hours')`,
      [workspaceId, userId, randomUUID(), randomUUID(), 'f'.repeat(64)],
    )
    const ctx = ctxOf({ accounts: { ...rt, vault: rotating, now: () => new Date() } })
    await accountMaintenance({}, ctx)
    assert.deepEqual((await h.owner.query('select distinct key_id from marketplace_credentials')).rows, [{ key_id: 'k2' }])
    assert.equal((await h.owner.query('select count(*)::int n from marketplace_oauth_states')).rows[0].n, 0)
    assert.equal((await h.owner.query(`select count(*)::int n from marketplace_credentials where account_id = $1`, [orphan])).rows[0].n, 0)
    const audit = (await h.owner.query(`select change from audit_logs where action = 'credentials.rotated'`)).rows
    assert.equal(audit.length, 1)
    assert.deepEqual(Object.keys(audit[0].change).sort(), ['failed', 'remaining', 'rotated', 'source'])
    assert.match(ctx.lines.join('\n'), /1 rotated/)
    assert.doesNotMatch(ctx.lines.join('\n'), /tok-|mock-vault/)
  })
  test('without a key the upkeep still runs and rotation is skipped', async () => {
    await connected()
    const ctx = ctxOf({ accounts: { ...rt, vault: new CredentialVault(h.appDb, Keyring.unconfigured()) } })
    await accountMaintenance({}, ctx)
    assert.match(ctx.lines.join('\n'), /0 rotated/)
  })
  test('does nothing before the owner has a workspace', async () => {
    await h.reset()
    assert.equal(await ensureMaintenanceScheduled(h.appDb), false)
    await accountMaintenance({}, ctxOf())
    assert.deepEqual(await queued(), [])
  })
})
