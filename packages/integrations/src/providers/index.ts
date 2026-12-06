// The provider catalog the web app and the worker share (task M03). Providers are trusted code registered at start-up; this build registers the
// two MOCK providers (M02, M06) and whatever real provider factories the caller passes in `extra` (none yet: a real provider package exists, E04, but is
// not wired, decision #131). A provider is a manifest plus `create(vault)`, which builds its adapter bound to
// an account-bound credential vault. Pure: no timers, no randomness, no database, no environment. Subpath export `@marketplace/integrations/providers`.
import type { MarketplaceAdapter } from '../adapter.ts'
import { createAdapterRegistry, type AdapterRegistry } from '../registry.ts'
import type { CapabilityManifest } from '../manifest.ts'
import { unavailableVault, type AccountVault } from '../vault.ts'
import { createLedgerProvider, type LedgerProvider } from '../mock/ledger.ts'
import { createMockProvider, type MockProvider } from '../mock/provider.ts'
import { withMockVault } from './mock-vault.ts'

export { withMockVault } from './mock-vault.ts'

export type ProviderFactory = {
  readonly manifest: CapabilityManifest
  /** Builds the adapter for one account; `vault` is bound to that account. Cheap; the adapter shares the provider's (mock) remote state. */
  create(vault: AccountVault): MarketplaceAdapter
  /** True when the account can be connected through the OAuth flow (the manifest lists `auth.begin` and `auth.complete`). */
  readonly connectable: boolean
}

export type ProviderCatalog = {
  readonly registry: AdapterRegistry
  readonly providers: readonly ProviderFactory[]
  get(key: string): ProviderFactory | undefined
  /** Frozen manifest copies, in registration order. */
  manifests(): readonly CapabilityManifest[]
}

export type ProviderCatalogOptions = {
  /** Tests inject their own mock instances to script faults and read the remote state. Default: fresh ones. */
  readonly mock?: MockProvider
  readonly ledger?: LedgerProvider
  /** Real providers built by their own packages (task E04), registered after the mocks. Their keys must not repeat; `connectable` is derived from the manifest, never supplied. */
  readonly extra?: readonly Omit<ProviderFactory, 'connectable'>[]
}

export function createProviderCatalog(options: ProviderCatalogOptions = {}): ProviderCatalog {
  const mock = options.mock ?? createMockProvider()
  const ledger = options.ledger ?? createLedgerProvider()
  const connectable = (m: CapabilityManifest) => m.operations.includes('auth.begin') && m.operations.includes('auth.complete')
  const providers: ProviderFactory[] = [
    { manifest: mock.manifest, connectable: connectable(mock.manifest), create: (vault) => withMockVault(mock.adapter, vault) },
    { manifest: ledger.manifest, connectable: connectable(ledger.manifest), create: () => ledger.adapter },
    ...(options.extra ?? []).map((p) => ({ ...p, connectable: connectable(p.manifest) })),
  ]
  // Registering validates every manifest and its implemented operations once, at start-up (a wiring mistake throws here, before any account exists).
  const registry = createAdapterRegistry(providers.map((p) => p.create(unavailableVault)))
  const byKey = new Map(providers.map((p) => [p.manifest.key, p]))
  return { registry, providers, get: (key) => byKey.get(key), manifests: () => registry.list() }
}
