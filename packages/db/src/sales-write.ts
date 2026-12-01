// Sales writes (task S05, requirements R16 to R20): a manual sale, an append-only finance correction, an explicit restock and the resolution of
// an order conflict. Every write runs in ONE transaction with exactly its audit event(s) (the owner's reason note is stored in the audit event and
// the ledger, never logged), is idempotent by a client key where a retry is possible, and is workspace scoped.
//
// NEVER here: a provider call, a cancellation or refund of a buyer order, a republish. A manual sale delists other channels only through S02's
// `commitSale` (the existing critical `listing.delist` jobs); a refund or cancellation is a FINANCE entry only; a restock changes stock and, for a
// SOLD product with verified remote state, the status (domain rule `restock_approved`), and it says in its result that publishing again needs a
// new approval.
import { and, eq, sql } from 'drizzle-orm'
import {
  CONFLICT_RESOLUTION_KINDS, MANUAL_ACCOUNT_EXTERNAL_ID, MANUAL_ACCOUNT_NAME, MANUAL_FINANCE_SOURCE, MANUAL_PROVIDER_KEY, adjustmentRef, adjustmentRefusal, conflictStatusFor, grossItemMinor, isClientKey, isCurrency, isLiveOrPending,
  isValidNote, listingsToDelist, listingsToSync, manualOrderExternalId, manualRevenueRef, planRestock, previewSaleStock,
  type AdjustmentKind, type ConflictResolutionKind, type ListingFacts, type ManualSaleStockPreview, type RestockReason,
} from '@marketplace/domain'
import type { Db, Tx } from './client.ts'
import { recordAudit } from './audit.ts'
import { InventoryError, transitionProductStatus, type ProductStock } from './inventory.ts'
import { previewListingCommand, type TargetResult } from './listing-commands.ts'
import { commitSale, lineSaleSums, restockSale, type CommitSaleResult } from './sales.ts'
import { auditLogs, customerOrders, financialEntries, listings, marketplaceAccounts, orderConflicts, orderLines, products } from './schema/index.ts'

export type SalesErrorCode =
  | 'not_found' | 'invalid_input' | 'product_archived' | 'idempotency_mismatch' | 'currency_mismatch' | 'zero_amount' | 'sign_not_allowed' | 'line_unmatched'

/** Expected failures of the sales writes; the web layer maps each code to a status. The message never carries a title, note or buyer detail. */
export class SalesError extends Error {
  readonly code: SalesErrorCode
  /** For `invalid_input`: which input field (a fixed name). */
  readonly field: string | null
  constructor(code: SalesErrorCode, field: string | null = null) {
    super(field === null ? code : `${code}: ${field}`)
    this.name = 'SalesError'
    this.code = code
    this.field = field
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const RETRYABLE = new Set(['40P01', '40001'])
const sqlState = (error: unknown): string | undefined => ((error as { cause?: { code?: string } }).cause?.code ?? (error as { code?: string }).code)

/** A transaction retried from the start on a deadlock or serialisation failure (the whole attempt was rolled back; keys make it idempotent). */
async function inRetriedTransaction<T>(db: Db, fn: (tx: Tx) => Promise<T>, attempts = 3): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await db.transaction(fn)
    } catch (error) {
      const state = sqlState(error)
      if (attempt >= attempts || state === undefined || !RETRYABLE.has(state)) throw error
    }
  }
}

const toFacts = (l: typeof listings.$inferSelect): ListingFacts => ({ id: l.id, accountId: l.accountId, desiredState: l.desiredState, observedState: l.observedState, operationState: l.operationState })
const requireNote = (note: string): void => { if (!isValidNote(note)) throw new SalesError('invalid_input', 'note') }
const requireKey = (key: string): void => { if (!isClientKey(key)) throw new SalesError('invalid_input', 'key') }

// ---------------------------------------------------------------------------------------------------------------------------------
// Manual sale (R20)

export const MANUAL_SALE_SOURCES = ['in_person', 'direct', 'other_marketplace', 'other'] as const
export type ManualSaleSource = (typeof MANUAL_SALE_SOURCES)[number]

