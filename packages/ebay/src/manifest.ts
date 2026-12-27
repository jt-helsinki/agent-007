// The eBay capability manifest (task E02, owner decisions on #49). Every value is either documented in eBay's official OpenAPI contracts, or is an ADAPTER-SIDE
// bound marked "[adapter]" below (the contracts state no value; the adapter refuses beyond it so a draft fails locally instead of at the provider).
// docs/ebay-adapter.md lists every one with its [D] or [U] tag.
import { CURRENCY_EXPONENTS } from '@marketplace/domain'
import type { CapabilityManifest } from '@marketplace/integrations'
import type { EbayEnvironment } from './http.ts'

export const EBAY_PROVIDER_KEY = 'ebay'

/** Owner decision: least privilege. No policy edit, shipping, refund, payment or finances scope; identity only the basic read-only one. */
export const EBAY_SCOPES = [
  'https://api.ebay.com/oauth/api_scope/sell.inventory',
  'https://api.ebay.com/oauth/api_scope/sell.account.readonly',
  'https://api.ebay.com/oauth/api_scope/sell.fulfillment.readonly',
  // Owner decision 2026-12-27: the eBay user id identifies the seller (reconnect check). Only the user id is ever read from the answer.
  'https://api.ebay.com/oauth/api_scope/commerce.identity.readonly',
] as const
/** Taxonomy calls use an APPLICATION token (client credentials) with this base scope ([D] the taxonomy contract's `clientCredentials` flow). */
export const EBAY_APP_SCOPE = 'https://api.ebay.com/oauth/api_scope'

/** `taxonomy.get_conditions` is a static list (the Metadata API that filters by category is not in the contracts): see docs/ebay-adapter.md. */
export const EBAY_OPERATIONS = [
  'auth.begin', 'auth.complete', 'auth.refresh', 'auth.health',
  'listing.validate',
  'taxonomy.search_categories', 'taxonomy.get_category', 'taxonomy.get_attributes', 'taxonomy.get_conditions', 'taxonomy.get_policies',
  'listing.create', 'listing.update', 'listing.end', 'listing.relist', 'listing.get', 'listing.list', 'listing.set_price', 'listing.set_quantity',
  'orders.list', 'orders.get',
  'reconcile.listings', 'reconcile.orders',
] as const

/**
 * The marketplaces the account form offers. The contracts name only EBAY_US, EBAY_CA and EBAY_GB; EBAY_DE and EBAY_FI come from docs/ebay-prerequisites.md.
 * Whether the Inventory API publishes to each is [U]. The adapter accepts any well-formed id from the account, so this list is a menu, not a validation.
 */
export const EBAY_MARKETPLACES = ['EBAY_US', 'EBAY_CA', 'EBAY_GB', 'EBAY_DE', 'EBAY_FI'] as const

/** `getOrders` `limit` is at most 200 ([D] getOrders). Inventory items per page 1 to 200 ([D] getInventoryItems). */
export const EBAY_ORDER_PAGE_SIZE = 200
export const EBAY_ITEM_PAGE_SIZE = 100
/** [adapter] The contracts give no title length (eBay's own is 80, [U]); description is [D] 500000 characters including markup (`listingDescription`). */
export const EBAY_TITLE_MAX = 80
export const EBAY_DESCRIPTION_MAX = 500_000
/** [adapter] Quantity 1 to 9999. 0 gives an out-of-stock listing ([D] prerequisites), so the core ends a listing instead (S03). */
export const EBAY_QUANTITY_MIN = 1
export const EBAY_QUANTITY_MAX = 9999
/** "up to 24 pictures" ([D] Product.imageUrls). Formats are [D] createImageFromFile; the byte limit is "an example, not firm" ([D] docs/ebay-prerequisites.md). */
export const EBAY_IMAGE_MAX = 24
export const EBAY_IMAGE_MAX_BYTES = 12 * 1024 * 1024
export const EBAY_IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const

/** `environments` are the ones whose keyset is configured: the account form never offers an environment the server cannot reach. */
export function ebayManifest(environments: readonly EbayEnvironment[], overrides: Partial<CapabilityManifest> = {}): CapabilityManifest {
  return {
    schemaVersion: 1,
    key: EBAY_PROVIDER_KEY,
    version: '0.1.0',
    displayName: 'eBay',
    description: 'eBay Inventory, Account, Fulfillment, Taxonomy and Media APIs for one seller. Built against a local fake of the official contracts; not tested against eBay yet.',
    operations: [...EBAY_OPERATIONS],
    environments: [...environments],
    regions: [...EBAY_MARKETPLACES],
    requiresRegion: true,
    accountFields: [],
    // PKCE is not documented for eBay ([U]): plain authorization code with a RuName.
    auth: { methods: ['oauth2'], scopes: [...EBAY_SCOPES], refreshableTokens: true },
    // The Inventory API has no idempotency key: the adapter recovers a create by reading the offers of the SKU.
    listing: { modes: ['fixed_price'], requiresCategory: true, requiresCondition: true, nativeIdempotency: false, inventoryUpdate: true },
    limits: {
      titleMaxLength: EBAY_TITLE_MAX,
      descriptionMaxLength: EBAY_DESCRIPTION_MAX,
      quantityMin: EBAY_QUANTITY_MIN,
      quantityMax: EBAY_QUANTITY_MAX,
      // The currency follows the marketplace (checked by eBay at write time, [U] which pairs): every currency the domain knows may be offered.
      currencies: Object.keys(CURRENCY_EXPONENTS) as CapabilityManifest['limits']['currencies'],
      images: { max: EBAY_IMAGE_MAX, maxBytes: EBAY_IMAGE_MAX_BYTES, mimeTypes: [...EBAY_IMAGE_TYPES] },
      video: { max: 0, maxBytes: 1, mimeTypes: [] },
    },
    taxonomy: { lookup: 'search', requiredAttributes: true, conditions: true, policyKinds: ['payment', 'fulfilment', 'returns', 'location'] },
    // Polling only (the account-deletion endpoint is not built: owner decision #170).
    orders: { polling: true, webhookTopics: [], maxPageSize: EBAY_ORDER_PAGE_SIZE, buyerData: 'minimal' },
    // Per-keyset limits are shown only in the developer portal ([U], docs/ebay-prerequisites.md section 8): no hint is claimed.
    rateLimits: {},
    ...overrides,
  }
}
