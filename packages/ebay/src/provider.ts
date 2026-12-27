// The eBay provider factory for the shared catalog (`createProviderCatalog({ extra })`, task E02). Building it needs the keysets and a media reader; the web and
// the worker build it from the environment (`ebayKeysetsFromEnv`) and register it only when a keyset exists.
import type { AccountVault, MarketplaceAdapter } from '@marketplace/integrations'
import type { ProviderFactory } from '@marketplace/integrations/providers'
import { createEbayAdapter, createEbayShared, type EbayAdapterDeps, type EbayStores } from './adapter.ts'
import { ebayManifest } from './manifest.ts'

type EbayFactory = Omit<ProviderFactory, 'connectable'> // the catalog derives `connectable` from the manifest

/** `stores` makes the idempotency records persistent; without it they live in memory for the life of the provider object. */
export type EbayProviderOptions = Omit<EbayAdapterDeps, 'vault' | 'shared'> & { readonly stores?: EbayStores }

export function createEbayProviderFactory(options: EbayProviderOptions): EbayFactory {
  const { stores, ...deps } = options
  const environments = (['sandbox', 'production'] as const).filter((e) => deps.keysets[e] !== undefined)
  if (environments.length === 0) throw new Error('createEbayProviderFactory needs at least one keyset')
  const shared = createEbayShared(stores) // one application-token cache, one taxonomy cache and one outcome store for every account of this provider object
  const manifest = deps.manifest ?? ebayManifest(environments)
  return {
    manifest,
    create: (vault: AccountVault): MarketplaceAdapter => createEbayAdapter({ ...deps, vault, shared, manifest }),
  }
}
