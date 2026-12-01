// How the worker obtains an adapter for a marketplace account (task M05). The production implementation is `createAccountAdapterResolver`
// (`../accounts/resolver.ts`, task M03: registered providers, credential vault, refresh-on-`auth_expired`); tests may inject their own (the M02 mock).
// A resolver that answers null, or no resolver, means: a listing command is refused with `adapter_unavailable` and nothing is called.
import type { AccountContext, MarketplaceAdapter } from '@marketplace/integrations'

/** The `marketplace_accounts` columns a resolver may use to build the adapter and the call context. No secret: `credentialRef` is a reference. */
export type AccountInfo = {
  readonly id: string
  readonly workspaceId: string
  readonly providerKey: string
  readonly externalAccountId: string
  readonly region: string | null
  readonly environment: 'mock' | 'sandbox' | 'production'
  readonly credentialRef: string | null
}

export type ResolvedAdapter = { readonly adapter: MarketplaceAdapter; readonly ctx: AccountContext }

export type ListingAdapterResolver = {
  /** Null: this worker has no adapter for the account (the command is refused, never attempted). */
  resolve(account: AccountInfo): Promise<ResolvedAdapter | null>
}
