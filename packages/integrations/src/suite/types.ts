// Types of the reusable adapter contract suite (task M02). A provider describes itself to the suite with a HARNESS: its manifest, the
// features its test sandbox can simulate, and a factory that builds a fresh, isolated fixture for every test. The mock provider
// (`@marketplace/integrations/mock`, `mockContractHarness`) simulates every feature; a real adapter's sandbox harness lists only
// what it can (the tests that need an unsupported feature are not registered, never silently passed).
import type { AccountContext, AdapterErrorCode, AdapterOperation, CapabilityManifest, ListingDraft, MarketplaceAdapter } from '../index.ts'

/** What a fixture can make happen on demand. */
export const CONTRACT_FEATURES = [
  'seed_orders',
  'auth_flow',
  'auth_expired',
  'reject_fields',
  'rate_limited',
  'unavailable',
  'internal_error',
  'timeout_after_write',
  'duplicate_order_delivery',
  'cursor_expired',
  'short_pages',
  'reconcile_item_error',
] as const
export type ContractFeature = (typeof CONTRACT_FEATURES)[number]

export type WriteOperationName = 'listing.create' | 'listing.update' | 'listing.end' | 'listing.relist' | 'listing.set_price' | 'listing.set_quantity'

/** Fault controls. Each one applies to the NEXT call of the named operation unless stated otherwise. */
export type ContractFaults = {
  /** 'timeout_after_write': the next call of this write is APPLIED remotely, but the caller gets the unknown-outcome error. */
  timeoutAfterWrite?(operation: WriteOperationName): void
  /** 'rate_limited': the next call of `operation` is limited, and the provider stays limited until `waitOut`. */
  rateLimited?(operation: AdapterOperation, retryAfterSeconds: number, providerMessage?: string): void
  /** Waits out a rate limit (the mock advances its clock; a sandbox may sleep). Needed with 'rate_limited'. */
  waitOut?(seconds: number): void | Promise<void>
  /** 'reject_fields': the next call of `operation` is refused with field issues. */
  rejectFields?(operation: AdapterOperation): void
  /** 'unavailable': the next call of `operation` is refused before processing. */
  unavailable?(operation: AdapterOperation, providerMessage?: string): void
  /** 'internal_error': the next call of `operation` fails unexpectedly inside the adapter. */
  internalError?(operation: AdapterOperation, providerMessage?: string): void
  /** 'auth_expired': every operation but auth fails with `auth_expired` until `auth.refresh` succeeds. */
  authExpired?(): void
  /** 'duplicate_order_delivery': every following `orders.list` page repeats an order already delivered. */
  duplicateOrderDelivery?(): void
  /** 'cursor_expired': the next `orders.list` call that carries a cursor fails as expired. */
  expireCursor?(): void
  /** 'short_pages': every following `orders.list` page holds at most `size` items. */
  shortPages?(size: number): void
  /** 'reconcile_item_error': `reconcile.*` reports an error for this one item. */
  reconcileItemError?(kind: 'listing' | 'order', id: string): void
}

export type ContractFixture = {
  readonly adapter: MarketplaceAdapter
  readonly ctx: AccountContext
  /** A draft the provider accepts for `listing.create` and `listing.validate`; a NEW sku and product id on every call. */
  validDraft(): ListingDraft
  /** 'seed_orders': makes `count` orders exist remotely, `stepSeconds` apart in `updatedAt` (0: one shared timestamp). Returns their ids. */
  seedOrders?(count: number, options?: { stepSeconds?: number }): readonly string[] | Promise<readonly string[]>
  readonly faults?: ContractFaults
  /** 'auth_flow': an authorisation code that `auth.complete` accepts. */
  readonly authCode?: string
  /** Query that matches several categories (default `a`). */
  readonly searchQuery?: string
  /** Strings that must never appear in any result or error (tokens, buyer names). */
  readonly secrets?: readonly string[]
  dispose?(): void | Promise<void>
}

export type ContractHarness = {
  readonly name: string
  readonly manifest: CapabilityManifest
  readonly features: readonly ContractFeature[]
  create(): ContractFixture | Promise<ContractFixture>
}

/** The two functions of the test framework the suite needs (vitest, jest and node:test all have them). */
export type TestApi = {
  describe(name: string, body: () => void): void
  it(name: string, body: () => void | Promise<void>): void
}

export type ContractTest = { readonly name: string; run(): Promise<void> }

export type ErrorExpectation = { readonly code: AdapterErrorCode; readonly retryable: boolean; readonly outcomeUnknown: boolean }
