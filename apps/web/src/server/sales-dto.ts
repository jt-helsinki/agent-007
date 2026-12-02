// Wire shapes of the sales server functions (task S05, docs/ui-data-contract.md *Sales*). Pure: types and mappers only, no I/O. Money crosses the wire ONLY as
// `{ minor: "<decimal string>", currency }` (moneyToJSON); dates are ISO strings; every state or refusal is a stable CODE (never provider text); a figure that is
// not recorded is `{ status: 'unknown', amount: null }`, never zero; currencies are never summed across (every amount carries its own).
import {
  money, moneyToJSON, type Figure, type FigureStatus, type MoneyJson,
} from '@marketplace/domain'
import type {
  AuditView, CompetingSale, ConflictDetail, ConflictRow, ConfirmRestockResult, ManualSalePreview, ManualSaleResult, RemovalView, RestockPreview, SaleDetail, SaleRow, AdjustmentResult,
} from '@marketplace/db'
import { redactChange } from '@marketplace/db'
import type { Json } from './product-dto'

const iso = (d: Date | null): string | null => (d === null ? null : d.toISOString())
/** Only http(s) links are ever sent to the browser; anything else becomes null. */
export const safeUrl = (url: string | null): string | null => (url !== null && /^https?:\/\/[^\s]{1,2000}$/i.test(url) ? url : null)
const moneyDto = (minor: bigint, currency: string): MoneyJson => moneyToJSON(money(minor, currency))

export type FigureDto = { status: FigureStatus; amount: MoneyJson | null }
export const toFigureDto = (f: Figure): FigureDto => ({ status: f.status, amount: f.amountMinor === null ? null : moneyDto(f.amountMinor, f.currency) })

export type AccountRefDto = { id: string; providerKey: string; displayName: string }

export type SaleRowDto = {
  orderLineId: string
  orderId: string
  orderedAt: string
  account: AccountRefDto
  /** True for a manual sale (account `manual`): no marketplace sold it. */
  manual: boolean
  /** The marketplace's order reference (`manual:<key>` for a manual sale). */
  orderReference: string
  sku: string | null
  title: string | null
  productId: string | null
  units: number
  unitPrice: MoneyJson
  gross: MoneyJson
  fees: FigureDto
  refunds: FigureDto
  shipping: FigureDto
  adjustments: FigureDto
  net: FigureDto
  paymentState: string
  cancellationState: string
  fulfilmentState: string
  match: 'matched' | 'unmatched'
  conflict: { id: string | null; status: 'none' | 'open' | 'resolved' | 'dismissed' }
  stock: { sold: number; restocked: number; restockable: number }
  /** Delist / quantity-sync work queued for this sale: none, in_progress, attention (failed or uncertain), complete. */
  syncState: 'none' | 'in_progress' | 'attention' | 'complete'
  /** Finance entries that belong to a whole multi-line order exist (see the detail). */
  hasOrderLevelFinance: boolean
  actions: { canRestock: boolean; canAdjust: boolean; canResolveConflict: boolean }
}

export type SalesListDto = { items: SaleRowDto[]; total: number; page: number; pageSize: number }

export function toSaleRowDto(r: SaleRow): SaleRowDto {
  return {
    orderLineId: r.lineId, orderId: r.orderId, orderedAt: r.orderedAt.toISOString(), account: { ...r.account }, manual: r.manual, orderReference: r.externalOrderId, sku: r.sku, title: r.title, productId: r.productId,
    units: r.quantity, unitPrice: moneyDto(r.unitPriceMinor, r.currency), gross: moneyDto(r.gross, r.currency),
    fees: toFigureDto(r.fees), refunds: toFigureDto(r.refunds), shipping: toFigureDto(r.shipping), adjustments: toFigureDto(r.adjustments), net: toFigureDto(r.net),
    paymentState: r.paymentState, cancellationState: r.cancellationState, fulfilmentState: r.fulfilmentState, match: r.match, conflict: { id: r.conflict.id, status: r.conflict.status },
    stock: { ...r.units }, syncState: r.syncState, hasOrderLevelFinance: r.hasOrderLevelFinance,
    actions: { canRestock: r.productId !== null && r.units.restockable > 0, canAdjust: true, canResolveConflict: r.conflict.status === 'open' },
  }
}
export const toSalesListDto = (l: { items: SaleRow[]; total: number; page: number; pageSize: number }): SalesListDto => ({ items: l.items.map(toSaleRowDto), total: l.total, page: l.page, pageSize: l.pageSize })

