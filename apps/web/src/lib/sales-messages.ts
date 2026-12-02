// Public wording for every code the Sales DTOs carry (docs/ui-data-contract.md *Sales*, task S05). The server sends codes only, never provider text; each code has
// a sentence or label here, a test fails when a DTO code list grows without one, and a value this build does not know becomes a WARNING display ("not confirmed"),
// never a quiet gray and never the raw code. Lookups use `Object.hasOwn`, so `constructor` or `__proto__` cannot resolve to an inherited property.
import { AlertCircle, AlertTriangle, CheckCircle, Clock, HelpCircle, Minus, ReverseLeft, RefreshCw01, Truck01, XCircle } from '@untitledui/icons'
import type { FC } from 'react'
import { QUANTITY_BLOCK_CODES } from '@marketplace/domain'
import { errorText, hasReasonText, reasonText } from './listing-messages'

export type Tone = 'gray' | 'brand' | 'success' | 'warning' | 'error'
export type Display = { label: string; tone: Tone; icon: FC<{ className?: string }>; /** A sentence under the badge where the state needs explaining. */ note?: string }

const pick = <T,>(table: Record<string, T>, key: string | null | undefined, fallback: T): T => (key !== null && key !== undefined && Object.hasOwn(table, key) ? table[key]! : fallback)
const NOT_CONFIRMED = (label: string): Display => ({ label, tone: 'warning', icon: HelpCircle, note: 'This screen does not recognise this value. Treat it as not confirmed.' })

export const PAYMENT_DISPLAY: Record<string, Display> = {
  pending: { label: 'Payment pending', tone: 'gray', icon: Clock },
  paid: { label: 'Paid', tone: 'success', icon: CheckCircle },
  partially_refunded: { label: 'Partly refunded', tone: 'warning', icon: ReverseLeft },
  refunded: { label: 'Refunded', tone: 'warning', icon: ReverseLeft },
  failed: { label: 'Payment failed', tone: 'error', icon: XCircle },
}
export const paymentDisplay = (state: string): Display => pick(PAYMENT_DISPLAY, state, NOT_CONFIRMED('Payment not confirmed'))

export const CANCELLATION_DISPLAY: Record<string, Display> = {
  none: { label: 'Not cancelled', tone: 'gray', icon: Minus },
  requested: { label: 'Cancellation requested', tone: 'warning', icon: Clock },
  cancelled: { label: 'Cancelled', tone: 'warning', icon: XCircle },
}
export const cancellationDisplay = (state: string): Display => pick(CANCELLATION_DISPLAY, state, NOT_CONFIRMED('Cancellation not confirmed'))

export const FULFILMENT_DISPLAY: Record<string, Display> = {
  unfulfilled: { label: 'Not shipped', tone: 'gray', icon: Clock },
  shipped: { label: 'Shipped', tone: 'brand', icon: Truck01 },
  delivered: { label: 'Delivered', tone: 'success', icon: CheckCircle },
  returned: { label: 'Returned', tone: 'warning', icon: ReverseLeft },
}
export const fulfilmentDisplay = (state: string): Display => pick(FULFILMENT_DISPLAY, state, NOT_CONFIRMED('Fulfilment not confirmed'))

export const UNMATCHED_EXPLANATION = 'No local listing matched; no stock taken.'
export const MATCH_DISPLAY: Record<string, Display> = {
  matched: { label: 'Matched', tone: 'success', icon: CheckCircle },
  unmatched: { label: 'Unmatched', tone: 'warning', icon: AlertTriangle, note: UNMATCHED_EXPLANATION },
}
export const matchDisplay = (state: string): Display => pick(MATCH_DISPLAY, state, NOT_CONFIRMED('Match not confirmed'))

export const CONFLICT_DISPLAY: Record<string, Display> = {
  none: { label: 'No conflict', tone: 'gray', icon: Minus },
  open: { label: 'Conflict open', tone: 'error', icon: AlertCircle, note: 'More units were sold than were in stock. Nothing was cancelled or refunded.' },
  resolved: { label: 'Conflict resolved', tone: 'success', icon: CheckCircle },
  dismissed: { label: 'Conflict dismissed', tone: 'gray', icon: XCircle },
}
export const conflictDisplay = (state: string): Display => pick(CONFLICT_DISPLAY, state, NOT_CONFIRMED('Conflict not confirmed'))

export const SYNC_DISPLAY: Record<string, Display> = {
  none: { label: 'Nothing to remove', tone: 'gray', icon: Minus },
  in_progress: { label: 'Removing elsewhere', tone: 'brand', icon: RefreshCw01 },
  attention: { label: 'Needs attention', tone: 'warning', icon: AlertTriangle, note: 'A removal elsewhere failed or is uncertain. The item may still be for sale on another marketplace.' },
  complete: { label: 'Removed elsewhere', tone: 'success', icon: CheckCircle },
}
export const syncDisplay = (state: string): Display => pick(SYNC_DISPLAY, state, NOT_CONFIRMED('Removal not confirmed'))

