// Account management without TanStack Start, so Vitest runs it against real PostgreSQL (same layering as products.core.ts). The server functions in
// accounts.ts add the middleware and error mapping; the raw route /api/oauth/callback calls `completeOAuthCallbackCore`. `ctx` comes from the
// middleware or `routeContext`, never from input. THE ONLY PROVIDER CALLS made by web are `auth.begin` and `auth.complete` (+ one `auth.health` right
// after connecting), always through `callOperation`; refresh and every later health check run in the worker. Secrets: the vault is the only place that
// sees a token; nothing here logs, returns or stores one. Errors are fixed codes (PublicError).
import { createHash, randomBytes } from 'node:crypto'
import {
  AccountError, connectAccount, consumeOAuthAttempt, createOAuthAttempt, disconnectAccount, enqueueJob, getAccountSummary, listAccountSummaries, listingQueueName, loadAccountForAdapter, removeCredentialIfUnreferenced,
  setAccountEnabled, type CredentialVault, type Db, type Keyring,
} from '@marketplace/db'
import { defaultAccountLabel, environmentAllowed, parseAdapterInstant } from '@marketplace/domain'
import { callOperation, type AccountContext, type AccountScope, type AdapterError, type CapabilityManifest } from '@marketplace/integrations'
import type { ProviderCatalog } from '@marketplace/integrations/providers'
import type { z } from 'zod'
import {
  toAccountDto, toProviderDto, type AccountDto, type AccountsOverviewDto, type BeginAccountAuthResultDto, type CheckAccountHealthResultDto, type ManageAccountResultDto, type ProviderDto,
} from './account-dto'
import type { beginAccountAuthInput, disconnectAccountInput, setAccountEnabledInput } from './account-schemas'
import type { Ctx } from './ctx'
import { PublicError, toPublicError } from './public-errors'

/** Everything the account functions use besides the database; the server builds it from the environment, tests inject their own. */
export type AccountDeps = {
  db: Db
  keyring: Keyring
  vault: CredentialVault
  catalog: ProviderCatalog
  /** The callback URL registered with providers: built from BETTER_AUTH_URL, never from a request. */
  redirectUri: () => string
  now?: () => Date
  /** Test seams for the unguessable values (default: 256 random bits each). */
  random?: (bytes: number) => Buffer
}

/** HTTP status of each fixed code these functions can answer with. */
export const ACCOUNT_PUBLIC_STATUS: Record<string, number> = {
  not_found: 404, vault_unconfigured: 503, vault_key_invalid: 503, provider_not_found: 404, provider_not_connectable: 422, environment_not_supported: 422, region_not_supported: 422,
  region_required: 422, account_mismatch: 409, account_exists: 409, account_disconnected: 409, provider_unavailable: 503, provider_error: 502, authorization_rejected: 400,
  credential_missing: 502, state_invalid: 400, state_expired: 400, state_used: 400, invalid_request: 400, authorization_denied: 400, redirect_mismatch: 400, invalid_input: 422,
}
const fail = (code: string): PublicError => new PublicError(code, ACCOUNT_PUBLIC_STATUS[code] ?? 400)

const b64url = (b: Buffer): string => b.toString('base64url')
const randomOf = (deps: AccountDeps, bytes: number): Buffer => (deps.random ?? randomBytes)(bytes)
const nowOf = (deps: AccountDeps): Date => (deps.now ?? (() => new Date()))()

/** Catalog of the registered providers, from their manifests. */
export function listProvidersCore(deps: Pick<AccountDeps, 'catalog'>): ProviderDto[] {
  return deps.catalog.providers.map((p) => toProviderDto(p.manifest, p.connectable))
}

export async function listAccountsCore(deps: Pick<AccountDeps, 'db' | 'vault'>, ctx: Ctx): Promise<AccountsOverviewDto> {
  const rows = await listAccountSummaries(deps.db, ctx.workspace.id)
  const failure = deps.vault.failure
  return { accounts: rows.map(toAccountDto), vault: { configured: failure === null, code: failure } }
}

