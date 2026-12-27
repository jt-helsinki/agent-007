// @marketplace/ebay: the eBay adapter (task E02). The in-process fake of the eBay APIs is `@marketplace/ebay/fake` and is NOT exported from here.
export {
  createEbayAdapter, createEbayShared, createMemoryIdempotencyStore,
  type BoundedStore, type EbayAdapterDeps, type EbayShared, type EbayStores, type IdempotencyStore, type MediaReader, type PendingCreate, type PendingCreateStore, type RecordedOutcome,
} from './adapter.ts'
export { EBAY_API_HOSTS, EBAY_IDENTITY_HOSTS, EBAY_CONSENT_URLS, type EbayEnvironment, type FetchLike } from './http.ts'
export { EBAY_APP_SCOPE, EBAY_MARKETPLACES, EBAY_OPERATIONS, EBAY_PROVIDER_KEY, EBAY_SCOPES, ebayManifest } from './manifest.ts'
export { createEbayProviderFactory, type EbayProviderOptions } from './provider.ts'
export { createEbayFetch, EBAY_ENV_NAMES, EBAY_PRODUCTION_ENABLED, ebayKeysetsFromEnv, parsePendingCreate, parseRecordedOutcome, type EbayKeyset, type EbayKeysets } from './wiring.ts'