/** Figure statuses (`known | estimated | incomplete | unknown`): the text beside or instead of an amount. */
export const FIGURE_NOTE: Record<string, string> = {
  known: '',
  estimated: 'Estimated',
  incomplete: 'Incomplete: a part is missing',
  unknown: 'Unknown',
}
export const figureNote = (status: string): string => (Object.hasOwn(FIGURE_NOTE, status) ? FIGURE_NOTE[status]! : 'Not confirmed')
export const isKnownFigureStatus = (status: string): boolean => Object.hasOwn(FIGURE_NOTE, status)

export const FINANCE_TYPE_LABEL: Record<string, string> = {
  revenue: 'Sale revenue', fee: 'Marketplace fee', refund: 'Refund', shipping: 'Shipping', tax: 'Tax', adjustment: 'Adjustment',
}
export const financeTypeLabel = (type: string): string => pick(FINANCE_TYPE_LABEL, type, 'Another finance entry')

export const FINANCE_SOURCE_LABEL: Record<string, string> = { 'orders.poll': 'Imported from the marketplace', manual: 'Entered by you' }
export const financeSourceLabel = (source: string): string => pick(FINANCE_SOURCE_LABEL, source, 'Another source')

export const COMPLETENESS_LABEL: Record<string, string> = { complete: 'Complete', estimated: 'Estimated', incomplete: 'Incomplete' }
export const completenessLabel = (value: string): string => pick(COMPLETENESS_LABEL, value, 'Not confirmed')

export const MOVEMENT_LABEL: Record<string, string> = {
  initial_stock: 'Starting stock', manual_adjustment: 'Stock corrected by hand', reservation: 'Units reserved', reservation_release: 'Reservation released', sale: 'Units sold',
  cancellation: 'Units put back after a cancellation', return_restock: 'Units put back after a return', correction: 'Correction',
}
export const movementLabel = (reason: string): string => pick(MOVEMENT_LABEL, reason, 'Another stock movement')

export const OPERATION_STATE_LABEL: Record<string, string> = { idle: 'Idle', publishing: 'Publishing', updating: 'Updating', delisting: 'Being removed', failed: 'Failed' }
export const DESIRED_STATE_LABEL: Record<string, string> = { active: 'Should be live', inactive: 'Should not be live' }
export const OBSERVED_STATE_LABEL: Record<string, string> = { unknown: 'Not confirmed', draft: 'Draft', active: 'Live', inactive: 'Not live', sold: 'Sold there' }
export const operationStateLabel = (s: string): string => pick(OPERATION_STATE_LABEL, s, 'Not confirmed')
export const desiredStateLabel = (s: string): string => pick(DESIRED_STATE_LABEL, s, 'Not confirmed')
export const observedStateLabel = (s: string): string => pick(OBSERVED_STATE_LABEL, s, 'Not confirmed')

export const OPERATION_TYPE_LABEL: Record<string, string> = { 'listing.delist': 'Remove the listing', 'listing.sync_quantity': 'Update the quantity' }
export const operationTypeLabel = (type: string): string => pick(OPERATION_TYPE_LABEL, type, 'Another operation')

export const INTENT_SENTENCE: Record<string, string> = {
  pending: 'Queued', in_progress: 'In progress', succeeded: 'Done', failed: 'Failed', uncertain: 'Outcome being checked', cancelled: 'Cancelled',
}
export const intentSentence = (status: string): string => pick(INTENT_SENTENCE, status, 'Not confirmed')

/** Quantity-sync and delist refusal codes that `listing-messages` has no sentence for (the command block codes live there). */
const QUANTITY_REASONS: Record<string, string> = {
  no_stock_target: 'There is no quantity to send to this listing.',
  already_in_sync: 'The quantity on the marketplace already matches.',
  quantity_below_minimum: 'The marketplace cannot show so small a quantity, so the listing is left as it is.',
  too_many_stale: 'The marketplace kept changing while the quantity was sent. It is tried again later.',
}
export const QUANTITY_SENTENCE_CODES = Object.keys(QUANTITY_REASONS)
export const QUANTITY_CODES_COVERED: readonly string[] = QUANTITY_BLOCK_CODES
/** A refusal or failure code of a removal or quantity update as a sentence (never the raw code). */
export function removalCodeText(code: string | null | undefined): string {
  if (code && Object.hasOwn(QUANTITY_REASONS, code)) return QUANTITY_REASONS[code]!
  if (code && hasReasonText(code)) return reasonText(code)
  return errorText(code)
}

export const HELD_BACK_TEXT: Record<string, string> = {
  remote_state_not_verified: 'The product stays marked Sold because what the marketplaces show for it is not verified yet.',
  no_stock_to_restore: 'The product stays marked Sold because there will still be no stock.',
}
export const heldBackText = (code: string | null | undefined): string => (code !== null && code !== undefined && Object.hasOwn(HELD_BACK_TEXT, code) ? HELD_BACK_TEXT[code]! : 'The product status is left as it is for a reason this screen does not recognise.')

