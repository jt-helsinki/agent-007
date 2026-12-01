// The real `ListingAdapterResolver` (task M03): builds the adapter of a REGISTERED provider for one account, bound to an account-bound vault (the adapter
// reads its secrets only through it; the call context carries the credential REFERENCE, never a secret), refreshes a token that is about to expire
// before the call, and, when a call answers `auth_expired`, refreshes ONCE and repeats the call once (a refusal is not outcome-unknown, so repeating a
// write with the same idempotency key is safe). No loops: a second `auth_expired` is returned as it is. A provider that is not registered, a
// disconnected account or an unusable vault key resolve to null (the listing command is refused with `adapter_unavailable`, nothing is called).
import { loadAccountForAdapter } from '@marketplace/db'
import { needsRefresh } from '@marketplace/domain'
import type { AccountContext, MarketplaceAdapter } from '@marketplace/integrations'
import type { AccountInfo, ListingAdapterResolver } from '../listings/resolver.ts'
import { refreshAccountCredential, scopeOfAccount } from './refresh.ts'
import { nowOf, type AccountRuntime } from './runtime.ts'

/** Operations that are part of the authorisation itself: they are never refreshed-and-repeated. */
const NO_RETRY = new Set(['manifest', 'beginAuth', 'completeAuth', 'refreshAuth', 'checkHealth'])

export function createAccountAdapterResolver(rt: AccountRuntime): ListingAdapterResolver {
  return {
    async resolve(info: AccountInfo) {
      const provider = rt.catalog.get(info.providerKey)
      if (!provider || rt.vault.failure) return null
      let account = await loadAccountForAdapter(rt.db, info.workspaceId, info.id)
      if (!account || account.credentialRef === null) return null
      const now = nowOf(rt)
      const ids = { workspaceId: info.workspaceId, accountId: info.id }
      if (needsRefresh(account.accessExpiresAt?.getTime() ?? null, now.getTime())) {
        await refreshAccountCredential(rt, { ...ids, force: false })
        account = (await loadAccountForAdapter(rt.db, info.workspaceId, info.id)) ?? account
        if (account.credentialRef === null) return null
      }
      const inner = provider.create(rt.vault.forAccount(ids))
      const wrapped: Record<string, unknown> = { manifest: inner.manifest }
      for (const [name, fn] of Object.entries(inner as unknown as Record<string, unknown>)) {
        if (typeof fn !== 'function' || NO_RETRY.has(name)) {
          if (typeof fn === 'function') wrapped[name] = fn.bind(inner)
          continue
        }
        const call = fn as (ctx: AccountContext, input: unknown) => Promise<{ ok: boolean; error?: { code: string } }>
        wrapped[name] = async (ctx: AccountContext, input: unknown) => {
          const first = await call.call(inner, ctx, input)
          if (first.ok || first.error?.code !== 'auth_expired') return first
          const outcome = await refreshAccountCredential(rt, { ...ids, force: true, ...(ctx.requestId ? { correlationId: ctx.requestId } : {}) })
          if (outcome !== 'refreshed') return first
          const fresh = await loadAccountForAdapter(rt.db, info.workspaceId, info.id)
          if (!fresh || fresh.credentialRef === null) return first
          return call.call(inner, { ...ctx, scope: { ...ctx.scope, credentialRef: fresh.credentialRef, grantedScopes: fresh.grantedScopes } }, input)
        }
      }
      const ctx: AccountContext = { accountId: account.id, scope: scopeOfAccount(account), now: () => nowOf(rt) }
      return { adapter: wrapped as unknown as MarketplaceAdapter, ctx }
    },
  }
}
