// Sales screen rules (task S05, requirements R16 to R20, R24). Pure and deterministic: no I/O, no clock. The database layer
// (packages/db `sales-read.ts`, `sales-write.ts`) loads the facts and writes; these functions DECIDE: how finance entries add up
// (and when a figure is UNKNOWN rather than zero), which signs an owner correction may carry, how a manual sale is keyed, what a
// restock may restore and which closed set a conflict resolution comes from. Nothing here ever cancels, refunds or republishes.
import { planMovement, type InventoryState } from './inventory.ts'
import { restockableUnits, saleEffects, type SaleEffects } from './sales.ts'

// ---------------------------------------------------------------------------------------------------------------------------------
// Manual (offline) sales: a `manual` provider account stands in for "no marketplace" (the schema needs an account on every order)

/** The provider key of the single pseudo account every manual sale is stored under. It is never enabled, never has a credential, never polled. */
export const MANUAL_PROVIDER_KEY = 'manual'
export const MANUAL_ACCOUNT_EXTERNAL_ID = 'manual-sales'
export const MANUAL_ACCOUNT_NAME = 'Manual sales'
export const MANUAL_FINANCE_SOURCE = 'manual'
export const isManualProvider = (providerKey: string): boolean => providerKey === MANUAL_PROVIDER_KEY

/** The idempotency key a client supplies: 8 to 64 characters of `[A-Za-z0-9_-]` (a UUID fits). */
export const CLIENT_KEY_PATTERN = /^[A-Za-z0-9_-]{8,64}$/
export const isClientKey = (value: unknown): value is string => typeof value === 'string' && CLIENT_KEY_PATTERN.test(value)

/** `customer_orders.external_order_id` of a manual sale: unique per (account, id), so one key is one order. */
export const manualOrderExternalId = (clientKey: string): string => `manual:${clientKey}`
/** `financial_entries.source_ref` of a manual sale's revenue. */
export const manualRevenueRef = (clientKey: string): string => `rev:manual:${clientKey}`
/** `financial_entries.source_ref` of an owner correction. */
export const adjustmentRef = (clientKey: string): string => `adj:v1:${clientKey}`

export type ManualSaleStockPreview = {
  readonly requested: number
  /** Units that would be taken from stock (the part that is available). */
  readonly allocated: number
  readonly unfulfilled: number
  readonly outcome: 'committed' | 'partial_conflict' | 'conflict'
  readonly after: InventoryState
  readonly becomesSold: boolean
  readonly effects: SaleEffects
}

/**
 * What a direct sale of `quantity` units does to `state`: the SAME planner `commitSale` uses (`planMovement`), so the preview cannot differ
 * from the later effect. `invalid` for a quantity the ledger refuses.
 */
