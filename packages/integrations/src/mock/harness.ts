// The mock provider as a harness for the reusable contract suite (task M02). It lists EVERY feature, so the full suite runs.
import type { ContractFaults, ContractFixture, ContractHarness } from '../suite/types.ts'
import { createMockProvider, MOCK_AUTH_CODE, type MockProvider, type MockProviderOptions } from './provider.ts'
import { createManualClock } from './clock.ts'
import { mockManifest } from './manifest.ts'

/** Fault controls of a mock, in the vocabulary of the suite. Exposed so tests of other code can use the same wiring. */
export function mockFaults(mock: MockProvider): ContractFaults {
  return {
    timeoutAfterWrite: (operation) => mock.scenarios.next(operation, { kind: 'timeout_after_write' }),
    rateLimited: (operation, retryAfterSeconds, providerMessage) => mock.scenarios.next(operation, { kind: 'rate_limited', retryAfterSeconds, ...(providerMessage === undefined ? {} : { providerMessage }) }),
    waitOut: (seconds) => {
      const clock = mock.clock
      if (!('advance' in clock)) throw new TypeError('waiting out a rate limit needs a manual clock')
      clock.advance(seconds * 1000)
    },
    rejectFields: (operation) => mock.scenarios.next(operation, { kind: 'reject_fields' }),
    unavailable: (operation, providerMessage) => mock.scenarios.next(operation, { kind: 'unavailable', ...(providerMessage === undefined ? {} : { providerMessage }) }),
    internalError: (operation, providerMessage) => mock.scenarios.next(operation, { kind: 'internal', ...(providerMessage === undefined ? {} : { providerMessage }) }),
    authExpired: () => mock.remote.revokeAuth(),
    duplicateOrderDelivery: () => mock.scenarios.add({ operation: 'orders.list', fault: { kind: 'duplicate_order_delivery' }, times: Infinity }),
    expireCursor: () => mock.scenarios.next('orders.list', { kind: 'cursor_expired' }),
    shortPages: (size) => mock.scenarios.add({ operation: 'orders.list', fault: { kind: 'short_page', size }, times: Infinity }),
    reconcileItemError: (kind, id) => mock.remote.failReconcileItem(kind, id),
  }
}

export function mockFixture(options: MockProviderOptions = {}): ContractFixture & { readonly mock: MockProvider } {
  const mock = createMockProvider({ clock: createManualClock(), ...options })
  return {
    mock,
    adapter: mock.adapter,
    ctx: mock.context(),
    validDraft: () => mock.draft(),
    seedOrders: (count, o) => mock.remote.seedOrders(count, o),
    faults: mockFaults(mock),
    authCode: MOCK_AUTH_CODE,
    searchQuery: 'a',
    secrets: [],
  }
}

export const MOCK_FEATURES = ['seed_orders', 'auth_flow', 'auth_expired', 'reject_fields', 'rate_limited', 'unavailable', 'internal_error', 'timeout_after_write', 'duplicate_order_delivery', 'cursor_expired', 'short_pages', 'reconcile_item_error'] as const

/** `runAdapterContractSuite({ describe, it }, mockContractHarness())` */
export function mockContractHarness(options: MockProviderOptions = {}): ContractHarness {
  return { name: 'mock', manifest: options.manifest ?? mockManifest(), features: MOCK_FEATURES, create: () => mockFixture(options) }
}