export async function getAccountCore(deps: Pick<AccountDeps, 'db'>, ctx: Ctx, accountId: string): Promise<AccountDto> {
  const row = await getAccountSummary(deps.db, ctx.workspace.id, accountId)
  if (!row) throw fail('not_found')
  return toAccountDto(row)
}

/** The scope of an account whose external id is not known yet (a new connection): a placeholder unique to the attempt, never stored. */
const pendingScope = (providerKey: string, environment: AccountScope['environment'], region: string | null, accountId: string): AccountScope => ({
  providerKey, externalAccountId: `new-${accountId}`, region, environment, credentialRef: null, grantedScopes: [],
})

const manifestOf = (deps: Pick<AccountDeps, 'catalog'>, key: string): CapabilityManifest | undefined => deps.catalog.registry.list().find((m) => m.key === key)

const providerFailure = (error: AdapterError): PublicError => fail(error.code === 'unavailable' || error.code === 'rate_limited' ? 'provider_unavailable' : error.code === 'validation_rejected' ? 'authorization_rejected' : 'provider_error')

/**
 * Starts an authorisation: validates the choice against the provider's manifest, stores the attempt (state hash, sealed PKCE verifier, bound to workspace,
 * user, session and provider, 10 minutes, single use) and returns ONLY the authorisation URL. Refuses when the credential key is missing.
 */
export async function beginAccountAuthCore(deps: AccountDeps, ctx: Ctx, input: z.output<typeof beginAccountAuthInput>): Promise<BeginAccountAuthResultDto> {
  if (!ctx.sessionId) throw fail('invalid_request')
  if (deps.vault.failure) throw fail(deps.vault.failure)
  const provider = deps.catalog.get(input.providerKey)
  const manifest = provider && manifestOf(deps, input.providerKey)
  if (!provider || !manifest) throw fail('provider_not_found')
  if (!provider.connectable) throw fail('provider_not_connectable')
  if (!environmentAllowed(manifest.environments, input.environment)) throw fail('environment_not_supported')
  const region = input.region ?? null
  if (region !== null && manifest.regions.length > 0 && !manifest.regions.includes(region)) throw fail('region_not_supported')
  if (region === null && manifest.requiresRegion) throw fail('region_required')
  if (input.reconnectAccountId) {
    const existing = await loadAccountForAdapter(deps.db, ctx.workspace.id, input.reconnectAccountId)
    if (!existing) throw fail('not_found')
    if (existing.providerKey !== input.providerKey || existing.environment !== input.environment) throw fail('account_mismatch')
  }
  const state = b64url(randomOf(deps, 32))
  const verifier = b64url(randomOf(deps, 48))
  const challenge = b64url(createHash('sha256').update(verifier, 'utf8').digest())
  const redirectUri = deps.redirectUri()
  const now = nowOf(deps)
  const attempt = await createOAuthAttempt(deps.db, deps.keyring, {
    workspaceId: ctx.workspace.id, userId: ctx.userId, sessionId: ctx.sessionId, providerKey: input.providerKey, environment: input.environment, region,
    label: input.label ?? null, reconnectAccountId: input.reconnectAccountId ?? null, redirectUri, state, verifier, now,
  })
  const adapter = provider.create(deps.vault.forAccount({ workspaceId: ctx.workspace.id, accountId: attempt.accountId }))
  const existing = input.reconnectAccountId ? await loadAccountForAdapter(deps.db, ctx.workspace.id, input.reconnectAccountId) : null
  const scope = existing
    ? { ...pendingScope(input.providerKey, input.environment, region, attempt.accountId), externalAccountId: existing.externalAccountId }
    : pendingScope(input.providerKey, input.environment, region, attempt.accountId)
  const context: AccountContext = { accountId: attempt.accountId, scope, now: () => now }
  const start = await callOperation(adapter, 'auth.begin', context, { redirectUri, state, codeChallenge: challenge, scopes: [...manifest.auth.scopes] })
  if (!start.ok) throw providerFailure(start.error)
  // The adapter must have used OUR state: anything else would break the callback check, so it is refused here.
  if (start.value.state !== state) throw fail('provider_error')
  return { authorizationUrl: start.value.authorizationUrl }
}