export function previewSaleStock(state: InventoryState, quantity: number): ManualSaleStockPreview | { readonly outcome: 'invalid' } {
  const plan = planMovement(state, { reason: 'sale', quantity, orderLineId: 'preview', fromReservation: false, idempotencyKey: 'preview' })
  if (plan.kind === 'invalid') return { outcome: 'invalid' }
  const taken = plan.kind === 'applied' ? plan : plan.partial
  const after = taken ? { onHand: taken.after.onHand, reserved: taken.after.reserved } : { onHand: state.onHand, reserved: state.reserved }
  const allocated = plan.kind === 'applied' ? quantity : plan.allocated
  const unfulfilled = quantity - allocated
  return {
    requested: quantity, allocated, unfulfilled,
    outcome: unfulfilled === 0 ? 'committed' : allocated > 0 ? 'partial_conflict' : 'conflict',
    after, becomesSold: after.onHand === 0 && state.onHand > 0,
    effects: saleEffects({ before: state, after, unfulfilled }),
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Finance corrections (append-only; the reason lives in the audit event)

export const ADJUSTMENT_KINDS = ['fee', 'refund', 'shipping', 'adjustment'] as const
export type AdjustmentKind = (typeof ADJUSTMENT_KINDS)[number]

export type AdjustmentRefusal = 'zero_amount' | 'sign_not_allowed'

/**
 * Signed exact amounts: a positive amount is money the seller gains, a negative one money the seller loses. A fee or a refund is money
 * leaving, so it must be negative (a rebate or a reversal is an `adjustment`); shipping and adjustments may carry either sign. Zero is
 * never a correction (it would be a "known zero" that nobody asserted).
 */
export function adjustmentRefusal(kind: AdjustmentKind, minor: bigint): AdjustmentRefusal | null {
  if (minor === 0n) return 'zero_amount'
  if ((kind === 'fee' || kind === 'refund') && minor > 0n) return 'sign_not_allowed'
  return null
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Adding finance entries up. A missing figure is UNKNOWN, never zero (R24).

export type FinanceEntryFact = {
  readonly entryType: string
  readonly currency: string
  readonly amountMinor: bigint
  readonly completeness: 'complete' | 'estimated' | 'incomplete' | string
  readonly source: string
}

/** known: complete figures; estimated: at least one estimated figure; incomplete: a figure is missing (the amount is only what is recorded); unknown: nothing recorded. */
export type FigureStatus = 'known' | 'estimated' | 'incomplete' | 'unknown'
export type Figure = { readonly status: FigureStatus; readonly amountMinor: bigint | null; readonly currency: string }

/**
 * The figure of one entry type in ONE currency. Entries of other currencies are ignored here (currencies are never summed across; the
 * detail lists them). A placeholder that is `incomplete` and was imported (not manual) is superseded once the owner recorded a manual
 * COMPLETE entry of the same type: that is what the correction is for.
 * `noneMeansZero`: with no entry at all the figure is a known zero (a refund on an order that was never refunded); otherwise `unknown`.
 */
export function summariseFigure(entries: readonly FinanceEntryFact[], entryType: string, currency: string, options: { readonly noneMeansZero?: boolean } = {}): Figure {
  const own = entries.filter((e) => e.entryType === entryType && e.currency === currency)
  const settled = own.some((e) => e.source === MANUAL_FINANCE_SOURCE && e.completeness === 'complete')
  const used = settled ? own.filter((e) => !(e.completeness === 'incomplete' && e.source !== MANUAL_FINANCE_SOURCE)) : own
  if (used.length === 0) return options.noneMeansZero === true ? { status: 'known', amountMinor: 0n, currency } : { status: 'unknown', amountMinor: null, currency }
  const sum = used.reduce((total, e) => total + e.amountMinor, 0n)
  const status: FigureStatus = used.some((e) => e.completeness === 'incomplete') ? 'incomplete' : used.some((e) => e.completeness === 'estimated') ? 'estimated' : 'known'
  return { status, amountMinor: sum, currency }
}

/** Gross item amount: unit price times quantity. */
export const grossItemMinor = (unitPriceMinor: bigint, quantity: number): bigint => unitPriceMinor * BigInt(quantity)

/**
 * Net item amount = gross + fees + refunds + adjustments, only when fees and refunds are both KNOWN or estimated with every figure present
 * (status known/estimated); an unknown or incomplete fee or refund makes the net unknown, never a guess. Estimated stays estimated.
 */
export function netItem(gross: bigint, currency: string, fees: Figure, refunds: Figure, adjustments: Figure): Figure {
  const usable = (f: Figure): boolean => f.status === 'known' || f.status === 'estimated'
  if (!usable(fees) || !usable(refunds)) return { status: 'unknown', amountMinor: null, currency }
  const adj = adjustments.amountMinor ?? 0n
  const status: FigureStatus = fees.status === 'estimated' || refunds.status === 'estimated' || adjustments.status === 'estimated' ? 'estimated' : 'known'
  return { status, amountMinor: gross + (fees.amountMinor ?? 0n) + (refunds.amountMinor ?? 0n) + adj, currency }
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Restock (explicit, bounded, never republishes)

export type RestockPlan =
  | { readonly ok: true; readonly maxQuantity: number }
  | { readonly ok: false; readonly code: 'nothing_to_restock' | 'exceeds_restockable'; readonly maxQuantity: number }

/** `sold` and `restocked` are the line's ledger sums. Refuses a quantity above sold minus already restocked, and any restock of a line that sold nothing. */
export function planRestock(sold: number, restocked: number, quantity: number): RestockPlan {
  const maxQuantity = restockableUnits(sold, restocked)
  if (maxQuantity === 0) return { ok: false, code: 'nothing_to_restock', maxQuantity }
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > maxQuantity) return { ok: false, code: 'exceeds_restockable', maxQuantity }
  return { ok: true, maxQuantity }
}

export const RESTOCK_REPUBLISH_NOTE = 'requires_new_approval' as const

// ---------------------------------------------------------------------------------------------------------------------------------
// Conflict resolution: a closed set, the owner acts outside the app, nothing is cancelled or refunded here

export const CONFLICT_RESOLUTION_KINDS = ['fulfilled_first', 'refund_second', 'restocked', 'ignored'] as const
export type ConflictResolutionKind = (typeof CONFLICT_RESOLUTION_KINDS)[number]
/** `ignored` closes the conflict as `dismissed`, every other kind as `resolved` (the stored status vocabulary of `order_conflicts`). */
export const conflictStatusFor = (kind: ConflictResolutionKind): 'resolved' | 'dismissed' => (kind === 'ignored' ? 'dismissed' : 'resolved')

/** The text fields an owner types: trimmed, 3 to 1000 characters, no control characters except newline and tab. */
export const NOTE_MIN = 3
export const NOTE_MAX = 1000
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/
export const isValidNote = (value: unknown): value is string => typeof value === 'string' && value === value.trim() && value.length >= NOTE_MIN && value.length <= NOTE_MAX && !CONTROL.test(value)