export type FinanceEntryDto = { id: string; entryType: string; amount: MoneyJson; effectiveAt: string; source: string; completeness: string; scope: 'line' | 'order'; reason: string | null }
export type MovementDto = { id: string; reason: string; onHandDelta: number; reservedDelta: number; note: string | null; createdAt: string }
export type RemovalDto = {
  listingId: string
  account: AccountRefDto
  desiredState: string
  observedState: string
  operationState: string
  lastError: string | null
  /** http(s) only. */
  externalUrl: string | null
  isSourceListing: boolean
  intents: { intentId: string; operationType: string; status: string; code: string | null; attempts: number; completedAt: string | null }[]
}
export type AuditDto = { id: string; occurredAt: string; actor: { type: string; name: string | null }; action: string; /** Redacted JSON: ids, counts, statuses and the owner's own reason notes. */ change: Json }

export type SaleDetailDto = {
  sale: SaleRowDto
  order: { externalStatus: string | null; paidAt: string | null; /** The opaque marketplace buyer reference, the only buyer detail the schema stores; null for a manual sale. */ buyerRef: string | null; total: MoneyJson; externalUpdatedAt: string | null }
  line: { externalLineId: string; externalSku: string | null; externalListingRef: string | null; category: string | null; cost: MoneyJson | null }
  product: { id: string; sku: string; status: string; onHand: number; reserved: number; archived: boolean } | null
  /** The listing the order matched, with its http(s) link. No order link is stored by the schema, so none is shown. */
  listing: { id: string; externalUrl: string | null } | null
  finance: FinanceEntryDto[]
  movements: MovementDto[]
  removals: RemovalDto[]
  /** What a restock would be bounded by; republishing always needs a new approval (R20). */
  restock: { sold: number; restocked: number; restockable: number; republishRequiresApproval: true }
  conflictId: string | null
  audit: AuditDto[]
}

const toAuditDto = (a: AuditView): AuditDto => ({ id: a.id, occurredAt: a.occurredAt.toISOString(), actor: { type: a.actorType, name: a.actorName }, action: a.action, change: redactChange(a.change) as Json })
const toRemovalDto = (r: RemovalView): RemovalDto => ({
  listingId: r.listingId, account: { ...r.account }, desiredState: r.desiredState, observedState: r.observedState, operationState: r.operationState, lastError: r.lastError, externalUrl: safeUrl(r.externalUrl),
  isSourceListing: r.isSourceListing, intents: r.intents.map((i) => ({ intentId: i.intentId, operationType: i.operationType, status: i.status, code: i.code, attempts: i.attempts, completedAt: iso(i.completedAt) })),
})