export type ManualSaleInput = {
  readonly workspaceId: string
  readonly productRef: { readonly productId: string } | { readonly sku: string }
  readonly quantity: number
  readonly unitPriceMinor: bigint
  readonly currency: string
  readonly soldAt: Date
  readonly source: ManualSaleSource
  readonly reason: string
}

export type ManualSalePreview = {
  readonly product: { readonly id: string; readonly sku: string; readonly title: string | null; readonly status: string; readonly onHand: number; readonly reserved: number; readonly available: number; readonly currency: string }
  readonly stock: ManualSaleStockPreview
  readonly totalMinor: bigint
  /** The currency of the sale (the amount's), which may differ from the product's. */
  readonly currency: string
  /** Every live or pending listing that would be withdrawn (the manual sale includes the channel, there is no source marketplace), with what a delist would do now. */
  readonly delists: readonly (TargetResult & { readonly providerKey: string; readonly displayName: string })[]
  /** Listings that keep selling and would be told the new available quantity. */
  readonly quantityUpdates: readonly { readonly listingId: string; readonly accountId: string; readonly desiredQuantity: number }[]
  readonly currencyDiffersFromProduct: boolean
}

type ProductRow = typeof products.$inferSelect

async function findProduct(db: Db | Tx, workspaceId: string, ref: ManualSaleInput['productRef']): Promise<ProductRow> {
  const where = 'productId' in ref
    ? (UUID.test(ref.productId) ? and(eq(products.workspaceId, workspaceId), eq(products.id, ref.productId)) : undefined)
    : and(eq(products.workspaceId, workspaceId), eq(products.sku, ref.sku.slice(0, 100)))
  if (!where) throw new SalesError('not_found')
  const [row] = await db.select().from(products).where(where)
  if (!row) throw new SalesError('not_found')
  if (row.archivedAt !== null) throw new SalesError('product_archived')
  return row
}

function checkSaleInput(input: ManualSaleInput): void {
  if (!Number.isInteger(input.quantity) || input.quantity < 1 || input.quantity > 100_000) throw new SalesError('invalid_input', 'quantity')
  if (input.unitPriceMinor < 0n || input.unitPriceMinor > 2n ** 53n) throw new SalesError('invalid_input', 'price')
  if (!isCurrency(input.currency)) throw new SalesError('invalid_input', 'currency')
  if (!(input.soldAt instanceof Date) || Number.isNaN(input.soldAt.getTime())) throw new SalesError('invalid_input', 'date')
  if (!(MANUAL_SALE_SOURCES as readonly string[]).includes(input.source)) throw new SalesError('invalid_input', 'source')
  requireNote(input.reason)
}

/** What recording this sale would do now. Writes nothing; the stock figures come from the same planner `commitSale` uses. */
export async function previewManualSale(db: Db, input: ManualSaleInput): Promise<ManualSalePreview> {
  checkSaleInput(input)
  const product = await findProduct(db, input.workspaceId, input.productRef)
  const stock = previewSaleStock({ onHand: product.onHand, reserved: product.reserved }, input.quantity)
  if (stock.outcome === 'invalid') throw new SalesError('invalid_input', 'quantity')
  const listingRows = await db
    .select({ listing: listings, providerKey: marketplaceAccounts.providerKey, displayName: marketplaceAccounts.displayName })
    .from(listings).innerJoin(marketplaceAccounts, eq(marketplaceAccounts.id, listings.accountId))
    .where(and(eq(listings.workspaceId, input.workspaceId), eq(listings.productId, product.id)))
  const facts = listingRows.map((r) => toFacts(r.listing))
  const byId = new Map(listingRows.map((r) => [r.listing.id, r]))
  const delistFacts = stock.effects.exhausted ? listingsToDelist(facts, { soldAccountId: null, manual: true }) : []
  const decisions = delistFacts.length === 0 ? [] : await previewListingCommand(db, { workspaceId: input.workspaceId, command: 'delist', targets: delistFacts.map((l) => ({ listingId: l.id })) })
  const delisted = new Set(delistFacts.map((l) => l.id))
  return {
    product: { id: product.id, sku: product.sku, title: product.title ?? product.originalTitle, status: product.status, onHand: product.onHand, reserved: product.reserved, available: product.onHand - product.reserved, currency: product.currency },
    stock, totalMinor: grossItemMinor(input.unitPriceMinor, input.quantity), currency: input.currency,
    delists: decisions.map((d) => ({ ...d, providerKey: byId.get(d.listingId)?.providerKey ?? '', displayName: byId.get(d.listingId)?.displayName ?? '' })),
    quantityUpdates: stock.effects.quantityChanged && allocatedAny(stock)
      ? listingsToSync(facts).filter((l) => !delisted.has(l.id)).map((l) => ({ listingId: l.id, accountId: l.accountId, desiredQuantity: stock.effects.desiredQuantity }))
      : [],
    currencyDiffersFromProduct: product.currency !== input.currency,
  }
}
const allocatedAny = (s: ManualSaleStockPreview): boolean => s.allocated > 0

