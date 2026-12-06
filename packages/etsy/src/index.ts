// @marketplace/etsy: the Etsy adapter (task E04). Built against the official Open API v3 specification and tested against an in-process fake
// of it (`@marketplace/etsy/fake`); NOT tested against Etsy and NOT registered in the web or worker (decision #131). See docs/etsy-adapter.md.
export { createEtsyAdapter, createEtsyShared, createMemoryIdempotencyStore, type EtsyAdapterDeps, type EtsyShared, type IdempotencyStore, type MediaReader } from './adapter.ts'
export { etsyManifest, ETSY_OPERATIONS, ETSY_PROVIDER_KEY, ETSY_SCOPES } from './manifest.ts'
export { createEtsyProviderFactory, type EtsyProviderOptions } from './provider.ts'
export type { EtsyAppKey, FetchLike } from './http.ts'