export function toSaleDetailDto(d: SaleDetail): SaleDetailDto {
  const currency = d.row.currency
  return {
    sale: toSaleRowDto(d.row),
    order: { externalStatus: d.order.externalStatus, paidAt: iso(d.order.paidAt), buyerRef: d.order.buyerRef, total: moneyDto(d.order.totalMinor, currency), externalUpdatedAt: iso(d.order.externalUpdatedAt) },
    line: {
      externalLineId: d.line.externalLineId, externalSku: d.line.externalSku, externalListingRef: d.line.externalListingRef, category: d.line.categorySnapshot,
      cost: d.line.costSnapshotMinor === null || d.line.costSnapshotCurrency === null ? null : moneyDto(d.line.costSnapshotMinor, d.line.costSnapshotCurrency),
    },
    product: d.product ? { ...d.product } : null,
    listing: d.sourceListing ? { id: d.sourceListing.id, externalUrl: safeUrl(d.sourceListing.externalUrl) } : null,
    finance: d.finance.map((f) => ({ id: f.id, entryType: f.entryType, amount: moneyDto(f.amountMinor, f.currency), effectiveAt: f.effectiveAt.toISOString(), source: f.source, completeness: f.completeness, scope: f.scope, reason: f.reason })),
    movements: d.movements.map((m) => ({ id: m.id, reason: m.reason, onHandDelta: m.onHandDelta, reservedDelta: m.reservedDelta, note: m.note, createdAt: m.createdAt.toISOString() })),
    removals: d.removals.map(toRemovalDto),
    restock: { ...d.row.units, republishRequiresApproval: true },
    conflictId: d.conflictId,
    audit: d.audit.map(toAuditDto),
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Conflicts

export type ConflictRowDto = {
  id: string
  status: string
  version: number
  orderLineId: string
  orderId: string
  orderReference: string
  orderedAt: string
  account: AccountRefDto
  productId: string | null
  sku: string | null
  requestedQuantity: number
  allocatedQuantity: number
  unfulfilledQuantity: number
  resolutionNote: string | null
  resolvedAt: string | null
  createdAt: string
}
const toConflictRowDto = (r: ConflictRow): ConflictRowDto => ({
  id: r.id, status: r.status, version: r.version, orderLineId: r.orderLineId, orderId: r.orderId, orderReference: r.externalOrderId, orderedAt: r.orderedAt.toISOString(), account: { ...r.account },
  productId: r.productId, sku: r.sku, requestedQuantity: r.requestedQuantity, allocatedQuantity: r.allocatedQuantity, unfulfilledQuantity: r.unfulfilledQuantity, resolutionNote: r.resolutionNote,
  resolvedAt: iso(r.resolvedAt), createdAt: r.createdAt.toISOString(),
})
export type ConflictListDto = { items: ConflictRowDto[]; total: number; page: number; pageSize: number }
export const toConflictListDto = (l: { items: ConflictRow[]; total: number; page: number; pageSize: number }): ConflictListDto => ({ items: l.items.map(toConflictRowDto), total: l.total, page: l.page, pageSize: l.pageSize })

export type CompetingSaleDto = { orderLineId: string; orderId: string; orderReference: string; account: AccountRefDto; orderedAt: string; units: number; committedAt: string }
export type ConflictDetailDto = {
  conflict: ConflictRowDto
  /** How the owner closed it (null while open or when the kind is not recorded). The app never cancels or refunds a buyer order itself. */
  resolutionKind: string | null
  product: { id: string; sku: string; status: string; onHand: number; reserved: number; available: number } | null
  /** The sales that took the units before this order arrived: the "first order(s)". */
  competingSales: CompetingSaleDto[]
  audit: AuditDto[]
  actions: { canResolve: boolean }
}
const toCompetingDto = (c: CompetingSale): CompetingSaleDto => ({ orderLineId: c.orderLineId, orderId: c.orderId, orderReference: c.externalOrderId, account: { ...c.account }, orderedAt: c.orderedAt.toISOString(), units: c.quantity, committedAt: c.committedAt.toISOString() })
export const toConflictDetailDto = (d: ConflictDetail): ConflictDetailDto => ({
  conflict: toConflictRowDto(d.row), resolutionKind: d.kind, product: d.product ? { ...d.product } : null, competingSales: d.competing.map(toCompetingDto), audit: d.audit.map(toAuditDto), actions: { canResolve: d.row.status === 'open' },
})

// ---------------------------------------------------------------------------------------------------------------------------------
// Writes

export type ManualSalePreviewDto = {
  product: { id: string; sku: string; title: string | null; status: string; onHand: number; reserved: number; available: number; currency: string }
  total: MoneyJson
  stock: {
    outcome: 'committed' | 'partial_conflict' | 'conflict'
    requested: number
    allocated: number
    unfulfilled: number
    after: { onHand: number; reserved: number; available: number }
    becomesSold: boolean
    /** Nothing available afterwards: every other live listing is withdrawn. */
    exhausted: boolean
    /** Recording would create an order conflict (the units are not there): the shortfall is kept, nothing is cancelled. */
    createsConflict: boolean
  }
  delists: { listingId: string; accountId: string | null; providerKey: string; displayName: string; decision: string; blocks: string[] }[]
  quantityUpdates: { listingId: string; accountId: string; desiredQuantity: number }[]
  currencyDiffersFromProduct: boolean
}

export function toManualSalePreviewDto(p: ManualSalePreview): ManualSalePreviewDto {
  const s = p.stock
  return {
    product: { ...p.product }, total: moneyDto(p.totalMinor, p.currency),
    stock: {
      outcome: s.outcome, requested: s.requested, allocated: s.allocated, unfulfilled: s.unfulfilled, after: { onHand: s.after.onHand, reserved: s.after.reserved, available: s.after.onHand - s.after.reserved },
      becomesSold: s.becomesSold, exhausted: s.effects.exhausted, createsConflict: s.unfulfilled > 0,
    },
    delists: p.delists.map((d) => ({ listingId: d.listingId, accountId: d.accountId, providerKey: d.providerKey, displayName: d.displayName, decision: d.decision, blocks: d.blocks.map((b) => b.code) })),
    quantityUpdates: p.quantityUpdates.map((q) => ({ ...q })),
    currencyDiffersFromProduct: p.currencyDiffersFromProduct,
  }
}

export type DelistOutcomeDto = { listingId: string; accountId: string; decision: 'queued' | 'already_requested' | 'refused'; blocks: string[] }
export type RecordManualSaleResultDto = {
  replayed: boolean
  orderId: string
  orderLineId: string
  outcome: 'committed' | 'conflict'
  allocated: number
  unfulfilled: number
  conflictId: string | null
  becameSold: boolean
  product: { onHand: number; reserved: number; available: number; status: string }
  delists: DelistOutcomeDto[]
  quantitySynced: number
}

export function toManualSaleResultDto(r: ManualSaleResult): RecordManualSaleResultDto {
  const s = r.sale
  if (s.status !== 'committed' && s.status !== 'conflict') throw new Error('manual sale was not committed')
  const product = { onHand: s.product.onHand, reserved: s.product.reserved, available: s.product.available, status: s.product.status }
  const delists = s.delists.map((d) => ({ listingId: d.listingId, accountId: d.accountId, decision: d.decision, blocks: [...d.blocks] }))
  return s.status === 'committed'
    ? { replayed: r.replayed, orderId: r.orderId, orderLineId: r.orderLineId, outcome: 'committed', allocated: s.quantity, unfulfilled: 0, conflictId: null, becameSold: s.becameSold, product, delists, quantitySynced: s.quantitySynced }
    : { replayed: r.replayed, orderId: r.orderId, orderLineId: r.orderLineId, outcome: 'conflict', allocated: s.allocated, unfulfilled: s.unfulfilled, conflictId: s.conflictId, becameSold: s.becameSold, product, delists, quantitySynced: s.quantitySynced }
}

export type AdjustmentResultDto = {
  ok: true
  replayed: boolean
  entry: { id: string; entryType: string; amount: MoneyJson; effectiveAt: string; source: string; completeness: string }
  /** A finance correction never moves stock and never changes the order's payment, cancellation or fulfilment state. */
  stockChanged: false
  orderStateChanged: false
}
export const toAdjustmentResultDto = (r: AdjustmentResult): AdjustmentResultDto => ({
  ok: true, replayed: r.replayed, entry: { id: r.entry.id, entryType: r.entry.entryType, amount: moneyDto(r.entry.amountMinor, r.entry.currency), effectiveAt: r.entry.effectiveAt.toISOString(), source: r.entry.source, completeness: r.entry.completeness },
  stockChanged: false, orderStateChanged: false,
})

export type RestockPreviewDto = {
  orderLineId: string
  sold: number
  restocked: number
  maxQuantity: number
  /** `ok`, or why not: `nothing_to_restock`, `exceeds_restockable`. */
  allowed: boolean
  refusal: 'nothing_to_restock' | 'exceeds_restockable' | null
  product: { id: string; sku: string; status: string; onHand: number; reserved: number }
  onHandAfter: number
  statusAfter: string
  statusHeldBack: 'remote_state_not_verified' | 'no_stock_to_restore' | null
  liveListings: number
  /** Always true: restocking never republishes; publishing again is a separate, newly approved listing command. */
  republishRequiresApproval: true
}
export const toRestockPreviewDto = (p: RestockPreview): RestockPreviewDto => ({
  orderLineId: p.orderLineId, sold: p.sold, restocked: p.restocked, maxQuantity: p.maxQuantity, allowed: p.plan.ok, refusal: p.plan.ok ? null : p.plan.code, product: { ...p.product },
  onHandAfter: p.onHandAfter, statusAfter: p.statusAfter, statusHeldBack: p.statusHeldBack, liveListings: p.liveListings, republishRequiresApproval: true,
})

export type ConfirmRestockResultDto =
  | { ok: true; replayed: boolean; movementId: string; product: { onHand: number; reserved: number; available: number; status: string }; statusChanged: boolean; statusHeldBack: 'remote_state_not_verified' | 'no_stock_to_restore' | null; republishRequiresApproval: true }
  | { ok: false; code: 'restock_not_approved' | 'nothing_to_restock' | 'exceeds_restockable' | 'unmatched'; maxQuantity: number }
export const toConfirmRestockResultDto = (r: ConfirmRestockResult): ConfirmRestockResultDto =>
  r.status === 'restocked'
    ? { ok: true, replayed: r.replayed, movementId: r.movementId, product: { onHand: r.product.onHand, reserved: r.product.reserved, available: r.product.available, status: r.product.status }, statusChanged: r.statusChanged, statusHeldBack: r.statusHeldBack, republishRequiresApproval: true }
    : { ok: false, code: r.code, maxQuantity: r.maxQuantity }

export type ResolveConflictResultDto =
  | { ok: true; replayed: boolean; closedAs: 'resolved' | 'dismissed'; detail: ConflictDetailDto }
  | { ok: false; code: 'version_conflict' | 'already_resolved'; latest: ConflictDetailDto }
