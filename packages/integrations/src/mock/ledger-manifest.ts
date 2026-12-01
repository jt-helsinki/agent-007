// The SECOND mock provider's capability manifest (task M06): a deliberately SMALL provider that differs from the full mock in
// capabilities, limits and behaviour, to prove that a provider is described by its manifest alone. API-key auth (no OAuth flow, no
// refresh), no taxonomy (no categories, no conditions), no update-in-place, no relist, no orders at all, GBP and SEK only, quantities
// 1 to 50, JPEG only, a non-native idempotency story and a different revision scheme (`ledger-0001`).
import { type CapabilityManifest } from '../index.ts'

export const LEDGER_PROVIDER_KEY = 'mock_ledger'

export const LEDGER_OPERATIONS = ['auth.health', 'listing.validate', 'listing.create', 'listing.get', 'listing.end', 'listing.set_price', 'listing.set_quantity', 'reconcile.listings'] as const

export function ledgerManifest(overrides: Partial<CapabilityManifest> = {}): CapabilityManifest {
  return {
    schemaVersion: 1,
    key: LEDGER_PROVIDER_KEY,
    version: '0.1.0',
    displayName: 'Mock ledger marketplace',
    description: 'A small in-memory provider with fewer capabilities than the full mock. No network.',
    operations: [...LEDGER_OPERATIONS],
    environments: ['mock', 'sandbox'],
    regions: [],
    requiresRegion: false,
    accountFields: [{ key: 'store_tier', label: 'Store tier', kind: 'select', required: true, options: ['basic', 'plus'] }],
    auth: { methods: ['api_key'], scopes: [], refreshableTokens: false },
    listing: { modes: ['fixed_price'], requiresCategory: false, requiresCondition: false, nativeIdempotency: false, inventoryUpdate: true },
    limits: {
      titleMaxLength: 60,
      descriptionMaxLength: 2000,
      quantityMin: 1,
      quantityMax: 50,
      currencies: ['GBP', 'SEK'],
      images: { max: 4, maxBytes: 5_000_000, mimeTypes: ['image/jpeg'] },
      video: { max: 0, maxBytes: 1, mimeTypes: [] },
    },
    taxonomy: { lookup: 'none', requiredAttributes: false, conditions: false, policyKinds: [] },
    orders: { polling: false, webhookTopics: [], maxPageSize: 1, buyerData: 'none' },
    rateLimits: { requestsPerSecond: 2 },
    ...overrides,
  }
}
