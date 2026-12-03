// Account management (task M03) end to end below the server-function layer: the provider catalog, beginning an authorisation, the OAuth callback (happy
// path and every rejection), enabling, disconnecting and queueing a health check, on real PostgreSQL with the real vault and the M02 MOCK provider.
// Fake keys, fake codes, no network.
import assert from 'node:assert'
import { randomUUID } from 'node:crypto'
import { eq, sql } from 'drizzle-orm'
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { CredentialVault, Keyring, getDb, schema, type Db } from '@marketplace/db'
import { readAccountCapabilities } from '@marketplace/domain'
import { err, ok, type AccountContext } from '@marketplace/integrations'
import { MOCK_AUTH_CODE, createMockProvider } from '@marketplace/integrations/mock'
import { createProviderCatalog, type ProviderCatalog } from '@marketplace/integrations/providers'
import {
  beginAccountAuthCore, checkAccountHealthCore, completeOAuthCallbackCore, disconnectAccountCore, getAccountCore, listAccountsCore, listProvidersCore, setAccountEnabledCore, type AccountDeps,
} from '../src/server/accounts.core'
import { accountIdInput, beginAccountAuthInput, disconnectAccountInput, setAccountEnabledInput } from '../src/server/account-schemas'
import { toClientError } from '../src/server/fn-errors'
import type { Ctx } from '../src/server/ctx'
import { resetAll, restoreSingleWorkspace, secondWorkspace, seedOwner } from './product-test-helpers'

const db: Db = getDb()
const KEY = `k1:${'Q'.repeat(43)}=`
const REDIRECT = 'https://app.example.test/api/oauth/callback'
let ctx: Ctx
let sessionId: string
let n = 0
let mock = createMockProvider()
let catalog: ProviderCatalog

const depsWith = (over: Partial<AccountDeps> = {}, key: string | null = KEY): AccountDeps => {
  const keyring = Keyring.fromEnv(key ?? undefined)
  return { db, keyring, vault: new CredentialVault(db, keyring), catalog, redirectUri: () => REDIRECT, ...over }
}
let deps: AccountDeps

beforeEach(async () => {
  await resetAll()
  const owner = await seedOwner()
  sessionId = randomUUID()
  ctx = { userId: owner.userId, workspace: owner.workspace, sessionId }
  mock = createMockProvider()
  catalog = createProviderCatalog({ mock })
  deps = depsWith()
})
afterAll(restoreSingleWorkspace)

const code = async (p: Promise<unknown>) => ((await p.then(() => null, (e) => toClientError('t', e))) as Error | null)?.message ?? null
const beginInput = (over: Record<string, unknown> = {}) => beginAccountAuthInput.parse({ providerKey: 'mock', environment: 'mock', ...over })
/** Begins an authorisation and returns the state the provider URL carries. */
async function begin(over: Record<string, unknown> = {}, d = deps, c = ctx) {
  const { authorizationUrl } = await beginAccountAuthCore(d, c, beginInput(over))
  return new URL(authorizationUrl).searchParams.get('state')!
}
const authCode = () => `mock-code-${(n += 1)}`
const connect = async (over: Record<string, unknown> = {}) => {
  const state = await begin(over)
  const result = await completeOAuthCallbackCore(deps, ctx, { code: authCode(), state })
  if (!result.ok) throw new Error(`connect failed: ${result.code}`)
  return result.accountId
}
const rowsOf = async (table: string) => (await db.execute(sql.raw(`select * from ${table}`))).rows as any[]

describe('the provider catalog', () => {
  it('lists the registered providers from their manifests, with what can be connected', () => {
    const providers = listProvidersCore(deps)
    expect(providers.map((p) => [p.key, p.connectable])).toEqual([['mock', true], ['mock_ledger', false]])
    expect(providers[0]).toMatchObject({ environments: ['mock'], regions: ['EU', 'US'], authMethods: ['oauth2_pkce'], scopes: ['listings.write', 'orders.read'] })
    expect(providers[0]!.capabilities.operations).toContain('listing.create')
  })
})