export const RESTOCK_REASON_LABEL: Record<string, string> = { cancellation: 'The order was cancelled', return_restock: 'The item came back and is sellable' }
export const restockReasonLabel = (reason: string): string => pick(RESTOCK_REASON_LABEL, reason, 'Another reason')

export const RESOLUTION_KIND_LABEL: Record<string, { label: string; help: string }> = {
  fulfilled_first: { label: 'I fulfilled the first order', help: 'The earlier order was shipped, so the later one could not be.' },
  refund_second: { label: 'I refunded the later order', help: 'You refunded or cancelled the later order yourself, outside this app.' },
  restocked: { label: 'The stock was topped up', help: 'You found or added units so both orders can be fulfilled.' },
  ignored: { label: 'Ignore this conflict', help: 'Close it without recording an action. It is kept as dismissed.' },
}
export const resolutionKindLabel = (kind: string | null | undefined): string => (kind !== null && kind !== undefined && Object.hasOwn(RESOLUTION_KIND_LABEL, kind) ? RESOLUTION_KIND_LABEL[kind]!.label : 'Closed (how is not recorded)')

export const SALE_SOURCE_LABEL: Record<string, string> = { in_person: 'In person', direct: 'Direct sale (message, phone)', other_marketplace: 'Another marketplace I do not connect', other: 'Another way' }

export const AUDIT_ACTION_LABEL: Record<string, string> = {
  'sale.manual_recorded': 'Manual sale recorded',
  'finance.adjustment_recorded': 'Finance correction recorded',
  'stock.sale_committed': 'Stock taken for the sale',
  'stock.restocked': 'Units put back in stock',
  'order.conflict_flagged': 'Conflict flagged: not enough stock',
  'conflict.resolved': 'Conflict closed by you',
  'product.status_changed': 'Product status changed',
}
export const auditActionLabel = (action: string): string => (Object.hasOwn(AUDIT_ACTION_LABEL, action) ? AUDIT_ACTION_LABEL[action]! : action.startsWith('listing.') ? 'Listing change on a marketplace' : 'Another recorded change')

/** Error and refusal codes of the sales server functions, as sentences. */
export const SALES_ERRORS: Record<string, string> = {
  not_found: 'This sale or product no longer exists, or no product has that SKU.',
  invalid_input: 'Some of the values were not accepted. Check them and try again.',
  product_archived: 'That product is archived. A sale cannot be recorded against it; restore it first.',
  idempotency_mismatch: 'This form was already used to record a different sale. Nothing new was written. Start a new form to record this one.',
  currency_mismatch: 'The currency does not match. Use the currency of the order line.',
  zero_amount: 'The amount cannot be zero.',
  sign_not_allowed: 'A fee or a refund is money you pay out, so enter it as a negative amount. Use "Adjustment" for money you gain back.',
  line_unmatched: 'This sale matched no local listing, so no stock can be put back.',
  restock_not_approved: 'You have to approve putting the units back first.',
  nothing_to_restock: 'Nothing is left to put back: every sold unit is already restocked.',
  exceeds_restockable: 'That is more than the units still sold and not yet put back.',
  unmatched: 'This sale matched no local listing, so no stock can be put back.',
  version_conflict: 'This conflict changed since you opened it. The latest version is shown; check it and decide again.',
  already_resolved: 'This conflict was already closed. The latest state is shown; nothing was changed.',
}
export const SALES_ERROR_CODES: readonly string[] = Object.keys(SALES_ERRORS)
export const salesErrorText = (code: string | null | undefined): string | undefined => (code !== null && code !== undefined && Object.hasOwn(SALES_ERRORS, code) ? SALES_ERRORS[code]! : undefined)

/** The sentence for a refusal/error code from a sales write; unknown codes get the generic one from `messages.ts` (done by the caller via `publicMessage`). */
export const DELIST_DECISION_TEXT: Record<string, string> = {
  would_queue: 'Will be withdrawn', queued: 'Withdrawal queued', already_requested: 'Withdrawal already requested', refused: 'Cannot be withdrawn automatically',
}
export const delistDecisionText = (decision: string): string => pick(DELIST_DECISION_TEXT, decision, 'Not confirmed')
export const delistDecisionTone = (decision: string): Tone => pick<Tone>({ would_queue: 'brand', queued: 'brand', already_requested: 'gray', refused: 'warning' }, decision, 'warning')

export const STOCK_OUTCOME_TEXT: Record<string, string> = {
  committed: 'All the units are in stock.',
  partial_conflict: 'Only some of the units are in stock. The rest becomes an order conflict.',
  conflict: 'No unit is in stock. This becomes an order conflict.',
}
export const stockOutcomeText = (outcome: string): string => pick(STOCK_OUTCOME_TEXT, outcome, 'The stock effect is not confirmed.')
