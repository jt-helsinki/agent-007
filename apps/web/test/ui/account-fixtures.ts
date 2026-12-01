// Fixtures and the fake server layer of the Marketplace accounts tests (task M03).
import { vi } from 'vitest'
import type { AccountsApi } from '../../src/lib/accounts-api'
import type { AccountDto, AccountsOverviewDto, ProviderDto } from '../../src/server/account-dto'

export const ID_A = '11111111-1111-4111-8111-111111111111'
export const ID_B = '22222222-2222-4222-8222-222222222222'
export const ID_C = '33333333-3333-4333-8333-333333333333'

export const account = (over: Partial<AccountDto> = {}): AccountDto => ({
  id: ID_A, providerKey: 'mock', providerName: 'Mock Marketplace', label: 'My mock shop', environment: 'mock', region: null, enabled: false, connection: 'disabled', health: 'healthy', healthReason: null,
  lastCheckedAt: '2026-05-01T09:00:00.000Z', lastSuccessfulCheckAt: '2026-05-01T09:00:00.000Z', connectedAt: '2026-04-30T10:00:00.000Z', disconnectedAt: null, accessExpiresAt: '2026-05-01T19:00:00.000Z',
  scopes: { granted: ['listings.read', 'listings.write'], requested: ['listings.read', 'listings.write', 'orders.read'], missing: ['orders.read'] },
  capabilities: { known: true, providerVersion: '1.2.0', operations: ['auth.begin', 'auth.complete', 'listing.create', 'listing.update', 'listing.end'], listingModes: ['fixed_price'], inventoryUpdate: true, nativeIdempotency: false },
  listingCount: 4, remoteListingCount: 3, enableBlockedBy: null, version: 3, ...over,
})

export const provider = (over: Partial<ProviderDto> = {}): ProviderDto => ({
  key: 'mock', displayName: 'Mock Marketplace', description: 'A pretend marketplace for trying the app.', version: '1.2.0', environments: ['mock', 'sandbox', 'production'], regions: [], requiresRegion: false,
  authMethods: ['oauth2_pkce'], scopes: ['listings.read'], connectable: true, accountFields: [],
  capabilities: { operations: ['auth.begin', 'auth.complete', 'listing.create', 'listing.update', 'listing.end'], listingModes: ['fixed_price'], inventoryUpdate: true, ordersPolling: false }, ...over,
})
export const ledgerProvider = (): ProviderDto => provider({ key: 'mock_ledger', displayName: 'Ledger Marketplace', description: 'API key only.', authMethods: ['api_key'], environments: ['mock'], connectable: false })

export const overview = (accounts: AccountDto[] = [account()], vault: AccountsOverviewDto['vault'] = { configured: true, code: null }): AccountsOverviewDto => ({ accounts, vault })

export function fakeApi(over: Partial<AccountsApi> = {}, data: { providers?: ProviderDto[]; overview?: AccountsOverviewDto } = {}) {
  const api = {
    providers: vi.fn(async () => data.providers ?? [provider(), ledgerProvider()]),
    accounts: vi.fn(async () => data.overview ?? overview()),
    account: vi.fn(async (id: string) => (data.overview ?? overview()).accounts.find((a) => a.id === id) ?? account({ id })),
    begin: vi.fn(async () => ({ authorizationUrl: 'https://auth.example.test/authorize?x=1' })),
    setEnabled: vi.fn(async ({ accountId }: { accountId: string }) => ({ ok: true as const, account: account({ id: accountId, enabled: true, connection: 'connected', version: 4 }) })),
    disconnect: vi.fn(async ({ accountId }: { accountId: string }) => ({ ok: true as const, account: account({ id: accountId, connection: 'disconnected', enabled: false, health: 'reauth_required', healthReason: 'disconnected', version: 4 }) })),
    checkHealth: vi.fn(async () => ({ queued: true as const })),
    ...over,
  }
  return api as typeof api & AccountsApi
}