describe('beginAccountAuth', () => {
  it('returns only the authorisation URL and stores one single-use attempt bound to the session', async () => {
    const result = await beginAccountAuthCore(deps, ctx, beginInput({ region: 'EU', label: 'My mock shop' }))
    expect(Object.keys(result)).toEqual(['authorizationUrl'])
    const url = new URL(result.authorizationUrl)
    expect(url.origin).toBe('https://mock.example.test')
    const state = url.searchParams.get('state')!
    expect(state.length).toBeGreaterThanOrEqual(43)
    const [row] = await rowsOf('marketplace_oauth_states')
    expect(row).toMatchObject({ provider_key: 'mock', environment: 'mock', region: 'EU', label: 'My mock shop', reconnect: false, redirect_uri: REDIRECT, user_id: ctx.userId, session_id: sessionId, consumed_at: null })
    expect(JSON.stringify(row) + Buffer.from(row.sealed_verifier).toString('latin1')).not.toContain(state)
  })
  it('the redirect URI is the configured one, whatever the input says', async () => {
    expect(beginAccountAuthInput.safeParse({ providerKey: 'mock', environment: 'mock', redirectUri: 'https://evil.test/cb' }).success).toBe(false)
    await begin()
    expect((await rowsOf('marketplace_oauth_states'))[0].redirect_uri).toBe(REDIRECT)
  })
  it('fails closed without a usable credential key, with fixed codes', async () => {
    expect(await code(beginAccountAuthCore(depsWith({}, null), ctx, beginInput()))).toBe('vault_unconfigured')
    expect(await code(beginAccountAuthCore(depsWith({}, 'k1:nope'), ctx, beginInput()))).toBe('vault_key_invalid')
    expect(await rowsOf('marketplace_oauth_states')).toHaveLength(0)
  })
  it('refuses an unknown provider, one without an OAuth flow, an environment or region the manifest does not list', async () => {
    expect(await code(beginAccountAuthCore(deps, ctx, beginInput({ providerKey: 'nope' })))).toBe('provider_not_found')
    expect(await code(beginAccountAuthCore(deps, ctx, beginInput({ providerKey: 'mock_ledger' })))).toBe('provider_not_connectable')
    expect(await code(beginAccountAuthCore(deps, ctx, beginInput({ environment: 'production' })))).toBe('environment_not_supported')
    expect(await code(beginAccountAuthCore(deps, ctx, beginInput({ environment: 'sandbox' })))).toBe('environment_not_supported')
    expect(await code(beginAccountAuthCore(deps, ctx, beginInput({ region: 'MARS' })))).toBe('region_not_supported')
    expect(await code(beginAccountAuthCore(deps, { ...ctx, sessionId: undefined }, beginInput()))).toBe('invalid_request')
  })
  it('the input schema is strict and carries no workspace', () => {
    for (const bad of [{ workspaceId: randomUUID() }, { environment: 'live' }, { label: '' }, { label: 'x'.repeat(81) }, { reconnectAccountId: 'nope' }]) {
      expect(beginAccountAuthInput.safeParse({ providerKey: 'mock', environment: 'mock', ...bad }).success).toBe(false)
    }
  })
  it('reconnecting needs an existing account of the same provider and environment', async () => {
    expect(await code(beginAccountAuthCore(deps, ctx, beginInput({ reconnectAccountId: randomUUID() })))).toBe('not_found')
    const other = await secondWorkspace()
    const foreign = await db.insert(schema.marketplaceAccounts).values({ workspaceId: other.id, providerKey: 'mock', displayName: 'x', externalAccountId: 'e', environment: 'mock' }).returning()
    expect(await code(beginAccountAuthCore(deps, ctx, beginInput({ reconnectAccountId: foreign[0]!.id })))).toBe('not_found')
    await db.insert(schema.marketplaceAccounts).values({ workspaceId: ctx.workspace.id, providerKey: 'mock_ledger', displayName: 'l', externalAccountId: 'l1', environment: 'mock' })
    const [ledger] = await db.select().from(schema.marketplaceAccounts).where(eq(schema.marketplaceAccounts.providerKey, 'mock_ledger'))
    expect(await code(beginAccountAuthCore(deps, ctx, beginInput({ reconnectAccountId: ledger!.id })))).toBe('account_mismatch')
  })
})

