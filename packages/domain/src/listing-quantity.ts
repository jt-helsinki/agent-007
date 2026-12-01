// Quantity sync (task S03): keep the quantity a live marketplace listing offers equal to what is AVAILABLE (on_hand - reserved, decision
// A19: the single source). Pure rules: no I/O, no clock, no randomness. The database layer (packages/db `listing-quantity.ts`) queues the
// intent and writes the settlement; the worker (apps/worker/src/listings/quantity.ts) makes the `listing.set_quantity` call.
//
//  - ONE INTENT = ONE TARGET QUANTITY on ONE listing at ONE remote revision. Its key is built from all three plus the number of intents that
//    already succeeded on the listing, so a repeated request (double click, redelivery, sweep overlap) finds the same intent while a new target,
//    a moved remote revision or later work builds a new key. A provider that remembers keys therefore never sees one key with two different
//    requests (it would answer `conflict`).
//  - The decision (`planQuantitySync`) runs when the sync is requested (stored capability copy) and again in the worker right before the call
//    (the adapter's own manifest, fresh stock). A target that moved since the request supersedes the intent; it never writes a stale number.
//  - ZERO: a provider that can hold 0 gets 0 (the listing stays, so it can offer units again when reservations are cancelled). One that cannot
//    (`quantityMin` > 0) has its listing ENDED only when nothing is on hand (the product is sold out); with units on hand that are all
//    reserved the need is refused (`quantity_below_minimum`) and stays visible (desired differs from observed): nothing is ended for a
//    reservation that may still be cancelled.
//  - Above the provider's maximum the maximum is offered (the same clamp the publish draft uses): never more than is available.
//  - Never blind: no remote id, a state that is not observed `active`, a drifted listing or an unreachable account is refused with a fixed code.
import { hashCanonical } from './canonical.ts'
import { operationIntentKey } from './idempotency.ts'
import type { CommandOutcome, RemoteObservation } from './listing-commands.ts'
import type { IntentStatus, ListingDesiredState, ListingObservedState, ListingOperationState } from './values.ts'

/** `operation_intents.operation_type` and the Graphile task of a quantity sync. */
export const QUANTITY_OPERATION_TYPE = 'listing.sync_quantity' as const
/** The adapter operation a quantity sync calls. */
export const QUANTITY_ADAPTER_OPERATION = 'listing.set_quantity' as const
/** A provider never gets more than this in one call (the contract's own bound). */
export const QUANTITY_HARD_MAX = 1_000_000

/** Why a sync is not queued or not run. Closed vocabulary; the codes never carry data. */
export const QUANTITY_BLOCK_CODES = [
  'listing_not_found', 'no_stock_target', 'not_active', 'remote_state_unknown', 'drift_unresolved', 'account_reauth_required',
  'already_in_sync', 'operation_unsupported', 'quantity_below_minimum', 'operation_in_progress', 'request_failed', 'too_many_stale', 'adapter_unavailable',
] as const
export type QuantityBlockCode = (typeof QUANTITY_BLOCK_CODES)[number]

/** Codes of a failed quantity intent that a later attempt may overcome: the sweep re-requests them. Everything else is a standing refusal until the target or the provider changes. */
export const RETRYABLE_QUANTITY_CODES: readonly string[] = ['rate_limited', 'unavailable', 'stale_revision', 'remote_changed', 'adapter_unavailable', 'auth_expired', 'reconcile_failed']
export const isRetryableQuantityCode = (code: string | null): boolean => code !== null && RETRYABLE_QUANTITY_CODES.includes(code)

/** At most this many immediate re-requests after a stale revision (the remote moved under us): further ones wait for the sweep. */
export const MAX_STALE_GENERATIONS = 3

/** What the core knows about the account's provider for quantity: from the adapter manifest (worker) or the stored copy (request). */
export type QuantityProvider = {
  /** False: nothing is known (an account whose manifest copy is missing). The request lets the worker decide; the worker always knows. */
  readonly known: boolean
  readonly inventoryUpdate: boolean
  readonly quantityMin: number | null
  readonly quantityMax: number | null
  /** The provider can end a listing (`listing.end`). */
  readonly canEnd: boolean
}

