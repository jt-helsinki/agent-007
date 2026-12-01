// The mock provider's capability manifest (task M02): a realistic, FULL provider (every operation) that exists only in the
// `mock` environment. The second mock with different capabilities is M06.
import { ADAPTER_OPERATIONS, type CapabilityManifest } from '../index.ts'

export const MOCK_PROVIDER_KEY = 'mock'

export function mockManifest(overrides: Partial<CapabilityManifest> = {}): CapabilityManifest {
  return {
    schemaVersion: 1,
    key: MOCK_PROVIDER_KEY,
    version: '1.0.0',
    displayName: 'Mock marketplace',
    description: 'In-memory, deterministic provider for tests and local development. No network.',
    operations: [...ADAPTER_OPERATIONS],
    environments: ['mock'],
    regions: ['EU', 'US'],
    requiresRegion: false,
    accountFields: [{ key: 'shop_name', label: 'Shop name', kind: 'text', required: false }],
    auth: { methods: ['oauth2_pkce'], scopes: ['listings.write', 'orders.read'], refreshableTokens: true },
    listing: { modes: ['fixed_price'], requiresCategory: true, requiresCondition: true, nativeIdempotency: true, inventoryUpdate: true },
    limits: {
      titleMaxLength: 80,
      descriptionMaxLength: 5000,
      quantityMin: 0,
      quantityMax: 999,
      currencies: ['EUR', 'USD'],
      images: { max: 12, maxBytes: 10_000_000, mimeTypes: ['image/jpeg', 'image/png'] },
      video: { max: 0, maxBytes: 1, mimeTypes: [] },
    },
    taxonomy: { lookup: 'search', requiredAttributes: true, conditions: true, policyKinds: ['shipping', 'returns'] },
    orders: { polling: true, webhookTopics: [], maxPageSize: 50, buyerData: 'minimal' },
    rateLimits: { requestsPerSecond: 10 },
    ...overrides,
  }
}