describe('the OAuth callback: happy path', () => {
  it('connects a mock account: environment mock, disabled, manifest copy stored, health set, credential in the vault, audited, nothing secret returned', async () => {
    const accountId = await connect({ label: 'Shop one' })
    const dto = await getAccountCore(deps, ctx, accountId)
    expect(dto).toMatchObject({
      providerKey: 'mock', providerName: 'Mock marketplace', label: 'Shop one', environment: 'mock', enabled: false, connection: 'disabled', health: 'healthy', version: 1, listingCount: 0, enableBlockedBy: null,
      scopes: { granted: ['listings.write', 'orders.read'], requested: ['listings.write', 'orders.read'], missing: [] },
    })
    expect(dto.capabilities).toMatchObject({ known: true, providerVersion: '1.0.0' })
    expect(dto.capabilities.operations).toContain('listing.create')
    expect(dto.lastSuccessfulCheckAt).not.toBeNull()
    expect(dto.accessExpiresAt).not.toBeNull()
    const [row] = await db.select().from(schema.marketplaceAccounts)
    // the matrix reads this stored copy: it is known, so `manifest_unavailable` goes away
    expect(readAccountCapabilities(row!.capabilities).known).toBe(true)
    expect(row!.credentialRef).toMatch(/^mock-vault:/)
    const secrets = await deps.vault.get({ workspaceId: ctx.workspace.id, accountId }, row!.credentialRef!)
    expect(secrets.refreshToken).toContain('mock-refresh')
    const everything = JSON.stringify([dto, await listAccountsCore(deps, ctx), listProvidersCore(deps)])
    for (const secret of [row!.credentialRef!, 'mock-access', 'mock-refresh', 'mock-vault']) expect(everything).not.toContain(secret)
    const audit = await db.select().from(schema.auditLogs).where(eq(schema.auditLogs.action, 'account.connected'))
    expect(audit).toHaveLength(1)
    expect(JSON.stringify(audit[0]!.change)).not.toMatch(/mock-vault|mock-access|mock-code|state/)
    const [attempt] = await rowsOf('marketplace_oauth_states')
    expect(attempt.consumed_at).not.toBeNull()
  })
  it('the default label names the provider and the environment', async () => {
    const dto = await getAccountCore(deps, ctx, await connect())
    expect(dto.label).toBe('Mock marketplace (mock)')
  })
  it('the overview says whether the vault is usable', async () => {
    expect((await listAccountsCore(deps, ctx)).vault).toEqual({ configured: true, code: null })
    expect((await listAccountsCore(depsWith({}, null), ctx)).vault).toEqual({ configured: false, code: 'vault_unconfigured' })
    expect((await listAccountsCore(depsWith({}, 'bad'), ctx)).vault).toEqual({ configured: false, code: 'vault_key_invalid' })
  })
  it('reconnects the same account: id, label and enabled flag stay, the version moves, listings stay', async () => {
    const id = await connect({ label: 'Keep me' })
    const dto = await getAccountCore(deps, ctx, id)
    await setAccountEnabledCore(deps, ctx, setAccountEnabledInput.parse({ accountId: id, enabled: true, expectedVersion: dto.version }))
    const state = await begin({ reconnectAccountId: id })
    const result = await completeOAuthCallbackCore(deps, ctx, { code: authCode(), state })
    expect(result).toEqual({ ok: true, accountId: id, reconnected: true })
    expect(await getAccountCore(deps, ctx, id)).toMatchObject({ label: 'Keep me', enabled: true, version: 3, health: 'healthy' })
    expect((await db.select().from(schema.marketplaceAccounts))).toHaveLength(1)
    expect(await db.select().from(schema.auditLogs).where(eq(schema.auditLogs.action, 'account.reconnected'))).toHaveLength(1)
  })
})

