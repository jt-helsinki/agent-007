// The second mock as a harness for the reusable contract suite (task M06). It lists only the features this provider can force: no
// OAuth flow, no orders, no cursors. The suite registers the tests that fit its manifest and nothing else.
import type { ContractFaults, ContractFixture, ContractHarness } from '../suite/types.ts'
import { createManualClock } from './clock.ts'
import { createLedgerProvider, type LedgerOptions, type LedgerProvider } from './ledger.ts'
import { ledgerManifest } from './ledger-manifest.ts'

export function ledgerFaults(ledger: LedgerProvider): ContractFaults {
  return {
    timeoutAfterWrite: (operation) => ledger.inject(operation, { kind: 'timeout_after_write' }),
    rateLimited: (operation, retryAfterSeconds, providerMessage) => ledger.inject(operation, { kind: 'rate_limited', retryAfterSeconds, ...(providerMessage === undefined ? {} : { providerMessage }) }),
    waitOut: () => undefined, // a ledger rate limit refuses one call and clears itself
    rejectFields: (operation) => ledger.inject(operation, { kind: 'reject_fields' }),
    unavailable: (operation, providerMessage) => ledger.inject(operation, { kind: 'unavailable', ...(providerMessage === undefined ? {} : { providerMessage }) }),
    internalError: (operation, providerMessage) => ledger.inject(operation, { kind: 'internal', ...(providerMessage === undefined ? {} : { providerMessage }) }),
    reconcileItemError: (_kind, id) => ledger.remote.failReconcileItem(id),
  }
}

export function ledgerFixture(options: LedgerOptions = {}): ContractFixture & { readonly ledger: LedgerProvider } {
  const ledger = createLedgerProvider({ clock: createManualClock(), ...options })
  return { ledger, adapter: ledger.adapter, ctx: ledger.context(), validDraft: () => ledger.draft(), faults: ledgerFaults(ledger), secrets: [] }
}

export const LEDGER_FEATURES = ['reject_fields', 'rate_limited', 'unavailable', 'internal_error', 'timeout_after_write', 'reconcile_item_error'] as const

/** `runAdapterContractSuite({ describe, it }, ledgerContractHarness())` */
export function ledgerContractHarness(options: LedgerOptions = {}): ContractHarness {
  return { name: 'mock_ledger', manifest: options.manifest ?? ledgerManifest(), features: LEDGER_FEATURES, create: () => ledgerFixture(options) }
}
