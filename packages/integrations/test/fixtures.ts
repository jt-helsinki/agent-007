// Test fixtures: a made-up provider ("example"), never a real marketplace. The adapter returns canned, contract-valid results.
import type { AccountContext, CapabilityManifest, ListingDraft, MarketplaceAdapter, RemoteListing } from '../src/index.ts'
import { ADAPTER_OPERATIONS, ok } from '../src/index.ts'

export const NOW = '2026-01-15T10:00:00.000Z'
export const ACCOUNT_ID = '11111111-1111-4111-8111-111111111111'

export function manifest(overrides: Partial<CapabilityManifest> = {}): CapabilityManifest {
  return {
    schemaVersion: 1,
    key: 'example',
    version: '1.0.0',
    displayName: 'Example Market',
    description: 'A made-up provider for tests.',
    operations: [...ADAPTER_OPERATIONS],
    environments: ['mock', 'sandbox', 'production'],
    regions: ['EU', 'US'],
    requiresRegion: true,
    accountFields: [{ key: 'shop_name', label: 'Shop name', kind: 'text', required: true }, { key: 'channel', label: 'Channel', kind: 'select', required: false, options: ['a', 'b'] }],
    auth: { methods: ['oauth2_pkce'], scopes: ['listings.write', 'orders.read'], refreshableTokens: true },
    listing: { modes: ['fixed_price'], requiresCategory: true, requiresCondition: true, nativeIdempotency: false, inventoryUpdate: true },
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
    orders: { polling: true, webhookTopics: ['order.created'], maxPageSize: 100, buyerData: 'minimal' },
    rateLimits: { requestsPerSecond: 5 },
    ...overrides,
  }
}

/** A manifest with only the mandatory operation. */
export function minimalManifest(): CapabilityManifest {
  return manifest({
    operations: ['auth.health'],
    requiresRegion: false,
    regions: [],
    accountFields: [],
    auth: { methods: ['none'], scopes: [], refreshableTokens: false },
    listing: { modes: [], requiresCategory: false, requiresCondition: false, nativeIdempotency: false, inventoryUpdate: false },
    taxonomy: { lookup: 'none', requiredAttributes: false, conditions: false, policyKinds: [] },
    orders: { polling: false, webhookTopics: [], maxPageSize: 1, buyerData: 'none' },
  })
}

export const ctx = (overrides: Partial<AccountContext['scope']> = {}): AccountContext => ({
  accountId: ACCOUNT_ID,
  scope: { providerKey: 'example', externalAccountId: 'acct-1', region: 'EU', environment: 'sandbox', credentialRef: 'vault:acct-1', grantedScopes: ['listings.write'], ...overrides },
  now: () => new Date(NOW),
})

export const draft = (overrides: Partial<ListingDraft> = {}): ListingDraft => ({
  productId: '22222222-2222-4222-8222-222222222222',
  sku: 'P-1',
  mode: 'fixed_price',
  title: 'A fine lamp',
  description: 'Works.',
  price: { minor: '1999', currency: 'EUR' },
  quantity: 1,
  categoryId: 'cat-1',
  condition: 'used',
  attributes: { colour: 'red', sizes: ['s', 'm'] },
  policies: { shipping: 'ship-1' },
  images: [{ imageId: '33333333-3333-4333-8333-333333333333', mimeType: 'image/jpeg', bytes: 1000, width: 800, height: 600 }],
  video: [],
  providerFields: { gift: true },
  ...overrides,
})

export const remoteListing = (overrides: Partial<RemoteListing> = {}): RemoteListing => ({
  ref: { listingId: 'L-1', offerId: null },
  state: 'active',
  remoteRevision: 'r1',
  url: 'https://market.example/l/1',
  title: 'A fine lamp',
  price: { minor: '1999', currency: 'EUR' },
  quantity: 1,
  categoryId: 'cat-1',
  publishedAt: NOW,
  endedAt: null,
  observedAt: NOW,
  ...overrides,
})

export const order = () => ({
  externalOrderId: 'O-1',
  payment: 'paid' as const,
  cancellation: 'none' as const,
  fulfilment: 'unfulfilled' as const,
  placedAt: NOW,
  paidAt: NOW,
  updatedAt: NOW,
  total: { minor: '1999', currency: 'EUR' as const },
  lines: [{ externalLineId: 'OL-1', externalListingId: 'L-1', sku: 'P-1', title: 'A fine lamp', quantity: 1, unitPrice: { minor: '1999', currency: 'EUR' as const } }],
  buyer: { ref: 'buyer_1', countryCode: 'DE' },
})