describe('the OAuth callback: every rejection is a fixed code and stores nothing', () => {
  const noAccount = async () => expect(await db.select().from(schema.marketplaceAccounts)).toHaveLength(0)
  const noBlobs = async () => expect(await rowsOf('marketplace_credentials')).toHaveLength(0)

  it('a replayed state is refused', async () => {
    const state = await begin()
    expect((await completeOAuthCallbackCore(deps, ctx, { code: authCode(), state })).ok).toBe(true)
    expect(await completeOAuthCallbackCore(deps, ctx, { code: authCode(), state })).toEqual({ ok: false, code: 'state_used' })
    expect(await db.select().from(schema.marketplaceAccounts)).toHaveLength(1)
  })
  it('an unknown, malformed or missing state is refused without detail', async () => {
    await begin()
    for (const state of ['x'.repeat(43), 'short', '', null, undefined, 'has space ' + 'y'.repeat(40), 'z'.repeat(201)]) {
      const r = await completeOAuthCallbackCore(deps, ctx, { code: authCode(), state })
      expect(r.ok).toBe(false)
      expect(['state_invalid', 'invalid_request']).toContain((r as { code: string }).code)
    }
    await noAccount()
  })
  it('a state of another session, user or workspace is refused and does not burn the real one', async () => {
    const state = await begin()
    expect(await completeOAuthCallbackCore(deps, { ...ctx, sessionId: randomUUID() }, { code: authCode(), state })).toEqual({ ok: false, code: 'state_invalid' })
    expect(await completeOAuthCallbackCore(deps, { ...ctx, userId: randomUUID() }, { code: authCode(), state })).toEqual({ ok: false, code: 'state_invalid' })
    expect(await completeOAuthCallbackCore(deps, { ...ctx, workspace: { ...ctx.workspace, id: randomUUID() } }, { code: authCode(), state })).toEqual({ ok: false, code: 'state_invalid' })
    await noAccount()
    expect((await completeOAuthCallbackCore(deps, ctx, { code: authCode(), state })).ok).toBe(true)
  })
  it('an expired state is refused', async () => {
    const state = await begin()
    const late = depsWith({ now: () => new Date(Date.now() + 11 * 60_000) })
    expect(await completeOAuthCallbackCore(late, ctx, { code: authCode(), state })).toEqual({ ok: false, code: 'state_expired' })
    await noAccount()
  })
  it('a missing, malformed or rejected authorisation code is refused (the state is spent either way)', async () => {
    for (const bad of [undefined, '', 'has space', 'x'.repeat(2001)]) {
      const state = await begin()
      expect(await completeOAuthCallbackCore(deps, ctx, { code: bad, state })).toEqual({ ok: false, code: 'invalid_request' })
    }
    const state = await begin()
    expect(await completeOAuthCallbackCore(deps, ctx, { code: 'not-a-mock-code', state })).toEqual({ ok: false, code: 'authorization_rejected' })
    expect(await completeOAuthCallbackCore(deps, ctx, { code: authCode(), state })).toEqual({ ok: false, code: 'state_used' })
    await noAccount()
    await noBlobs()
  })
  it('a code the provider already used is refused', async () => {
    const used = authCode()
    expect((await completeOAuthCallbackCore(deps, ctx, { code: used, state: await begin() })).ok).toBe(true)
    expect(await completeOAuthCallbackCore(deps, ctx, { code: used, state: await begin() })).toEqual({ ok: false, code: 'authorization_rejected' })
  })
  it('a denial at the provider burns the state and creates nothing', async () => {
    const state = await begin()
    expect(await completeOAuthCallbackCore(deps, ctx, { error: 'access_denied', state })).toEqual({ ok: false, code: 'authorization_denied' })
    expect(await completeOAuthCallbackCore(deps, ctx, { code: authCode(), state })).toEqual({ ok: false, code: 'state_used' })
    await noAccount()
  })
  it('a changed redirect URI (configuration moved) is refused', async () => {
    const state = await begin()
    const moved = depsWith({ redirectUri: () => 'https://other.example.test/api/oauth/callback' })
    expect(await completeOAuthCallbackCore(moved, ctx, { code: authCode(), state })).toEqual({ ok: false, code: 'redirect_mismatch' })
    await noAccount()
  })
  it('fails closed when the key is gone at callback time', async () => {
    const state = await begin()
    expect(await completeOAuthCallbackCore(depsWith({}, null), ctx, { code: authCode(), state })).toEqual({ ok: false, code: 'vault_unconfigured' })
    expect(await completeOAuthCallbackCore(depsWith({}, 'junk'), ctx, { code: authCode(), state })).toEqual({ ok: false, code: 'vault_key_invalid' })
    await noAccount()
    // the state was not spent by the refusal
    expect((await completeOAuthCallbackCore(deps, ctx, { code: authCode(), state })).ok).toBe(true)
  })
  it('a provider outage is reported as such and leaves nothing behind', async () => {
    const state = await begin()
    mock.scenarios.next('auth.complete', { kind: 'unavailable' } as never)
    expect(await completeOAuthCallbackCore(deps, ctx, { code: authCode(), state })).toEqual({ ok: false, code: 'provider_unavailable' })
    await noAccount()
    await noBlobs()
  })
  it('an adapter that does not store the credential it returns is refused', async () => {
    const wrapped = createProviderCatalog({ mock })
    const real = wrapped.get('mock')!
    const lying: ProviderCatalog = { ...wrapped, get: (k) => (k === 'mock' ? { ...real, create: () => ({ ...mock.adapter }) } : wrapped.get(k)) }
    const d = depsWith({ catalog: lying })
    const state = await begin({}, d)
    expect(await completeOAuthCallbackCore(d, ctx, { code: authCode(), state })).toEqual({ ok: false, code: 'credential_missing' })
    await noAccount()
  })
  it('a second connection of the same provider account is refused and its credential removed; a reconnect to another account is a mismatch', async () => {
    const fixed = (id: string): ProviderCatalog => {
      const base = createProviderCatalog({ mock })
      const real = base.get('mock')!
      return {
        ...base,
        get: (k) => k !== 'mock' ? base.get(k) : {
          ...real,
          create: (vault) => {
            const inner = real.create(vault)
            return { ...inner, completeAuth: async (c: AccountContext, i: never) => { const r = await inner.completeAuth!(c, i); return r.ok ? ok({ ...r.value, externalAccountId: id }) : r } } as never
          },
        },
      }
    }
    const d1 = depsWith({ catalog: fixed('same-external') })
    const first = await completeOAuthCallbackCore(d1, ctx, { code: authCode(), state: await begin({}, d1) })
    expect(first.ok).toBe(true)
    const blobsBefore = (await rowsOf('marketplace_credentials')).length
    expect(await completeOAuthCallbackCore(d1, ctx, { code: authCode(), state: await begin({}, d1) })).toEqual({ ok: false, code: 'account_exists' })
    expect(await rowsOf('marketplace_credentials')).toHaveLength(blobsBefore)
    expect(await db.select().from(schema.marketplaceAccounts)).toHaveLength(1)
    const d2 = depsWith({ catalog: fixed('different-external') })
    const id = (first as { accountId: string }).accountId
    expect(await completeOAuthCallbackCore(d2, ctx, { code: authCode(), state: await begin({ reconnectAccountId: id }, d2) })).toEqual({ ok: false, code: 'account_mismatch' })
  })
})

