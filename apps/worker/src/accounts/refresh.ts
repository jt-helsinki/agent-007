// Token refresh (task M03). ONE refresher per account across web and worker (the claim lease in `marketplace_accounts`), `auth.refresh` through
// `callOperation`, the rotated credential stored by the adapter in the vault and swapped in ATOMICALLY with the account row (`commitRefresh`: new
// reference, scopes, expiry, claim released, replaced blob deleted). A refresh the provider REFUSES marks the account `reauth_required` and is never
// repeated (the owner reconnects); a transient failure releases the claim and is retried by the job with backoff, bounded by its attempts.
// INVARIANT: the provider call is bounded by REFRESH_CALL_TIMEOUT_MS, a third of REFRESH_LEASE_MS, so the claim is still ours when the call returns.
// If the commit still loses the claim (disconnect, takeover), the rotated blob the adapter stored is removed unless the account points at it.
// Outcomes are fixed words; no token, reference or provider text is logged or returned.
import { claimRefresh, commitRefresh, failRefresh, loadAccountForAdapter, releaseRefresh, removeCredentialIfUnreferenced, type AccountForAdapter } from '@marketplace/db'
import { REFRESH_CALL_TIMEOUT_MS, REFRESH_LEASE_MS, needsRefresh, parseAdapterInstant } from '@marketplace/domain'
import { callOperation, type AccountContext, type AccountScope } from '@marketplace/integrations'
import { causeOf } from '../cause.ts'
import { nowOf, type AccountRuntime } from './runtime.ts'

export const REFRESH_OUTCOMES = ['refreshed', 'not_needed', 'busy', 'disconnected', 'reauth_required', 'transient_failure', 'vault_unavailable', 'provider_unavailable'] as const
export type RefreshOutcome = (typeof REFRESH_OUTCOMES)[number]

export const scopeOfAccount = (a: AccountForAdapter): AccountScope => ({
  providerKey: a.providerKey, externalAccountId: a.externalAccountId, region: a.region, environment: a.environment, credentialRef: a.credentialRef, grantedScopes: a.grantedScopes,
})

export type RefreshInput = { workspaceId: string; accountId: string; /** Refresh even if the token is not near its expiry (the provider said `auth_expired`). */ force: boolean; correlationId?: string | null; signal?: AbortSignal }

export async function refreshAccountCredential(rt: AccountRuntime, input: RefreshInput): Promise<RefreshOutcome> {
  const now = nowOf(rt)
  const account = await loadAccountForAdapter(rt.db, input.workspaceId, input.accountId)
  if (!account || account.credentialRef === null) return 'disconnected'
  if (!input.force && !needsRefresh(account.accessExpiresAt?.getTime() ?? null, now.getTime())) return 'not_needed'
  // Without a usable key nothing can be read or written: that is an operator problem, not a verdict on the account.
  if (rt.vault.failure) return 'vault_unavailable'
  const provider = rt.catalog.get(account.providerKey)
  if (!provider) return 'provider_unavailable'
  const claim = await claimRefresh(rt.db, { workspaceId: input.workspaceId, accountId: input.accountId, now, leaseMs: REFRESH_LEASE_MS })
  if (!claim) return 'busy'
  // A refresher that waited for the claim may find the token already refreshed by the one that held it: look at the row as of the claim.
  if (!input.force && !needsRefresh(claim.accessExpiresAt?.getTime() ?? null, now.getTime())) {
    await releaseRefresh(rt.db, { workspaceId: input.workspaceId, accountId: input.accountId, claim: claim.claim })
    return 'not_needed'
  }
  const reauth = (reason: string) => failRefresh(rt.db, { workspaceId: input.workspaceId, accountId: input.accountId, claim: claim.claim, reauth: true, reason, now, ...(input.correlationId ? { correlationId: input.correlationId } : {}) })
  try {
    const scope = { workspaceId: input.workspaceId, accountId: input.accountId }
    const adapter = provider.create(rt.vault.forAccount(scope))
    const ctx: AccountContext = { accountId: account.id, scope: { ...scopeOfAccount(account), credentialRef: claim.credentialRef }, now: () => now, signal: input.signal ? AbortSignal.any([input.signal, AbortSignal.timeout(REFRESH_CALL_TIMEOUT_MS)]) : AbortSignal.timeout(REFRESH_CALL_TIMEOUT_MS) }
    const result = await callOperation(adapter, 'auth.refresh', ctx, {})
    if (!result.ok) {
      // `auth_expired` and `validation_rejected`: the provider will not accept this credential any more. Anything else (outage, rate limit, internal) may pass.
      if (result.error.code === 'auth_expired' || result.error.code === 'validation_rejected') {
        await reauth('refresh_refused')
        return 'reauth_required'
      }
      if (result.error.code === 'unsupported_capability') {
        await reauth('refresh_unsupported')
        return 'reauth_required'
      }
      await failRefresh(rt.db, { workspaceId: input.workspaceId, accountId: input.accountId, claim: claim.claim, reauth: false, reason: result.error.code, now })
      return 'transient_failure'
    }
    // The adapter stores the rotated credential under the reference it returns; without it the account would point at nothing.
    if (!(await rt.vault.has(scope, result.value.credentialRef))) {
      await reauth('refresh_not_stored')
      return 'reauth_required'
    }
    const committed = await commitRefresh(rt.db, {
      workspaceId: input.workspaceId, accountId: input.accountId, claim: claim.claim, newRef: result.value.credentialRef, grantedScopes: result.value.grantedScopes,
      accessExpiresAt: parseAdapterInstant(result.value.accessExpiresAt), now,
    })
    if (committed) return 'refreshed'
    // The claim was lost (disconnect, lease takeover): the blob the adapter just stored belongs to nothing, and after a disconnect it would be a live token.
    await removeCredentialIfUnreferenced(rt.db, scope, result.value.credentialRef)
    return 'busy'
  } catch (error) {
    // Never leave the claim behind (it would block refreshes until the lease ran out); the job retries.
    await failRefresh(rt.db, { workspaceId: input.workspaceId, accountId: input.accountId, claim: claim.claim, reauth: false, reason: 'internal', now }).catch((releaseError: unknown) => (rt.log ?? console.error)(`account refresh: could not release the claim after a failure: ${causeOf(releaseError)}`)) // logged, never silent: the lease expiry is the backstop
    throw error
  }
}
