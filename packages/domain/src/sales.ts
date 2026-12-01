// Sale rules (task S02, docs/architecture.md section 6 "Sale transaction", requirements R17 to R20). Pure and deterministic: no I/O, no
// clock, no randomness. The database layer (packages/db `sales.ts`, `commitSale`) locks, writes the ledger and enqueues the jobs; these
// functions only DECIDE: may an order line commit stock, what did a sale do to availability, which other listings must be withdrawn.
//
// Vocabulary: a sale is a verified provider commitment (a paid order line) or an explicit manual sale. It is "exhausting" when it leaves
// nothing AVAILABLE (available = on_hand - reserved <= 0). That is NOT the same as SOLD (decision A19): SOLD is set by the ledger only when
// on_hand = 0 after the sale; units on hand that are all reserved leave the status alone, but the listings elsewhere must still stop
// offering them, so exhaustion (not SOLD) is what drives the delist jobs.
import { orderLineMovementKey } from './idempotency.ts'
import type { CANCELLATION_STATES, PAYMENT_STATES } from './values.ts'
import type { ListingDesiredState, ListingObservedState, ListingOperationState } from './values.ts'

type PaymentState = (typeof PAYMENT_STATES)[number]
type CancellationState = (typeof CANCELLATION_STATES)[number]

export const SALE_REFUSAL_CODES = ['order_cancelled', 'payment_failed', 'order_refunded'] as const
export type SaleRefusalCode = (typeof SALE_REFUSAL_CODES)[number]

/**
 * May this order commit stock? A cancelled order, a failed payment or a fully refunded order never takes a unit (the order and its line
 * stay stored; nothing is deleted). Everything else is the caller's judgement ("paid/committed according to the adapter's verified
 * status", architecture section 6 step 1); a pending, paid or partially refunded order passes. Cancellation REQUESTED is not yet cancelled.
 */
export function saleEligibility(order: { readonly paymentState: PaymentState | string; readonly cancellationState: CancellationState | string }): { readonly ok: true } | { readonly ok: false; readonly code: SaleRefusalCode } {
  if (order.cancellationState === 'cancelled') return { ok: false, code: 'order_cancelled' }
  if (order.paymentState === 'failed') return { ok: false, code: 'payment_failed' }
  if (order.paymentState === 'refunded') return { ok: false, code: 'order_refunded' }
  return { ok: true }
}

/** The ledger idempotency key of the sale of ONE order line: `mov:v1:line:<orderLineId>:sale` or `...:reservation_to_sale` for a reservation conversion. */
export const saleMovementKey = (orderLineId: string, fromReservation: boolean): string =>
  orderLineMovementKey({ orderLineId, transition: fromReservation ? 'reservation_to_sale' : 'sale' })

export type SaleEffects = {
  /** Nothing is available any more after this sale (also true when it was already 0 and a further order arrived): other channels must stop offering the product. */
  readonly exhausted: boolean
  /** Units on hand now, offered quantity changed: every live listing needs a quantity sync (S03 performs it). */
  readonly quantityChanged: boolean
  /** The order could not be honoured in full: keep the unfulfilled part as a conflict and alert the owner. */
  readonly conflict: boolean
  /** The quantity every live listing should offer: never negative. */
  readonly desiredQuantity: number
}

/**
 * What a sale did to availability. `before` and `after` are the locked state around the movement (equal when nothing was applied).
 * `unfulfilled` is the shortfall (0 for a complete sale).
 */
export function saleEffects(input: {
  readonly before: { readonly onHand: number; readonly reserved: number }
  readonly after: { readonly onHand: number; readonly reserved: number }
  readonly unfulfilled: number
}): SaleEffects {
  const availableBefore = input.before.onHand - input.before.reserved
  const availableAfter = input.after.onHand - input.after.reserved
  return { exhausted: availableAfter <= 0, quantityChanged: availableAfter !== availableBefore, conflict: input.unfulfilled > 0, desiredQuantity: Math.max(0, availableAfter) }
}

export type ListingFacts = {
  readonly id: string
  readonly accountId: string
  readonly desiredState: ListingDesiredState
  readonly observedState: ListingObservedState
  readonly operationState: ListingOperationState
}

/**
 * Is the listing active or pending (something may be live on the marketplace or is on its way there)? Desired active, an operation in
 * flight, or an observed state of active, unknown or draft all count: an UNKNOWN state is treated as possibly live. Ended, sold and never
 * published idle listings do not.
 */
export const isLiveOrPending = (l: Pick<ListingFacts, 'desiredState' | 'observedState' | 'operationState'>): boolean =>
  l.desiredState === 'active' || (l.operationState !== 'idle' && l.operationState !== 'failed') || l.observedState === 'active' || l.observedState === 'unknown' || l.observedState === 'draft'

/**
 * The listings that must be withdrawn after an exhausting sale: every active or pending listing of the product EXCEPT the one on the account
 * the order came from (that marketplace has already sold the unit; it ends or updates its own listing). A MANUAL sale has no source
 * marketplace, so every live listing is included. Sorted by id, so the order of the jobs is deterministic.
 */
export function listingsToDelist(listings: readonly ListingFacts[], sale: { readonly soldAccountId: string | null; readonly manual: boolean }): ListingFacts[] {
  return listings
    .filter((l) => isLiveOrPending(l) && (sale.manual || sale.soldAccountId === null || l.accountId !== sale.soldAccountId))
    .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
}

/** Same set for the quantity records: every live or pending listing, the source one included (its quantity is still the target to sync to). */
export const listingsToSync = (listings: readonly ListingFacts[]): ListingFacts[] => listings.filter(isLiveOrPending).sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))

/** A restock after a cancellation or a return is explicit (R20): this is the only gate, and `restockApproved` must be exactly `true`. */
export const RESTOCK_REASONS = ['cancellation', 'return_restock'] as const
export type RestockReason = (typeof RESTOCK_REASONS)[number]

/**
 * How many units of a line may still be restocked: what was sold (positive on_hand_delta of the sale rows, negated) minus what was already
 * restocked. Never negative. `sold` and `restocked` are non-negative sums of unit counts.
 */
export const restockableUnits = (sold: number, restocked: number): number => Math.max(0, sold - restocked)