describe('a reconnect never destroys the credential the account has now', () => {
  /** A provider whose references do NOT include the external account id (`ref` decides them) and whose tokens differ per grant. */
  const odd = (ext: () => string, ref: () => string): ProviderCatalog => {
    const base = createProviderCatalog({ mock })
    const real = base.get('mock')!
    let n = 0
    return {
      ...base,
      get: (k) => k !== 'mock' ? base.get(k) : {
        ...real,
        create: (vault) => {
          const inner = real.create(vault)
          return {
            ...inner,
            completeAuth: async () => {
              const credentialRef = ref()
              const w = await vault.write(credentialRef, { accessToken: `grant-token-${(n += 1)}`, refreshToken: null, accessExpiresAt: null, scopes: [] })
              return w.ok ? ok({ credentialRef, externalAccountId: ext(), region: 'EU', grantedScopes: ['listings.write', 'orders.read'], accessExpiresAt: null }) : err('unavailable')
            },
          } as never
        },
      },
    }
  }
  const tokenOf = async (accountId: string, ref: string) => (await deps.vault.get({ workspaceId: ctx.workspace.id, accountId }, ref)).accessToken
  const blobRefs = async () => (await rowsOf('marketplace_credentials')).map((r) => r.ref as string).sort()

  it('an adapter that reuses the live reference cannot overwrite it, whether or not the provider account matches', async () => {
    let external = 'ext-A'
    const d = depsWith({ catalog: odd(() => external, () => 'fixed-ref') })
    const first = await completeOAuthCallbackCore(d, ctx, { code: authCode(), state: await begin({}, d) })
    assert(first.ok)
    const id = first.accountId
    expect(await tokenOf(id, 'fixed-ref')).toBe('grant-token-1')
    external = 'ext-B' // a different provider account: a mismatch, but the grant is stored before that is known
    const refused = await completeOAuthCallbackCore(d, ctx, { code: authCode(), state: await begin({ reconnectAccountId: id }, d) })
    expect(refused.ok).toBe(false)
    expect(await tokenOf(id, 'fixed-ref')).toBe('grant-token-1')
    external = 'ext-A' // the right account, same reference: also refused (a real adapter issues a new reference per grant)
    expect((await completeOAuthCallbackCore(d, ctx, { code: authCode(), state: await begin({ reconnectAccountId: id }, d) })).ok).toBe(false)
    expect(await tokenOf(id, 'fixed-ref')).toBe('grant-token-1')
    expect(await blobRefs()).toEqual(['fixed-ref'])
  })
  it('a reconnect to the wrong provider account removes the grant it stored under a NEW reference and keeps what the account had', async () => {
    let external = 'ext-A'
    let k = 0
    const d = depsWith({ catalog: odd(() => external, () => `ref-${(k += 1)}`) })
    const first = await completeOAuthCallbackCore(d, ctx, { code: authCode(), state: await begin({}, d) })
    assert(first.ok)
    const id = first.accountId
    external = 'ext-B'
    expect(await completeOAuthCallbackCore(d, ctx, { code: authCode(), state: await begin({ reconnectAccountId: id }, d) })).toEqual({ ok: false, code: 'account_mismatch' })
    expect(await blobRefs()).toEqual(['ref-1'])
    expect(await tokenOf(id, 'ref-1')).toBe('grant-token-1')
    external = 'ext-A' // the right account with a new reference replaces the old blob
    expect((await completeOAuthCallbackCore(d, ctx, { code: authCode(), state: await begin({ reconnectAccountId: id }, d) })).ok).toBe(true)
    expect(await blobRefs()).toEqual(['ref-3'])
  })
  it('any throw after the grant was stored removes the new blob (here: the database fails while connecting)', async () => {
    let transactions = 0
    // transactions: 1 stores the attempt, 2 consumes the state, 3 would create the account: it fails
    const flaky = new Proxy(db, {
      get(t, p) {
        const v = Reflect.get(t, p, t)
        if (p === 'transaction') return (...a: unknown[]) => { transactions += 1; if (transactions === 3) throw new Error('boom'); return (v as (...x: unknown[]) => unknown).apply(t, a) }
        return typeof v === 'function' ? v.bind(t) : v
      },
    }) as Db
    const d = depsWith({ db: flaky })
    await expect(completeOAuthCallbackCore(d, ctx, { code: authCode(), state: await begin({}, d) })).rejects.toThrow('boom')
    expect(await blobRefs()).toEqual([])
    expect(await db.select().from(schema.marketplaceAccounts)).toHaveLength(0)
  })
})

