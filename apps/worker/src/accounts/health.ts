// Connection health (task M03): `auth.health` through `callOperation`, written to the account (health, fixed reason, check time, `last_sync_at` on success).
// A token near expiry is refreshed first; an `auth_expired` answer triggers ONE refresh and ONE repeat, then the verdict stands (`reauth_required`).
// Nothing here logs or stores provider text: reasons are fixed machine codes.
import { loadAccountForAdapter, recordAccountHealth } from '@marketplace/db'
import { needsRefresh, parseAdapterInstant } from '@marketplace/domain'
import { callOperation, type AccountContext } from '@marketplace/integrations'
import { refreshAccountCredential, scopeOfAccount } from './refresh.ts'
import { nowOf, type AccountRuntime } from './runtime.ts'

export type HealthOutcome =
  | { kind: 'recorded'; status: 'healthy' | 'degraded' | 'failing' | 'reauth_required' }
  | { kind: 'disconnected' }
  /** The account was reconnected or refreshed while the check ran: the result was dropped. */
  | { kind: 'superseded' }
  | { kind: 'vault_unavailable' }
  | { kind: 'rate_limited'; retryAfterSeconds: number | undefined }

export async function checkAccountHealthNow(rt: AccountRuntime, input: { workspaceId: string; accountId: string; correlationId?: string | null; signal?: AbortSignal }): Promise<HealthOutcome> {
  const now = nowOf(rt)
  let account = await loadAccountForAdapter(rt.db, input.workspaceId, input.accountId)
  if (!account || account.credentialRef === null) return { kind: 'disconnected' }
  if (rt.vault.failure) return { kind: 'vault_unavailable' }
  const provider = rt.catalog.get(account.providerKey)
  if (!provider) {
    const r = await record(rt, input, account.credentialRef, 'failing', 'provider_unavailable', undefined, now)
    return outcomeOf(r, 'failing')
  }
  const base = { workspaceId: input.workspaceId, accountId: input.accountId, ...(input.correlationId ? { correlationId: input.correlationId } : {}) }
  if (needsRefresh(account.accessExpiresAt?.getTime() ?? null, now.getTime())) {
    await refreshAccountCredential(rt, { ...base, force: false })
    account = (await loadAccountForAdapter(rt.db, input.workspaceId, input.accountId)) ?? account
    if (account.credentialRef === null) return { kind: 'disconnected' }
  }
  const adapterFor = (_a: NonNullable<typeof account>) => provider.create(rt.vault.forAccount({ workspaceId: input.workspaceId, accountId: input.accountId }))
  const ctxFor = (a: NonNullable<typeof account>): AccountContext => ({ accountId: a.id, scope: scopeOfAccount(a), now: () => now, ...(input.signal ? { signal: input.signal } : {}) })
  let result = await callOperation(adapterFor(account), 'auth.health', ctxFor(account), {})
  if (!result.ok && result.error.code === 'auth_expired') {
    const outcome = await refreshAccountCredential(rt, { ...base, force: true })
    if (outcome === 'refreshed') {
      account = (await loadAccountForAdapter(rt.db, input.workspaceId, input.accountId)) ?? account
      result = await callOperation(adapterFor(account), 'auth.health', ctxFor(account), {})
    }
  }
  // The reference the check RAN against: the write is fenced on it.
  const ref = account.credentialRef!
  const write = async (status: 'healthy' | 'degraded' | 'failing' | 'reauth_required', reason: string | null, accessExpiresAt: Date | null | undefined, checkedAt: Date): Promise<HealthOutcome> =>
    outcomeOf(await record(rt, input, ref, status, reason, accessExpiresAt, checkedAt), status)
  if (result.ok) {
    const h = result.value
    // Dates from the adapter are untrusted: an invalid one is treated as absent (the check time falls back to our clock; no expiry is written).
    const expires = h.accessExpiresAt === null || h.accessExpiresAt === undefined ? null : parseAdapterInstant(h.accessExpiresAt)
    return write(h.status, h.reason, expires, parseAdapterInstant(h.checkedAt) ?? now)
  }
  switch (result.error.code) {
    case 'auth_expired':
      return write('reauth_required', 'token_expired', undefined, now)
    case 'rate_limited':
      return { kind: 'rate_limited', retryAfterSeconds: result.error.retryAfterSeconds }
    case 'unavailable':
      return write('failing', 'provider_unavailable', undefined, now)
    default:
      return write('failing', 'provider_error', undefined, now)
  }
}

const outcomeOf = (written: 'recorded' | 'superseded' | 'disconnected', status: 'healthy' | 'degraded' | 'failing' | 'reauth_required'): HealthOutcome =>
  written === 'recorded' ? { kind: 'recorded', status } : { kind: written }

async function record(rt: AccountRuntime, input: { workspaceId: string; accountId: string; correlationId?: string | null }, credentialRef: string, status: 'healthy' | 'degraded' | 'failing' | 'reauth_required', reason: string | null, accessExpiresAt: Date | null | undefined, checkedAt: Date): Promise<'recorded' | 'superseded' | 'disconnected'> {
  const r = await recordAccountHealth(rt.db, {
    workspaceId: input.workspaceId, accountId: input.accountId, credentialRef, status, reason, checkedAt, ...(accessExpiresAt === undefined ? {} : { accessExpiresAt }), ...(input.correlationId ? { correlationId: input.correlationId } : {}),
  })
  return r.code
}
