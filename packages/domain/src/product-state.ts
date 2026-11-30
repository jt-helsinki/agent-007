// Product status machine (docs/architecture.md section 6, requirement R09). Pure and total: every (status, event) pair returns a
// result, and an event that has no meaning for the status is a TYPED ERROR, never a silent success.
//
//   UNLISTED -> LISTED    first confirmed active listing
//   LISTED   -> UNLISTED  all listings confirmed inactive AND stock available
//   UNLISTED -> SOLD      confirmed sale leaves on_hand = 0
//   LISTED   -> SOLD      confirmed sale leaves on_hand = 0
//   SOLD     -> UNLISTED  explicit approved restock with the remote state verified
//
// SOLD means a COMMITTED sale left NOTHING physically on hand (on_hand = 0 after the sale; decision A19). Units that are on hand
// but all reserved make the stock unavailable (available = on_hand - reserved = 0) without SOLD: if the reservations are released
// the product is available again with no manual restock. A reservation itself never produces a `sale_committed` event. Unknown
// remote state never produces UNLISTED: the status stays as last confirmed and the result is flagged uncertain.
import type { ProductStatus } from './values.ts'

export type ProductEvent =
  /** A listing was CONFIRMED active on a marketplace (by API read-back, not by our request). */
  | { readonly type: 'listing_confirmed_active' }
  /** Every listing is CONFIRMED inactive. `stockAvailable` is available > 0 at that moment. */
  | { readonly type: 'all_listings_confirmed_inactive'; readonly stockAvailable: boolean }
  /** A sale was committed to the ledger. `onHandAfter` is on_hand AFTER the sale (never negative): SOLD only when it is 0. */
  | { readonly type: 'sale_committed'; readonly onHandAfter: number }
  /** The owner explicitly approved restocking a SOLD product. `availableAfter` is the available stock after the restock. */
  | { readonly type: 'restock_approved'; readonly remoteStateVerified: boolean; readonly availableAfter: number }
  /** The remote state of at least one listing cannot be confirmed (timeout, uncertain operation, reauth needed). */
  | { readonly type: 'remote_state_unknown' }

export type ProductEventType = ProductEvent['type']
export const PRODUCT_EVENT_TYPES = [
  'listing_confirmed_active', 'all_listings_confirmed_inactive', 'sale_committed', 'restock_approved', 'remote_state_unknown',
] as const satisfies readonly ProductEventType[]

export type ProductStateError =
  | { readonly code: 'illegal_transition'; readonly from: ProductStatus; readonly event: ProductEventType }
  | { readonly code: 'remote_state_not_verified'; readonly from: ProductStatus; readonly event: ProductEventType }
  | { readonly code: 'no_stock_to_restore'; readonly from: ProductStatus; readonly event: ProductEventType }
  | { readonly code: 'invalid_event'; readonly from: ProductStatus; readonly event: ProductEventType }

export type ProductFlags = {
  /** SOLD while a listing is confirmed active remotely: critical exposure (the status stays SOLD). */
  readonly criticalExposure: boolean
  /** The remote state is unknown: show the last confirmed state and the uncertainty. */
  readonly uncertain: boolean
  /** All listings are inactive but nothing is available: stays LISTED until stock is available again and the event is re-sent. */
  readonly waitingForStock: boolean
}

export type ProductTransition =
  | { readonly ok: true; readonly from: ProductStatus; readonly status: ProductStatus; readonly changed: boolean; readonly flags: ProductFlags }
  | { readonly ok: false; readonly error: ProductStateError }

/** The ONLY status changes that exist. `nextProductStatus` never returns a change that is not in this table. */
export const PRODUCT_TRANSITIONS: readonly { readonly from: ProductStatus; readonly to: ProductStatus; readonly event: ProductEventType }[] = [
  { from: 'UNLISTED', to: 'LISTED', event: 'listing_confirmed_active' },
  { from: 'LISTED', to: 'UNLISTED', event: 'all_listings_confirmed_inactive' },
  { from: 'UNLISTED', to: 'SOLD', event: 'sale_committed' },
  { from: 'LISTED', to: 'SOLD', event: 'sale_committed' },
  { from: 'SOLD', to: 'UNLISTED', event: 'restock_approved' },
]

const NO_FLAGS: ProductFlags = { criticalExposure: false, uncertain: false, waitingForStock: false }
const flags = (over: Partial<ProductFlags>): ProductFlags => ({ ...NO_FLAGS, ...over })

// Stryker disable next-line ConditionalExpression: Number.isSafeInteger is already false for every non-number
const isCount = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0

const stay = (from: ProductStatus, over: Partial<ProductFlags> = {}): ProductTransition => ({ ok: true, from, status: from, changed: false, flags: flags(over) })
// Stryker disable next-line ConditionalExpression: move() is only called with a different target status, so changed is always true
const move = (from: ProductStatus, status: ProductStatus): ProductTransition => ({ ok: true, from, status, changed: from !== status, flags: NO_FLAGS })
const fail = (code: ProductStateError['code'], from: ProductStatus, event: ProductEventType): ProductTransition => ({ ok: false, error: { code, from, event } })

export function nextProductStatus(from: ProductStatus, event: ProductEvent): ProductTransition {
  const type = event.type
  switch (type) {
    case 'listing_confirmed_active':
      if (from === 'UNLISTED') return move(from, 'LISTED')
      if (from === 'SOLD') return stay(from, { criticalExposure: true }) // a sold product still live remotely: keep SOLD, show exposure
      return stay(from)
    case 'all_listings_confirmed_inactive': {
      const e = event as Extract<ProductEvent, { type: typeof type }>
      if (typeof e.stockAvailable !== 'boolean') return fail('invalid_event', from, type)
      if (from === 'LISTED') return e.stockAvailable ? move(from, 'UNLISTED') : stay(from, { waitingForStock: true })
      return stay(from) // UNLISTED is already there; SOLD leaves only through an approved restock
    }
    case 'sale_committed': {
      const e = event as Extract<ProductEvent, { type: typeof type }>
      if (!isCount(e.onHandAfter)) return fail('invalid_event', from, type)
      // Stryker disable next-line ConditionalExpression,StringLiteral: without it a SOLD product with no units on hand takes move(SOLD, SOLD), which is the same result as stay()
      if (from === 'SOLD') return stay(from)
      return e.onHandAfter === 0 ? move(from, 'SOLD') : stay(from) // units still on hand (even if all reserved) are not SOLD (A19)
    }
    case 'restock_approved': {
      const e = event as Extract<ProductEvent, { type: typeof type }>
      if (!isCount(e.availableAfter) || typeof e.remoteStateVerified !== 'boolean') return fail('invalid_event', from, type)
      if (from !== 'SOLD') return fail('illegal_transition', from, type) // only a SOLD product is restocked through this event
      if (!e.remoteStateVerified) return fail('remote_state_not_verified', from, type)
      if (e.availableAfter === 0) return fail('no_stock_to_restore', from, type)
      return move(from, 'UNLISTED')
    }
    case 'remote_state_unknown':
      return stay(from, { uncertain: true }) // never UNLISTED, never any change
    default: {
      const unreachable: never = type
      return fail('invalid_event', from, unreachable)
    }
  }
}