describe('enable, disable, disconnect', () => {
  it('enables and disables with a version check and answers conflicts with the latest account', async () => {
    const id = await connect()
    expect(await setAccountEnabledCore(deps, ctx, setAccountEnabledInput.parse({ accountId: id, enabled: true, expectedVersion: 5 }))).toMatchObject({ ok: false, code: 'version_conflict', latest: { id, version: 1 } })
    const on = await setAccountEnabledCore(deps, ctx, setAccountEnabledInput.parse({ accountId: id, enabled: true, expectedVersion: 1 }))
    expect(on).toMatchObject({ ok: true, account: { enabled: true, connection: 'connected', version: 2 } })
    expect(await setAccountEnabledCore(deps, ctx, setAccountEnabledInput.parse({ accountId: id, enabled: false, expectedVersion: 2 }))).toMatchObject({ ok: true, account: { enabled: false, version: 3 } })
    expect(await code(setAccountEnabledCore(deps, ctx, setAccountEnabledInput.parse({ accountId: randomUUID(), enabled: true, expectedVersion: 1 })))).toBe('not_found')
  })
  it('disconnect needs the acknowledgement, keeps every listing and records it', async () => {
    const id = await connect()
    expect(disconnectAccountInput.safeParse({ accountId: id, expectedVersion: 1 }).success).toBe(false)
    expect(disconnectAccountInput.safeParse({ accountId: id, expectedVersion: 1, acknowledgeRemoteListingsRemain: false }).success).toBe(false)
    const [product] = await db.insert(schema.products).values({ workspaceId: ctx.workspace.id, sku: 'S-1', originalTitle: 'Lamp', currency: 'EUR', onHand: 1 }).returning()
    await db.insert(schema.listings).values({ workspaceId: ctx.workspace.id, productId: product!.id, accountId: id, externalListingId: 'LG-1', observedState: 'active', desiredState: 'active' })
    const done = await disconnectAccountCore(deps, ctx, disconnectAccountInput.parse({ accountId: id, expectedVersion: 1, acknowledgeRemoteListingsRemain: true }))
    expect(done).toMatchObject({ ok: true, account: { connection: 'disconnected', enabled: false, remoteListingCount: 1, listingCount: 1, enableBlockedBy: 'account_disconnected' } })
    expect(await rowsOf('marketplace_credentials')).toHaveLength(0)
    expect((await rowsOf('listings'))[0]).toMatchObject({ observed_state: 'active', desired_state: 'active', external_listing_id: 'LG-1' })
    const [audit] = await db.select().from(schema.auditLogs).where(eq(schema.auditLogs.action, 'account.disconnected'))
    expect(audit!.change).toMatchObject({ acknowledgedRemoteListingsRemain: true, remoteListingsRemaining: 1 })
    // the vault no longer has anything for it
    expect(await deps.vault.forAccount({ workspaceId: ctx.workspace.id, accountId: id }).read('anything')).toEqual({ ok: false, code: 'credential_not_found' })
  })
})