const written = () => ok({ listing: remoteListing(), replayed: false })

/** An adapter implementing every operation with canned results. `overrides` replace single methods. */
export function exampleAdapter(overrides: Record<string, unknown> = {}, m: CapabilityManifest = manifest()): MarketplaceAdapter {
  const base = {
    manifest: m,
    checkHealth: async () => ok({ status: 'healthy' as const, checkedAt: NOW, accessExpiresAt: null, missingScopes: [], reason: null }),
    beginAuth: async (_c: unknown, i: { state: string }) => ok({ authorizationUrl: 'https://market.example/authorize', state: i.state }),
    completeAuth: async () => ok({ credentialRef: 'vault:acct-1', externalAccountId: 'acct-1', region: 'EU', grantedScopes: ['listings.write'], accessExpiresAt: NOW }),
    refreshAuth: async () => ok({ credentialRef: 'vault:acct-1', grantedScopes: ['listings.write'], accessExpiresAt: NOW }),
    validateListing: async () => ok({ valid: true, issues: [], checkedAt: NOW }),
    searchCategories: async () => ok({ items: [{ id: 'cat-1', name: 'Lamps', path: ['Home', 'Lamps'], leaf: true }], nextCursor: null }),
    getCategory: async () => ok({ id: 'cat-1', name: 'Lamps', path: ['Home', 'Lamps'], leaf: true, parentId: 'cat-0', childIds: [] }),
    getCategoryAttributes: async () => ok([{ key: 'colour', name: 'Colour', kind: 'enum' as const, required: true, multiValued: false, allowedValues: ['red'], allowCustomValues: false, maxLength: null }]),
    getConditions: async () => ok([{ code: 'used', label: 'Used' }]),
    getPolicies: async () => ok([{ id: 'ship-1', kind: 'shipping' as const, name: 'Standard', isDefault: true }]),
    createListing: async () => written(),
    updateListing: async () => written(),
    endListing: async () => written(),
    relistListing: async () => written(),
    getListing: async () => ok(remoteListing()),
    listListings: async () => ok({ items: [remoteListing()], nextCursor: null }),
    setPrice: async () => written(),
    setQuantity: async () => written(),
    listOrders: async () => ok({ items: [order()], nextCursor: null }),
    getOrder: async () => ok(order()),
    reconcileListings: async () => ok({ observedAt: NOW, items: [{ outcome: 'missing' as const, ref: { listingId: 'L-1', offerId: null } }] }),
    reconcileOrders: async () => ok({ observedAt: NOW, items: [{ outcome: 'missing' as const, externalOrderId: 'O-1' }] }),
  }
  return { ...base, ...overrides } as unknown as MarketplaceAdapter
}

/** Keeps only the methods the manifest declares. */
export function adapterFor(m: CapabilityManifest, overrides: Record<string, unknown> = {}): MarketplaceAdapter {
  const full = exampleAdapter(overrides, m) as unknown as Record<string, unknown>
  const names: Record<string, string> = {
    'auth.begin': 'beginAuth', 'auth.complete': 'completeAuth', 'auth.refresh': 'refreshAuth', 'listing.validate': 'validateListing',
    'taxonomy.search_categories': 'searchCategories', 'taxonomy.get_category': 'getCategory', 'taxonomy.get_attributes': 'getCategoryAttributes',
    'taxonomy.get_conditions': 'getConditions', 'taxonomy.get_policies': 'getPolicies', 'listing.create': 'createListing', 'listing.update': 'updateListing',
    'listing.end': 'endListing', 'listing.relist': 'relistListing', 'listing.get': 'getListing', 'listing.list': 'listListings', 'listing.set_price': 'setPrice', 'listing.set_quantity': 'setQuantity',
    'orders.list': 'listOrders', 'orders.get': 'getOrder', 'reconcile.listings': 'reconcileListings', 'reconcile.orders': 'reconcileOrders',
  }
  const out: Record<string, unknown> = { manifest: m, checkHealth: full.checkHealth }
  for (const [op, method] of Object.entries(names)) if (m.operations.includes(op as never)) out[method] = full[method]
  return out as unknown as MarketplaceAdapter
}
