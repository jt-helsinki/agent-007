// The Etsy capability manifest (task E04, decisions #131 to #135). Every value is either documented in Etsy's official Open API v3
// specification or the pages cited in docs/etsy-prerequisites.md, or is an ADAPTER-SIDE bound marked "[adapter]" below (Etsy publishes
// no value; the adapter refuses beyond it so a draft fails locally instead of at the provider). docs/etsy-adapter.md lists every one.
import { CURRENCY_EXPONENTS } from '@marketplace/domain'
import type { CapabilityManifest } from '@marketplace/integrations'

export const ETSY_PROVIDER_KEY = 'etsy'

/** Decision #132: minimal scopes. No `listings_d` (never delete), no `shops_w` (never create or edit profiles), no `transactions_w`. */
export const ETSY_SCOPES = ['shops_r', 'listings_r', 'listings_w', 'transactions_r'] as const

export const ETSY_OPERATIONS = [
  'auth.begin', 'auth.complete', 'auth.refresh', 'auth.health',
  'listing.validate',
  'taxonomy.search_categories', 'taxonomy.get_category', 'taxonomy.get_attributes', 'taxonomy.get_policies',
  'listing.create', 'listing.update', 'listing.end', 'listing.relist', 'listing.get', 'listing.list', 'listing.set_price', 'listing.set_quantity',
  'orders.list', 'orders.get',
  'reconcile.listings', 'reconcile.orders',
] as const

/** Receipts per page: `getShopReceipts` `limit` is 1 to 100 (spec). Listings per page: `getListingsByShop` `limit` 1 to 100 (spec). */
export const ETSY_PAGE_SIZE = 100
/** [adapter] Etsy's spec states no title or description length; these bounds are the adapter's, Etsy may refuse earlier (mapped to validation_rejected). */
export const ETSY_TITLE_MAX = 140
export const ETSY_DESCRIPTION_MAX = 10_000
/** [adapter] The spec gives no quantity bounds. 0 through the inventory endpoint is unverified, so the core ends a listing instead (S03). */
export const ETSY_QUANTITY_MIN = 1
export const ETSY_QUANTITY_MAX = 999
/** `image_ids` "can include up to 20 images" (spec). Formats and byte size are not documented: [adapter] JPEG and PNG, 10 MiB. */
export const ETSY_IMAGE_MAX = 20
export const ETSY_IMAGE_MAX_BYTES = 10 * 1024 * 1024
export const ETSY_IMAGE_TYPES = ['image/jpeg', 'image/png'] as const

export function etsyManifest(overrides: Partial<CapabilityManifest> = {}): CapabilityManifest {
  return {
    schemaVersion: 1,
    key: ETSY_PROVIDER_KEY,
    version: '0.1.0',
    displayName: 'Etsy',
    description: 'Etsy Open API v3 for one seller shop (Seller App). Built against a local fake of the official API; not tested against Etsy yet.',
    operations: [...ETSY_OPERATIONS],
    // No sandbox exists (docs/etsy-prerequisites.md section 3): the only environment is the live shop. Tests use the in-process fake.
    environments: ['production'],
    regions: [],
    requiresRegion: false,
    accountFields: [],
    auth: { methods: ['oauth2_pkce'], scopes: [...ETSY_SCOPES], refreshableTokens: true },
    // No idempotency key exists for any write (spec): the adapter recovers creates by marker and SKU (decision #135).
    listing: { modes: ['fixed_price'], requiresCategory: true, requiresCondition: false, nativeIdempotency: false, inventoryUpdate: true },
    limits: {
      titleMaxLength: ETSY_TITLE_MAX,
      descriptionMaxLength: ETSY_DESCRIPTION_MAX,
      quantityMin: ETSY_QUANTITY_MIN,
      quantityMax: ETSY_QUANTITY_MAX,
      // A listing is priced in its SHOP's currency (checked against the shop at validation); every currency the domain knows may be a shop currency.
      currencies: Object.keys(CURRENCY_EXPONENTS) as CapabilityManifest['limits']['currencies'],
      images: { max: ETSY_IMAGE_MAX, maxBytes: ETSY_IMAGE_MAX_BYTES, mimeTypes: [...ETSY_IMAGE_TYPES] },
      video: { max: 0, maxBytes: 1, mimeTypes: [] },
    },
    // Seller taxonomy is one tree (`getSellerTaxonomyNodes`); Etsy has no condition field; policies: shipping and processing profiles, return policies.
    taxonomy: { lookup: 'tree', requiredAttributes: true, conditions: false, policyKinds: ['shipping', 'fulfilment', 'returns'] },
    // Polling only (webhooks for Seller Apps are unverified; decision deferred to E05/E06).
    orders: { polling: true, webhookTopics: [], maxPageSize: ETSY_PAGE_SIZE, buyerData: 'minimal' },
    // Per-app limits are shown only in the developer portal (docs/etsy-prerequisites.md section 11): no hint is claimed.
    rateLimits: {},
    ...overrides,
  }
}
