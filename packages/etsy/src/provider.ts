// The Etsy provider factory for the shared catalog (`createProviderCatalog({ extra })`, task E04). Building it needs the app key and a media reader; the web and
// the worker build it in task E04a (decision #131).
import type { AccountVault, MarketplaceAdapter } from '@marketplace/integrations'
import type { ProviderFactory } from '@marketplace/integrations/providers'
import { createEtsyAdapter, createEtsyShared, type EtsyAdapterDeps, type EtsyStores } from './adapter.ts'
import { etsyManifest } from './manifest.ts'

type EtsyFactory = Omit<ProviderFactory, 'connectable'> // the catalog derives `connectable` from the manifest

/** `stores` makes the idempotency records persistent (task E04a); without it they live in memory for the life of the provider object. */
export type EtsyProviderOptions = Omit<EtsyAdapterDeps, 'vault' | 'shared'> & { readonly stores?: EtsyStores }

export function createEtsyProviderFactory(options: EtsyProviderOptions): EtsyFactory {
  const { stores, ...deps } = options
  const shared = createEtsyShared(stores) // one tree cache and one outcome store for every account of this provider object
  const manifest = deps.manifest ?? etsyManifest()
  return {
    manifest,
    create: (vault: AccountVault): MarketplaceAdapter => createEtsyAdapter({ ...deps, vault, shared, manifest }),
  }
}