export type CallbackQuery = { code?: string | null; state?: string | null; error?: string | null }
export type CallbackResult = { ok: true; accountId: string; reconnected: boolean } | { ok: false; code: string }

const SAFE_VALUE = /^[\x21-\x7e]{1,2000}$/

/**
 * The OAuth callback. Order: shape checks, vault configured, CONSUME the state (workspace, user, session, expiry, single use, constant-time hash compare),
 * redirect URI equals the configured one, `auth.complete` through `callOperation`, the grant's credential must be in the vault, one `auth.health`, then
 * ONE transaction creates or updates the account (+ audit). Every failure is a fixed code; the code, state and verifier are never logged, stored or echoed.
 * The environment is the owner's choice from `beginAccountAuth` (validated against the manifest, bound to the state): never read from the request.
 */
export async function completeOAuthCallbackCore(deps: AccountDeps, ctx: Ctx, query: CallbackQuery): Promise<CallbackResult> {
  const bad = (code: string): CallbackResult => ({ ok: false, code })
  if (!ctx.sessionId) return bad('invalid_request')
  const state = query.state ?? ''
  if (!SAFE_VALUE.test(state) || state.length < 16 || state.length > 200) return bad('invalid_request')
  if (deps.vault.failure) return bad(deps.vault.failure)
  const now = nowOf(deps)
  const consumed = await consumeOAuthAttempt(deps.db, deps.keyring, { workspaceId: ctx.workspace.id, userId: ctx.userId, sessionId: ctx.sessionId, state, now })
  if (!consumed.ok) return bad(consumed.code)
  const { attempt } = consumed
  // A denial by the owner at the provider: the state is burnt (above) and nothing is stored.
  if (query.error) return bad('authorization_denied')
  const code = query.code ?? ''
  if (!SAFE_VALUE.test(code)) return bad('invalid_request')
  if (attempt.redirectUri !== deps.redirectUri()) return bad('redirect_mismatch')
  const provider = deps.catalog.get(attempt.providerKey)
  const manifest = provider && manifestOf(deps, attempt.providerKey)
  if (!provider || !manifest || !environmentAllowed(manifest.environments, attempt.environment)) return bad('provider_not_found')
  const scopeOf = { workspaceId: ctx.workspace.id, accountId: attempt.accountId }
  const existing = attempt.reconnect ? await loadAccountForAdapter(deps.db, ctx.workspace.id, attempt.accountId) : null
  if (attempt.reconnect && !existing) return bad('not_found')
  // A reconnect must never overwrite the credential the account has NOW: the grant is stored before the identity is checked (`connectAccount`), so an
  // adapter that reused the reference (or a wrong provider account) would otherwise destroy a working credential. Writes to that reference are refused.
  const liveRef = existing?.credentialRef ?? null
  const accountVault = deps.vault.forAccount(scopeOf)
  const adapter = provider.create(liveRef === null ? accountVault : { read: accountVault.read, write: async (ref, secrets) => (ref === liveRef ? { ok: false, code: 'credential_invalid' } : accountVault.write(ref, { ...secrets, scopes: [...secrets.scopes] })) })
  const base = existing
    ? { ...pendingScope(attempt.providerKey, attempt.environment, attempt.region, attempt.accountId), externalAccountId: existing.externalAccountId }
    : pendingScope(attempt.providerKey, attempt.environment, attempt.region, attempt.accountId)
  const grantResult = await callOperation(adapter, 'auth.complete', { accountId: attempt.accountId, scope: base, now: () => now }, { code, state, redirectUri: attempt.redirectUri, codeVerifier: attempt.verifier })
  if (!grantResult.ok) return bad(providerFailure(grantResult.error).message)
  const grant = grantResult.value
  // From here the adapter has stored a credential under `grant.credentialRef`. Whatever fails below, that blob is removed unless the account points at it
  // (a reconnect keeps the credential it had; a new account's blob belongs to nothing).
  const cleanup = () => removeCredentialIfUnreferenced(deps.db, scopeOf, grant.credentialRef).catch((error: unknown) => void toPublicError('oauthCredentialCleanup', error)) // logged (name and code only); the hourly orphan purge is the backstop
  try {
    // The adapter stores the credential in the vault under the reference it returns; a grant without one cannot be used.
    if (!(await deps.vault.has(scopeOf, grant.credentialRef))) return bad('credential_missing')
    const checkScope: AccountScope = { ...base, externalAccountId: grant.externalAccountId, region: grant.region ?? attempt.region, credentialRef: grant.credentialRef, grantedScopes: [...grant.grantedScopes] }
    const health = await callOperation(adapter, 'auth.health', { accountId: attempt.accountId, scope: checkScope, now: () => now }, {})
    const account = await connectAccount(deps.db, {
      workspaceId: ctx.workspace.id, actor: { type: 'user', userId: ctx.userId },
      attempt: { accountId: attempt.accountId, reconnect: attempt.reconnect, providerKey: attempt.providerKey, environment: attempt.environment, region: attempt.region, label: attempt.label },
      // Dates from the adapter are untrusted: an invalid one is treated as absent (no expiry; the check time falls back to our clock).
      grant: { credentialRef: grant.credentialRef, externalAccountId: grant.externalAccountId, region: grant.region, grantedScopes: grant.grantedScopes, accessExpiresAt: parseAdapterInstant(grant.accessExpiresAt) },
      manifest: JSON.parse(JSON.stringify(manifest)) as Record<string, unknown>,
      displayName: attempt.label ?? defaultAccountLabel(manifest.displayName, attempt.environment),
      health: health.ok ? { status: health.value.status, reason: health.value.reason, checkedAt: parseAdapterInstant(health.value.checkedAt) ?? now } : null,
      now,
    })
    return { ok: true, accountId: account.id, reconnected: attempt.reconnect }
  } catch (error) {
    await cleanup()
    if (error instanceof AccountError) return bad(error.code)
    throw error
  }
}