describe('check now', () => {
  it('queues one health check job with ids only on the account queue', async () => {
    const id = await connect()
    expect(await checkAccountHealthCore(deps, ctx, id)).toEqual({ queued: true })
    await checkAccountHealthCore(deps, ctx, id)
    const jobs = (await db.execute(sql`select j.task_identifier, p.payload::jsonb as payload, j.queue_name from graphile_worker.jobs j join graphile_worker._private_jobs p on p.id = j.id`)).rows as any[]
    const mine = jobs.filter((j) => j.task_identifier === 'account.check_health')
    expect(mine).toHaveLength(1)
    expect(mine[0].payload).toEqual({ workspaceId: ctx.workspace.id, accountId: id })
    expect(mine[0].queue_name).toBe(`acct:${id}`)
    const [record] = (await rowsOf('job_records')).filter((r) => r.job_type === 'account.check_health')
    expect(record).toBeDefined()
  })
  it('refuses unknown and disconnected accounts', async () => {
    expect(await code(checkAccountHealthCore(deps, ctx, randomUUID()))).toBe('not_found')
    const id = await connect()
    await disconnectAccountCore(deps, ctx, disconnectAccountInput.parse({ accountId: id, expectedVersion: 1, acknowledgeRemoteListingsRemain: true }))
    expect(await code(checkAccountHealthCore(deps, ctx, id))).toBe('account_disconnected')
  })
})