/** The single pseudo account every manual sale hangs on: provider `manual`, never enabled, no credential, so no poller, matrix column or reconciliation ever touches it. */
async function ensureManualAccount(tx: Tx, workspaceId: string): Promise<string> {
  await tx.insert(marketplaceAccounts)
    .values({ workspaceId, providerKey: MANUAL_PROVIDER_KEY, displayName: MANUAL_ACCOUNT_NAME, externalAccountId: MANUAL_ACCOUNT_EXTERNAL_ID, environment: 'production', enabled: false })
    .onConflictDoNothing()
  const [row] = await tx.select({ id: marketplaceAccounts.id }).from(marketplaceAccounts)
    .where(and(eq(marketplaceAccounts.workspaceId, workspaceId), eq(marketplaceAccounts.providerKey, MANUAL_PROVIDER_KEY), eq(marketplaceAccounts.externalAccountId, MANUAL_ACCOUNT_EXTERNAL_ID), eq(marketplaceAccounts.environment, 'production')))
  return row!.id
}

export type ManualSaleResult = {
  readonly replayed: boolean
  readonly orderId: string
  readonly orderLineId: string
  readonly sale: CommitSaleResult
}

/**
 * Records a manual sale: the order and its line on the manual account, the revenue entry, then S02's `commitSale(manual: true)` in the SAME
 * transaction (stock, conflict R19, delist jobs, notification). Idempotent by `clientKey`: a repeat returns the stored result and writes nothing;
 * the same key with a different request is `idempotency_mismatch`. Never negative stock: a shortfall becomes an open conflict.
 */