export type QuantitySnapshot = {
  readonly listing: {
    readonly desiredState: ListingDesiredState
    readonly observedState: ListingObservedState
    readonly operationState: ListingOperationState
    readonly externalListingId: string | null
    readonly remoteRevision: string | null
    readonly observedQuantity: number | null
    readonly drift: boolean
  }
  readonly account: { readonly health: string }
  readonly product: { readonly onHand: number; readonly reserved: number }
  readonly provider: QuantityProvider
}

export type QuantityPlan =
  | { readonly ok: true; readonly action: 'set_quantity'; readonly quantity: number }
  /** The provider cannot hold 0 and nothing is on hand: end the listing instead (a delist, `out_of_stock`). */
  | { readonly ok: true; readonly action: 'end' }
  | { readonly ok: false; readonly code: QuantityBlockCode }

/** The stock the marketplace may offer: what is available, never negative. */
export const availableQuantity = (stock: { readonly onHand: number; readonly reserved: number }): number => Math.max(0, stock.onHand - stock.reserved)

/**
 * What the quantity sync would do right now. Pure. The first blocking reason wins (they are ordered by how fundamental they are).
 * A listing that is ending (desired inactive or an operation in flight) is `not_active`: a delist is the remedy and takes over.
 */
export function planQuantitySync(snapshot: QuantitySnapshot): QuantityPlan {
  const { listing, account, product, provider } = snapshot
  const live = listing.desiredState === 'active' && listing.observedState === 'active' && listing.externalListingId !== null
  if (!live) {
    // `unknown` and `draft` with a remote id may be live, but a quantity write on a state we cannot confirm is blind: wait for the reconciliation.
    if ((listing.observedState === 'unknown' || listing.observedState === 'draft') && listing.externalListingId !== null && listing.desiredState === 'active') return { ok: false, code: 'remote_state_unknown' }
    return { ok: false, code: 'not_active' }
  }
  if (listing.operationState === 'delisting') return { ok: false, code: 'not_active' }
  if (listing.drift) return { ok: false, code: 'drift_unresolved' }
  if (account.health === 'reauth_required') return { ok: false, code: 'account_reauth_required' }
  if (provider.known && !provider.inventoryUpdate) return { ok: false, code: 'operation_unsupported' }

  const available = availableQuantity(product)
  const max = Math.min(provider.quantityMax ?? QUANTITY_HARD_MAX, QUANTITY_HARD_MAX)
  const min = provider.quantityMin ?? 0
  const target = Math.min(available, max)
  if (target === listing.observedQuantity) return { ok: false, code: 'already_in_sync' }
  if (target < min) {
    if (target === 0 && product.onHand === 0 && provider.canEnd) return { ok: true, action: 'end' }
    return { ok: false, code: 'quantity_below_minimum' }
  }
  return { ok: true, action: 'set_quantity', quantity: target }
}

/**
 * The key of one quantity intent (`operation_intents.operation_key`, also the provider idempotency key and the job key). `expectedRevision`
 * is the remote revision the write expects; `cycle` is the number of intents of the listing that already SUCCEEDED.
 */
export function quantityIntentKey(input: { readonly listingId: string; readonly quantity: number; readonly expectedRevision: string | null; readonly cycle: number }): string {
  if (!Number.isSafeInteger(input.quantity) || input.quantity < 0 || input.quantity > QUANTITY_HARD_MAX) throw new RangeError('quantity must be an integer from 0 to 1000000')
  if (!Number.isSafeInteger(input.cycle) || input.cycle < 0) throw new RangeError('cycle must be a non-negative integer')
  const revision = input.expectedRevision === null ? 'none' : hashCanonical({ revision: input.expectedRevision }).slice(0, 12)
  return operationIntentKey({ operationType: QUANTITY_OPERATION_TYPE, targetType: 'listing', targetId: input.listingId, discriminator: `q${input.quantity}.r${revision}.c${input.cycle}` })
}