describe('workspace isolation and the input schemas', () => {
  it('another workspace sees, changes and queues nothing', async () => {
    const id = await connect()
    const other = await secondWorkspace()
    const foreign: Ctx = { userId: ctx.userId, workspace: other, sessionId }
    expect((await listAccountsCore(deps, foreign)).accounts).toEqual([])
    expect(await code(getAccountCore(deps, foreign, id))).toBe('not_found')
    expect(await code(setAccountEnabledCore(deps, foreign, setAccountEnabledInput.parse({ accountId: id, enabled: true, expectedVersion: 1 })))).toBe('not_found')
    expect(await code(disconnectAccountCore(deps, foreign, disconnectAccountInput.parse({ accountId: id, expectedVersion: 1, acknowledgeRemoteListingsRemain: true })))).toBe('not_found')
    expect(await code(checkAccountHealthCore(deps, foreign, id))).toBe('not_found')
    expect(await code(beginAccountAuthCore(deps, foreign, beginInput({ reconnectAccountId: id })))).toBe('not_found')
  })
  it('every schema is strict and none accepts a workspace id, a credential reference or a token', () => {
    const id = randomUUID()
    for (const [schemaOf, ok] of [[accountIdInput, { accountId: id }], [setAccountEnabledInput, { accountId: id, enabled: true, expectedVersion: 1 }], [disconnectAccountInput, { accountId: id, expectedVersion: 1, acknowledgeRemoteListingsRemain: true }]] as const) {
      expect(schemaOf.safeParse(ok).success).toBe(true)
      for (const extra of ['workspaceId', 'credentialRef', 'accessToken', 'redirectUri']) expect(schemaOf.safeParse({ ...ok, [extra]: 'x' }).success, extra).toBe(false)
    }
    expect(setAccountEnabledInput.safeParse({ accountId: id, enabled: true, expectedVersion: 0 }).success).toBe(false)
  })
})
void MOCK_AUTH_CODE

describe('a failed credential cleanup is never silent (task H04)', () => {
  it('logs the failure by class and code only, and still surfaces the original error', async () => {
    const state = await begin()
    const real = deps.vault
    const brokenVault = { forAccount: real.forAccount.bind(real), has: async () => { throw new Error('vault exploded with mock-secret-text') } } as unknown as CredentialVault
    const brokenDb = new Proxy(db, { get: (target, prop, receiver) => (prop === 'delete' ? () => { throw Object.assign(new Error('delete failed mock-secret-text'), { code: 'XX000' }) } : Reflect.get(target, prop, receiver)) }) as Db
    const logged = vi.spyOn(console, 'error').mockImplementation(() => undefined)
    try {
      await expect(completeOAuthCallbackCore({ ...deps, db: brokenDb, vault: brokenVault }, ctx, { code: authCode(), state })).rejects.toThrow('vault exploded')
      const lines = logged.mock.calls.map((c) => String(c[0]))
      expect(lines.some((l) => l.includes('oauthCredentialCleanup failed') && l.includes('code=XX000'))).toBe(true)
      expect(lines.join('\n')).not.toContain('mock-secret-text')
    } finally {
      logged.mockRestore()
    }
  })
})