export async function recordManualSale(db: Db, input: ManualSaleInput & { readonly userId: string; readonly clientKey: string }): Promise<ManualSaleResult> {
  checkSaleInput(input)
  requireKey(input.clientKey)
  const { workspaceId } = input
  return inRetriedTransaction(db, async (tx) => {
    const product = await findProduct(tx, workspaceId, input.productRef)
    const accountId = await ensureManualAccount(tx, workspaceId)
    const externalOrderId = manualOrderExternalId(input.clientKey)
    const [created] = await tx.insert(customerOrders)
      .values({
        workspaceId, accountId, externalOrderId, orderedAt: input.soldAt, paymentState: 'paid', paidAt: input.soldAt, totalMinor: grossItemMinor(input.unitPriceMinor, input.quantity), currency: input.currency, externalStatus: input.source,
      })
      .onConflictDoNothing()
      .returning({ id: customerOrders.id })

    if (!created) {
      // A repeat (or the loser of a concurrent twin: the insert waited for the winner's commit). Same request or a refusal.
      const [existing] = await tx.select({ orderId: customerOrders.id, lineId: orderLines.id, productId: orderLines.productId, quantity: orderLines.quantity, price: orderLines.unitPriceMinor, currency: orderLines.currency })
        .from(customerOrders).innerJoin(orderLines, eq(orderLines.orderId, customerOrders.id))
        .where(and(eq(customerOrders.workspaceId, workspaceId), eq(customerOrders.accountId, accountId), eq(customerOrders.externalOrderId, externalOrderId)))
      if (!existing || existing.productId !== product.id || existing.quantity !== input.quantity || existing.price !== input.unitPriceMinor || existing.currency !== input.currency) {
        throw new SalesError('idempotency_mismatch')
      }
      const sale = await commitSale(tx, { workspaceId, orderLineId: existing.lineId, manual: true })
      return { replayed: true, orderId: existing.orderId, orderLineId: existing.lineId, sale }
    }

    const [line] = await tx.insert(orderLines)
      .values({
        workspaceId, orderId: created.id, productId: product.id, externalLineId: '1', titleSnapshot: product.title ?? product.originalTitle, skuSnapshot: product.sku, categorySnapshot: product.category,
        ...(product.costMinor === null ? {} : { costSnapshotMinor: product.costMinor, costSnapshotCurrency: product.currency }),
        quantity: input.quantity, unitPriceMinor: input.unitPriceMinor, currency: input.currency,
      })
      .returning({ id: orderLines.id })
    const lineId = line!.id
    await tx.insert(financialEntries).values({
      workspaceId, accountId, orderId: created.id, orderLineId: lineId, entryType: 'revenue', currency: input.currency, amountMinor: grossItemMinor(input.unitPriceMinor, input.quantity),
      effectiveAt: input.soldAt, source: MANUAL_FINANCE_SOURCE, sourceRef: manualRevenueRef(input.clientKey), completeness: 'complete',
    })
    await recordAudit(tx, {
      workspaceId, actor: { type: 'user', userId: input.userId }, source: 'ui', action: 'sale.manual_recorded', targetType: 'order_line', targetId: lineId,
      change: { orderId: created.id, productId: product.id, quantity: input.quantity, unitPriceMinor: input.unitPriceMinor, currency: input.currency, soldAt: input.soldAt, saleSource: input.source, reason: input.reason }, correlationId: lineId,
    })
    const sale = await commitSale(tx, { workspaceId, orderLineId: lineId, manual: true })
    return { replayed: false, orderId: created.id, orderLineId: lineId, sale }
  })
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Finance corrections (append-only)

export type AdjustmentInput = {
  readonly workspaceId: string
  readonly userId: string
  readonly orderLineId: string
  readonly kind: AdjustmentKind
  readonly amountMinor: bigint
  readonly currency: string
  readonly effectiveAt: Date
  readonly reason: string
  readonly clientKey: string
}

export type AdjustmentResult = {
  readonly replayed: boolean
  readonly entry: { readonly id: string; readonly entryType: string; readonly currency: string; readonly amountMinor: bigint; readonly effectiveAt: Date; readonly source: string; readonly completeness: string }
}

/**
 * One NEW `financial_entries` row (type fee, refund, shipping or adjustment; source `manual`; signed exact amount in the line's currency). Past rows
 * are never edited. It changes NO stock and NO order state: a refund recorded here is a finance event only (restock is `confirmRestock`).
 * Idempotent by `clientKey` (the entry's source reference); a different request under the same key is `idempotency_mismatch`.
 */
export async function recordFinanceAdjustment(db: Db, input: AdjustmentInput): Promise<AdjustmentResult> {
  requireKey(input.clientKey)
  requireNote(input.reason)
  if (!UUID.test(input.orderLineId)) throw new SalesError('not_found')
  if (!isCurrency(input.currency)) throw new SalesError('invalid_input', 'currency')
  if (!(input.effectiveAt instanceof Date) || Number.isNaN(input.effectiveAt.getTime())) throw new SalesError('invalid_input', 'date')
  const refusal = adjustmentRefusal(input.kind, input.amountMinor)
  if (refusal) throw new SalesError(refusal)
  const { workspaceId } = input
  return inRetriedTransaction(db, async (tx) => {
    const [line] = await tx.select({ id: orderLines.id, orderId: orderLines.orderId, currency: orderLines.currency, accountId: customerOrders.accountId })
      .from(orderLines).innerJoin(customerOrders, and(eq(customerOrders.id, orderLines.orderId), eq(customerOrders.workspaceId, orderLines.workspaceId)))
      .where(and(eq(orderLines.id, input.orderLineId), eq(orderLines.workspaceId, workspaceId)))
    if (!line) throw new SalesError('not_found')
    if (line.currency !== input.currency) throw new SalesError('currency_mismatch')
    const ref = adjustmentRef(input.clientKey)
    const [created] = await tx.insert(financialEntries)
      .values({ workspaceId, accountId: line.accountId, orderId: line.orderId, orderLineId: line.id, entryType: input.kind, currency: input.currency, amountMinor: input.amountMinor, effectiveAt: input.effectiveAt, source: MANUAL_FINANCE_SOURCE, sourceRef: ref, completeness: 'complete' })
      .onConflictDoNothing()
      .returning()
    if (!created) {
      const [existing] = await tx.select().from(financialEntries).where(and(eq(financialEntries.workspaceId, workspaceId), eq(financialEntries.accountId, line.accountId), eq(financialEntries.source, MANUAL_FINANCE_SOURCE), eq(financialEntries.sourceRef, ref)))
      if (!existing || existing.orderLineId !== line.id || existing.entryType !== input.kind || existing.amountMinor !== input.amountMinor || existing.currency !== input.currency) throw new SalesError('idempotency_mismatch')
      return { replayed: true, entry: entryOf(existing) }
    }
    await recordAudit(tx, {
      workspaceId, actor: { type: 'user', userId: input.userId }, source: 'ui', action: 'finance.adjustment_recorded', targetType: 'order_line', targetId: line.id,
      change: { entryId: created.id, entryType: input.kind, amountMinor: input.amountMinor, currency: input.currency, effectiveAt: input.effectiveAt, reason: input.reason }, correlationId: line.id,
    })
    return { replayed: false, entry: entryOf(created) }
  })
}
const entryOf = (e: typeof financialEntries.$inferSelect): AdjustmentResult['entry'] => ({ id: e.id, entryType: e.entryType, currency: e.currency, amountMinor: e.amountMinor, effectiveAt: e.effectiveAt, source: e.source, completeness: e.completeness })

// ---------------------------------------------------------------------------------------------------------------------------------
// Restock (R20): explicit, bounded, never republishes

export type RestockPreview = {
  readonly orderLineId: string
  readonly sold: number
  readonly restocked: number
  readonly maxQuantity: number
  readonly plan: ReturnType<typeof planRestock>
  readonly product: { readonly id: string; readonly sku: string; readonly status: string; readonly onHand: number; readonly reserved: number }
  readonly onHandAfter: number
  /** What the status rules say: a SOLD product with verified remote state and stock back becomes UNLISTED (never LISTED); `held_back` says why not. */
  readonly statusAfter: string
  readonly statusHeldBack: 'remote_state_not_verified' | 'no_stock_to_restore' | null
  /** The listings of the product that still look live or pending: when any exists, remote state is not verified and the status stays. */
  readonly liveListings: number
}

type LineFacts = { readonly lineId: string; readonly productId: string | null }
async function lineOf(db: Db | Tx, workspaceId: string, orderLineId: string): Promise<LineFacts> {
  if (!UUID.test(orderLineId)) throw new SalesError('not_found')
  const [line] = await db.select({ lineId: orderLines.id, productId: orderLines.productId }).from(orderLines).where(and(eq(orderLines.id, orderLineId), eq(orderLines.workspaceId, workspaceId)))
  if (!line) throw new SalesError('not_found')
  return line
}

async function restockFacts(db: Db | Tx, workspaceId: string, productId: string) {
  const [product] = await db.select().from(products).where(and(eq(products.id, productId), eq(products.workspaceId, workspaceId)))
  const rows = await db.select().from(listings).where(and(eq(listings.workspaceId, workspaceId), eq(listings.productId, productId)))
  return { product: product!, live: rows.filter((l) => isLiveOrPending(l)).length }
}

function statusAfterRestock(status: string, remoteVerified: boolean, availableAfter: number): { status: string; heldBack: RestockPreview['statusHeldBack'] } {
  if (status !== 'SOLD') return { status, heldBack: null }
  if (!remoteVerified) return { status, heldBack: 'remote_state_not_verified' }
  if (availableAfter === 0) return { status, heldBack: 'no_stock_to_restore' }
  return { status: 'UNLISTED', heldBack: null }
}

/** What restocking `quantity` units of this line would do. Writes nothing. A refusal is in `plan`, not thrown. */
export async function previewRestock(db: Db, input: { workspaceId: string; orderLineId: string; quantity: number }): Promise<RestockPreview> {
  const line = await lineOf(db, input.workspaceId, input.orderLineId)
  if (line.productId === null) throw new SalesError('line_unmatched')
  const sums = await lineSaleSums(db, input.workspaceId, input.orderLineId)
  const { product, live } = await restockFacts(db, input.workspaceId, line.productId)
  const plan = planRestock(sums.sold, sums.restocked, input.quantity)
  const onHandAfter = plan.ok ? product.onHand + input.quantity : product.onHand
  const after = statusAfterRestock(product.status, live === 0, onHandAfter - product.reserved)
  return {
    orderLineId: input.orderLineId, sold: sums.sold, restocked: sums.restocked, maxQuantity: plan.maxQuantity, plan,
    product: { id: product.id, sku: product.sku, status: product.status, onHand: product.onHand, reserved: product.reserved },
    onHandAfter, statusAfter: plan.ok ? after.status : product.status, statusHeldBack: plan.ok ? after.heldBack : null, liveListings: live,
  }
}

export type ConfirmRestockInput = {
  readonly workspaceId: string
  readonly userId: string
  readonly orderLineId: string
  readonly reason: RestockReason
  readonly quantity: number
  /** Must be exactly `true`. */
  readonly restockApproved: boolean
  readonly note: string
  readonly clientKey: string
}

export type ConfirmRestockResult =
  | { readonly status: 'restocked'; readonly replayed: boolean; readonly movementId: string; readonly product: ProductStock; readonly statusChanged: boolean; readonly statusHeldBack: RestockPreview['statusHeldBack']; readonly republishRequiresApproval: true }
  | { readonly status: 'refused'; readonly code: 'restock_not_approved' | 'nothing_to_restock' | 'exceeds_restockable' | 'unmatched'; readonly maxQuantity: number }

/**
 * Puts units of a sold line back on hand (`cancellation` or `return_restock`), only with `restockApproved === true`, never more than sold minus
 * restocked, with a mandatory reason, idempotent by `clientKey`. A SOLD product whose remote state is verified (no live or pending listing) and that
 * has stock again moves to UNLISTED by the existing domain rule; it is NEVER republished (`republishRequiresApproval`: a new approval is needed).
 */
export async function confirmRestock(db: Db, input: ConfirmRestockInput): Promise<ConfirmRestockResult> {
  requireKey(input.clientKey)
  requireNote(input.note)
  if (!Number.isInteger(input.quantity) || input.quantity < 1 || input.quantity > 100_000) throw new SalesError('invalid_input', 'quantity')
  if (input.reason !== 'cancellation' && input.reason !== 'return_restock') throw new SalesError('invalid_input', 'reason')
  const { workspaceId, orderLineId } = input
  try {
    return await inRetriedTransaction(db, async (tx): Promise<ConfirmRestockResult> => {
      const line = await lineOf(tx, workspaceId, orderLineId)
      if (line.productId === null) return { status: 'refused', code: 'unmatched', maxQuantity: 0 }
      if (input.restockApproved !== true) return { status: 'refused', code: 'restock_not_approved', maxQuantity: (await previewMax(tx, workspaceId, orderLineId)) }
      const result = await restockSale(tx, {
        workspaceId, orderLineId, reason: input.reason, quantity: input.quantity, restockApproved: true, discriminator: `ui:${input.clientKey}`,
        actor: { type: 'user', userId: input.userId }, source: 'ui', note: input.note,
      })
      if (result.status === 'refused') {
        const max = await previewMax(tx, workspaceId, orderLineId)
        const code = result.code === 'exceeds_sold' ? (max === 0 ? 'nothing_to_restock' : 'exceeds_restockable') : result.code === 'unmatched' ? 'unmatched' : 'restock_not_approved'
        return { status: 'refused', code, maxQuantity: max }
      }
      if (result.replayed) return { status: 'restocked', replayed: true, movementId: result.movementId, product: result.product, statusChanged: false, statusHeldBack: null, republishRequiresApproval: true }
      // The product row is locked by the restock. Decide the status from the listings now.
      const { live } = await restockFacts(tx, workspaceId, line.productId)
      const decided = statusAfterRestock(result.product.status, live === 0, result.product.available)
      let product = result.product
      let statusChanged = false
      if (result.product.status === 'SOLD' && decided.heldBack === null) {
        const moved = await transitionProductStatus(tx, { workspaceId, productId: line.productId, event: { type: 'restock_approved', remoteStateVerified: true, availableAfter: result.product.available } })
        if (moved.ok && moved.changed) {
          statusChanged = true
          product = moved.product
          await recordAudit(tx, {
            workspaceId, actor: { type: 'user', userId: input.userId }, source: 'ui', action: 'product.status_changed', targetType: 'product', targetId: line.productId,
            change: { from: 'SOLD', to: 'UNLISTED', event: 'restock_approved', orderLineId }, correlationId: orderLineId,
          })
        }
      }
      return { status: 'restocked', replayed: false, movementId: result.movementId, product, statusChanged, statusHeldBack: decided.heldBack, republishRequiresApproval: true }
    })
  } catch (error) {
    if (error instanceof InventoryError && error.code === 'idempotency_key_reused') throw new SalesError('idempotency_mismatch')
    throw error
  }
}
async function previewMax(tx: Tx, workspaceId: string, orderLineId: string): Promise<number> {
  const sums = await lineSaleSums(tx, workspaceId, orderLineId)
  return Math.max(0, sums.sold - sums.restocked)
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Conflict resolution (R19): the owner acts outside the app; nothing is cancelled or refunded here

export type ResolveConflictInput = {
  readonly workspaceId: string
  readonly userId: string
  readonly conflictId: string
  readonly expectedVersion: number
  readonly kind: ConflictResolutionKind
  readonly note: string
}

export type ResolveConflictResult =
  | { readonly status: 'resolved'; readonly replayed: boolean; readonly conflictId: string; readonly closedAs: 'resolved' | 'dismissed' }
  | { readonly status: 'version_conflict'; readonly conflictId: string }
  | { readonly status: 'already_resolved'; readonly conflictId: string }

/**
 * open -> resolved (or dismissed for `ignored`) with the owner's note and one of a closed set of kinds. Version checked; a repeat with the same kind
 * and note is a replay, a different resolution of a closed conflict is `already_resolved`. Stock, orders and finance are not touched.
 */
export async function resolveConflict(db: Db, input: ResolveConflictInput): Promise<ResolveConflictResult> {
  requireNote(input.note)
  if (!(CONFLICT_RESOLUTION_KINDS as readonly string[]).includes(input.kind)) throw new SalesError('invalid_input', 'kind')
  if (!Number.isInteger(input.expectedVersion) || input.expectedVersion < 1) throw new SalesError('invalid_input', 'version')
  if (!UUID.test(input.conflictId)) throw new SalesError('not_found')
  const { workspaceId, conflictId } = input
  return db.transaction(async (tx): Promise<ResolveConflictResult> => {
    const [row] = await tx.select().from(orderConflicts).where(and(eq(orderConflicts.id, conflictId), eq(orderConflicts.workspaceId, workspaceId))).for('update')
    if (!row) throw new SalesError('not_found')
    if (row.status !== 'open') {
      const [prior] = await tx.select({ change: auditLogs.change }).from(auditLogs)
        .where(and(eq(auditLogs.workspaceId, workspaceId), eq(auditLogs.targetType, 'order_conflict'), eq(auditLogs.targetId, conflictId), eq(auditLogs.action, 'conflict.resolved')))
        .orderBy(sql`${auditLogs.occurredAt} desc`).limit(1)
      const change = (prior?.change ?? {}) as { kind?: unknown }
      if (change.kind === input.kind && row.resolutionNote === input.note) return { status: 'resolved', replayed: true, conflictId, closedAs: row.status === 'dismissed' ? 'dismissed' : 'resolved' }
      return { status: 'already_resolved', conflictId }
    }
    if (row.version !== input.expectedVersion) return { status: 'version_conflict', conflictId }
    const closedAs = conflictStatusFor(input.kind)
    await tx.update(orderConflicts).set({ status: closedAs, resolutionNote: input.note, resolvedAt: new Date(), version: sql`${orderConflicts.version} + 1` }).where(eq(orderConflicts.id, conflictId))
    await recordAudit(tx, {
      workspaceId, actor: { type: 'user', userId: input.userId }, source: 'ui', action: 'conflict.resolved', targetType: 'order_conflict', targetId: conflictId,
      change: { orderLineId: row.orderLineId, kind: input.kind, closedAs, note: input.note, unfulfilled: row.unfulfilledQuantity }, correlationId: row.orderLineId,
    })
    return { status: 'resolved', replayed: false, conflictId, closedAs }
  })
}