/** A reduction (or an unknown observed quantity) protects against an oversell and runs critical; an increase is normal. */
export const quantityPriority = (target: number, observed: number | null): 'critical' | 'normal' => (observed === null || target < observed ? 'critical' : 'normal')

// ---------------------------------------------------------------------------------------------------------------------------------
// Settlement

export type QuantitySettlement = {
  readonly intentStatus: Extract<IntentStatus, 'succeeded' | 'failed' | 'uncertain' | 'pending' | 'cancelled'>
  /** A fixed code (a block code, an adapter code or one of ours); never provider text. */
  readonly code: string | null
  readonly next: 'none' | 'retry_later' | 'reconcile' | 'read_remote'
  /** The listing is flagged as drifted (the remote listing vanished). A moved revision is NOT drift for a quantity write: the sweep issues a fresh intent. */
  readonly drift: boolean | null
  /** The remote listing is gone: the listing's observed state becomes `unknown`. */
  readonly remoteGone: boolean
}

/**
 * The outcome of the `listing.set_quantity` call mapped onto the intent. `timeout_after_write` and every other unknown outcome ->
 * reconcile first; `stale_revision` -> never overwritten, the remote is re-read and a fresh intent follows (a quantity is an absolute
 * value, so asking again with the new revision is safe); rate limit and unavailability -> retry later (the last attempt fails the
 * intent, which the sweep re-requests); everything else is a standing failure.
 */
export function settleQuantity(outcome: CommandOutcome, lastAttempt: boolean): QuantitySettlement {
  const failed = (code: string, extra: Partial<QuantitySettlement> = {}): QuantitySettlement => ({ intentStatus: 'failed', code, next: 'none', drift: null, remoteGone: false, ...extra })
  if (outcome.kind === 'success') {
    if (outcome.remote.state !== 'active') return failed('unexpected_remote_state', { drift: true })
    return { intentStatus: 'succeeded', code: null, next: 'none', drift: null, remoteGone: false }
  }
  if (outcome.kind === 'refused') return failed(outcome.code)
  if (outcome.outcomeUnknown) return { intentStatus: 'uncertain', code: outcome.code, next: 'reconcile', drift: null, remoteGone: false }
  switch (outcome.code) {
    case 'stale_revision':
      return failed('stale_revision', { next: 'read_remote' })
    case 'not_found':
      return failed('not_found', { drift: true, remoteGone: true })
    case 'rate_limited':
    case 'unavailable':
      if (lastAttempt) return failed(outcome.code)
      return { intentStatus: 'pending', code: outcome.code, next: 'retry_later', drift: null, remoteGone: false }
    default:
      return failed(outcome.code)
  }
}

/**
 * After an unknown outcome the remote listing was READ. A quantity is an absolute value, so the judgement is simple:
 *  - `applied`: the remote already offers the target (and is active): settle as success, write nothing.
 *  - `not_applied`: nothing changed (same revision, other quantity): repeating the write with the SAME key and revision is safe.
 *  - `changed`: the revision moved and the quantity is not the target: someone else changed it. The intent is closed as `remote_changed` and a fresh
 *    intent (new revision, new key) follows; the old key is never reused with other input.
 *  - `gone`: the remote listing is not active any more: the quantity no longer matters (a delist or an end took over).
 */
export function judgeUnknownQuantityWrite(
  target: number,
  expectedRevision: string | null,
  remote: { readonly state: ListingObservedState; readonly remoteRevision: string; readonly quantity: number | null },
): 'applied' | 'not_applied' | 'changed' | 'gone' {
  if (remote.state !== 'active') return 'gone'
  if (remote.quantity === target) return 'applied'
  return expectedRevision !== null && remote.remoteRevision === expectedRevision ? 'not_applied' : 'changed'
}

/** Observation shape shared with the command settlement (re-exported so callers need one import). */
export type QuantityObservation = RemoteObservation
