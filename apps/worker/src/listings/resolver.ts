// How the worker obtains an adapter for a marketplace account (task M05). The credential vault and the provider catalogue are M03; until then the
// worker only knows this interface, and tests fill it with the M02 mock. No resolver (the production default for now) means: a listing command is
// refused with `adapter_unavailable` and nothing is called.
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
