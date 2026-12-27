// @marketplace/etsy: the Etsy adapter (task E04). Built against the official Open API v3 specification and tested against an in-process fake
// of it (`@marketplace/etsy/fake`); tested against Etsy only as far as docs/etsy-adapter.md (*Live check*) records, and registered in the web and worker by task E04a (decision #131). See docs/etsy-adapter.md.
export { createEtsyAdapter, createEtsyShared, createMemoryIdempotencyStore, type EtsyAdapterDeps, type EtsyShared, type EtsyStores, type IdempotencyStore, type MediaReader, type PendingCreateStore } from './adapter.ts'
export { etsyManifest, ETSY_OPERATIONS, ETSY_PROVIDER_KEY, ETSY_SCOPES } from './manifest.ts'
export { createEtsyProviderFactory, type EtsyProviderOptions } from './provider.ts'
export type { EtsyAppKey, FetchLike } from './http.ts'
export { createEtsyFetch, etsyAppKeyFromEnv, parsePendingCreate, parseRecordedOutcome, ETSY_API_KEY_ENV, ETSY_SHARED_SECRET_ENV, ETSY_API_ORIGIN } from './wiring.ts'