const toManage = (r: Awaited<ReturnType<typeof setAccountEnabled>>): ManageAccountResultDto =>
  r.ok ? { ok: true, account: toAccountDto(r.account) } : r.code === 'version_conflict' ? { ok: false, code: 'version_conflict', latest: toAccountDto(r.latest) } : { ok: false, code: r.code }

export async function setAccountEnabledCore(deps: Pick<AccountDeps, 'db'>, ctx: Ctx, input: z.output<typeof setAccountEnabledInput>): Promise<ManageAccountResultDto> {
  return toManage(await setAccountEnabled(deps.db, { workspaceId: ctx.workspace.id, userId: ctx.userId, accountId: input.accountId, enabled: input.enabled, expectedVersion: input.expectedVersion }))
}

/** Revokes locally (credential deleted, writes disabled); remote listings are NOT ended. The acknowledgement is required by the schema and recorded. */
export async function disconnectAccountCore(deps: Pick<AccountDeps, 'db'>, ctx: Ctx, input: z.output<typeof disconnectAccountInput>): Promise<ManageAccountResultDto> {
  if (input.acknowledgeRemoteListingsRemain !== true) throw fail('invalid_input')
  return toManage(await disconnectAccount(deps.db, { workspaceId: ctx.workspace.id, userId: ctx.userId, accountId: input.accountId, expectedVersion: input.expectedVersion, acknowledged: true }))
}

/** Queues `account.check_health` for the worker (web never calls a provider for this). One pending check per account. */
export async function checkAccountHealthCore(deps: Pick<AccountDeps, 'db'>, ctx: Ctx, accountId: string): Promise<CheckAccountHealthResultDto> {
  const account = await loadAccountForAdapter(deps.db, ctx.workspace.id, accountId)
  if (!account) throw fail('not_found')
  if (account.credentialRef === null) throw fail('account_disconnected')
  await deps.db.transaction((tx) =>
    enqueueJob(tx, {
      workspaceId: ctx.workspace.id, task: 'account.check_health', payload: { workspaceId: ctx.workspace.id, accountId }, queueName: listingQueueName(accountId),
      jobKey: `account-health:${accountId}`, keyMode: 'preserve_run_at', entity: { type: 'marketplace_account', id: accountId },
    }),
  )
  return { queued: true }
}
