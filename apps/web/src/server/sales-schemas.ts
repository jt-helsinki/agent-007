// Input schemas of the sales server functions (task S05). Imported by the server-function file, and so by the browser bundle: only zod and the PURE
// domain package may be imported here. No schema carries a workspace id (the workspace is `context.workspace`). Money crosses as
// `{ minor: "<decimal string>", currency }`, dates as ISO 8601 strings, owner notes are trimmed text of 3 to 1000 characters.
import { ADJUSTMENT_KINDS, CLIENT_KEY_PATTERN, CONFLICT_RESOLUTION_KINDS, CURRENCY_EXPONENTS, FULFILMENT_STATES, NOTE_MAX, NOTE_MIN, PAYMENT_STATES, RESTOCK_REASONS, isValidNote } from '@marketplace/domain'
import { z } from 'zod'

const uuid = z.uuid()
const currency = z.enum(Object.keys(CURRENCY_EXPONENTS) as [keyof typeof CURRENCY_EXPONENTS, ...(keyof typeof CURRENCY_EXPONENTS)[]])
/** Unsigned exact amount in minor units (a decimal string, at most 16 digits). */
const unsignedMoney = z.strictObject({ minor: z.string().regex(/^\d{1,16}$/), currency })
/** Signed exact amount in minor units (a fee or refund is negative; the domain rule checks the sign per kind). */
const signedMoney = z.strictObject({ minor: z.string().regex(/^-?\d{1,16}$/), currency })

export const clientKey = z.string().regex(CLIENT_KEY_PATTERN)
const note = z.string().trim().min(NOTE_MIN).max(NOTE_MAX).refine(isValidNote, 'invalid_note')
const iso = z.iso.datetime({ offset: true })
const quantity = z.number().int().min(1).max(100_000)

/** Same list as `MANUAL_SALE_SOURCES` in `@marketplace/db` (a test keeps them equal). */
export const MANUAL_SALE_SOURCE_VALUES = ['in_person', 'direct', 'other_marketplace', 'other'] as const
export const SALES_SORT_VALUES = ['ordered', 'order', 'sku'] as const
export const CONFLICT_FILTER_VALUES = ['open', 'resolved', 'dismissed', 'none'] as const

export const listSalesInput = z.strictObject({
  accountIds: z.array(uuid).max(50).optional(),
  providerKeys: z.array(z.string().regex(/^[a-z][a-z0-9_]*$/).max(40)).max(20).optional(),
  from: iso.optional(),
  /** Exclusive upper bound. */
  to: iso.optional(),
  paymentStates: z.array(z.enum(PAYMENT_STATES)).max(PAYMENT_STATES.length).optional(),
  fulfilmentStates: z.array(z.enum(FULFILMENT_STATES)).max(FULFILMENT_STATES.length).optional(),
  match: z.enum(['matched', 'unmatched']).optional(),
  conflict: z.enum(CONFLICT_FILTER_VALUES).optional(),
  search: z.string().trim().max(100).optional(),
  sort: z.enum(SALES_SORT_VALUES).optional(),
  direction: z.enum(['asc', 'desc']).optional(),
  page: z.number().int().min(1).max(100_000).optional(),
  pageSize: z.number().int().min(1).max(100).optional(),
})

export const saleIdInput = z.strictObject({ orderLineId: uuid })
export const conflictIdInput = z.strictObject({ conflictId: uuid })
export const listConflictsInput = z.strictObject({
  status: z.enum(['open', 'resolved', 'dismissed', 'closed']).optional(),
  page: z.number().int().min(1).max(100_000).optional(),
  pageSize: z.number().int().min(1).max(100).optional(),
})

const saleDate = iso.refine((v) => { const t = Date.parse(v); return t >= Date.parse('2000-01-01T00:00:00Z') && t <= Date.now() + 86_400_000 }, 'date_out_of_range')

const manualSaleFields = {
  /** Exactly one of `productId` and `sku`. */
  productId: uuid.optional(),
  sku: z.string().trim().min(1).max(100).optional(),
  quantity,
  unitPrice: unsignedMoney,
  soldAt: saleDate,
  source: z.enum(MANUAL_SALE_SOURCE_VALUES),
  reason: note,
}
const exactlyOneProduct = (v: { productId?: string | undefined; sku?: string | undefined }) => (v.productId === undefined) !== (v.sku === undefined)

export const previewManualSaleInput = z.strictObject(manualSaleFields).refine(exactlyOneProduct, 'product_required')
export const recordManualSaleInput = z.strictObject({ ...manualSaleFields, idempotencyKey: clientKey }).refine(exactlyOneProduct, 'product_required')

export const recordAdjustmentInput = z.strictObject({
  orderLineId: uuid,
  kind: z.enum(ADJUSTMENT_KINDS),
  amount: signedMoney,
  /** Default: now. */
  effectiveAt: saleDate.optional(),
  reason: note,
  idempotencyKey: clientKey,
})

export const previewRestockInput = z.strictObject({ orderLineId: uuid, quantity })
export const confirmRestockInput = z.strictObject({
  orderLineId: uuid,
  reason: z.enum(RESTOCK_REASONS),
  quantity,
  /** Must be exactly `true`: the owner decided to put the units back. */
  restockApproved: z.literal(true),
  note,
  idempotencyKey: clientKey,
})

export const resolveConflictInput = z.strictObject({
  conflictId: uuid,
  expectedVersion: z.number().int().min(1).max(2_000_000_000),
  kind: z.enum(CONFLICT_RESOLUTION_KINDS),
  note,
})
