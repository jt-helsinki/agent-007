// The Etsy provider factory for the shared catalog (`createProviderCatalog({ extra })`, task E04). Building it needs the app key and a media reader, which only the
// wiring task has (decision #131); nothing in the web or worker calls it yet.
import type { AccountVault, MarketplaceAdapter } from '@marketplace/integrations'
import type { ProviderFactory } from '@marketplace/integrations/providers'
import { createEtsyAdapter, createEtsyShared, type EtsyAdapterDeps } from './adapter.ts'
import { etsyManifest } from './manifest.ts'

type EtsyFactory = Omit<ProviderFactory, 'connectable'> // the catalog derives `connectable` from the manifest

export type EtsyProviderOptions = Omit<EtsyAdapterDeps, 'vault' | 'shared'>

export function createEtsyProviderFactory(options: EtsyProviderOptions): EtsyFactory {
  const shared = createEtsyShared() // one tree cache and one outcome store for every account of this provider object
  const manifest = options.manifest ?? etsyManifest()
  return {
    manifest,
    create: (vault: AccountVault): MarketplaceAdapter => createEtsyAdapter({ ...options, vault, shared, manifest }),
  }
}
