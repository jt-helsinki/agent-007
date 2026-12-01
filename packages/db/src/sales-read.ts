// Sales reads (task S05, requirements R16 to R20, R24): one row per order line, the detail of a line (finance timeline, stock movements,
// other-channel removal progress, audit trail) and order conflicts. Read only; every query is scoped by the workspace id and parameterised.
// Money stays exact (bigint minor units); currencies are NEVER summed across; a missing fee or refund is UNKNOWN, never zero (domain
// `summariseFigure`). Nothing here returns a buyer detail beyond the opaque `buyer_ref` of the detail view, and no provider text.
import { and, asc, count, desc, eq, gte, inArray, lt, or, sql, type SQL } from 'drizzle-orm'
import {
  CONFLICT_RESOLUTION_KINDS, grossItemMinor, isManualProvider, netItem, summariseFigure, restockableUnits,
  type ConflictResolutionKind, type Figure, type FinanceEntryFact,
} from '@marketplace/domain'
import type { DbOrTx } from './client.ts'
import { escapeLike } from './products.ts'
import {
  auditLogs, customerOrders, financialEntries, inventoryMovements, listings, marketplaceAccounts, operationIntents, orderConflicts, orderLines, products, user,
} from './schema/index.ts'

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
export const SALES_MAX_PAGE_SIZE = 100
export const SALES_SORTS = ['ordered', 'order', 'sku'] as const
export type SalesSort = (typeof SALES_SORTS)[number]
export type ConflictFilter = 'open' | 'resolved' | 'dismissed' | 'none'
export type SaleConflictStatus = 'none' | 'open' | 'resolved' | 'dismissed'
/** `none`: nothing was needed; `in_progress`: a delist or quantity sync is queued or running; `attention`: one failed or is uncertain; `complete`: all settled. */
export type SyncState = 'none' | 'in_progress' | 'attention' | 'complete'

export type SalesQuery = {
  readonly accountIds?: readonly string[]
  readonly providerKeys?: readonly string[]
  readonly from?: Date
  readonly to?: Date
  readonly paymentStates?: readonly string[]
  readonly fulfilmentStates?: readonly string[]
  readonly match?: 'matched' | 'unmatched'
  readonly conflict?: ConflictFilter
  readonly search?: string
  readonly sort?: SalesSort
  readonly direction?: 'asc' | 'desc'
  readonly page?: number
  readonly pageSize?: number
}

export type SaleRow = {
  readonly lineId: string
  readonly orderId: string
  readonly orderedAt: Date
  readonly account: { readonly id: string; readonly providerKey: string; readonly displayName: string }
  readonly manual: boolean
  readonly externalOrderId: string
  readonly sku: string | null
  readonly title: string | null
  readonly productId: string | null
  readonly quantity: number
  readonly unitPriceMinor: bigint
  readonly currency: string
  readonly gross: bigint
  readonly fees: Figure
  readonly refunds: Figure
  readonly shipping: Figure
  readonly adjustments: Figure
  readonly net: Figure
  readonly paymentState: string
  readonly cancellationState: string
  readonly fulfilmentState: string
  readonly match: 'matched' | 'unmatched'
  readonly conflict: { readonly id: string | null; readonly status: SaleConflictStatus }
  readonly units: { readonly sold: number; readonly restocked: number; readonly restockable: number }
  readonly syncState: SyncState
  /** True when the order has finance entries that belong to the whole order (several lines), not to this line. They are in the detail. */
  readonly hasOrderLevelFinance: boolean
}

const clampPage = (page: number | undefined): number => Math.min(Math.max(1, Math.floor(page ?? 1)), 100_000)
const clampSize = (size: number | undefined): number => Math.min(Math.max(1, Math.floor(size ?? 25)), SALES_MAX_PAGE_SIZE)
const uuids = (ids: readonly string[]): string[] => ids.filter((id) => UUID.test(id))

function conditions(workspaceId: string, q: SalesQuery): SQL[] | null {
  const out: SQL[] = [eq(orderLines.workspaceId, workspaceId)]
  if (q.accountIds && q.accountIds.length > 0) {
    const ids = uuids(q.accountIds)
    if (ids.length === 0) return null
    out.push(inArray(customerOrders.accountId, ids))
  }
  if (q.providerKeys && q.providerKeys.length > 0) out.push(inArray(marketplaceAccounts.providerKey, [...q.providerKeys]))
  if (q.from) out.push(gte(customerOrders.orderedAt, q.from))
  if (q.to) out.push(lt(customerOrders.orderedAt, q.to))
  if (q.paymentStates && q.paymentStates.length > 0) out.push(inArray(customerOrders.paymentState, [...q.paymentStates]))
  if (q.fulfilmentStates && q.fulfilmentStates.length > 0) out.push(inArray(customerOrders.fulfilmentState, [...q.fulfilmentStates]))
  if (q.match === 'matched') out.push(sql`${orderLines.productId} is not null`)
  if (q.match === 'unmatched') out.push(sql`${orderLines.productId} is null`)
  if (q.conflict === 'none') out.push(sql`${orderConflicts.id} is null`)
  else if (q.conflict) out.push(eq(orderConflicts.status, q.conflict))
  const search = q.search?.trim().slice(0, 100)
  if (search) {
    const pattern = `%${escapeLike(search)}%`
    out.push(or(
      sql`${customerOrders.externalOrderId} ilike ${pattern}`,
      sql`${orderLines.skuSnapshot} ilike ${pattern}`,
      sql`${orderLines.externalSku} ilike ${pattern}`,
      sql`${products.sku} ilike ${pattern}`,
    )!)
  }
  return out
}

type IntentRow = { batchId: string; status: string }

/** Per line: has a delist or quantity sync queued for it been settled? The intents carry the order line id as their batch id (S02). */
async function syncStates(db: DbOrTx, workspaceId: string, lineIds: readonly string[]): Promise<Map<string, SyncState>> {
  const out = new Map<string, SyncState>()
  if (lineIds.length === 0) return out
  const rows = (await db
    .select({ batchId: sql<string>`${operationIntents.result} #>> '{request,batchId}'`, status: operationIntents.status })
    .from(operationIntents)
    .where(and(eq(operationIntents.workspaceId, workspaceId), sql`${operationIntents.result} #>> '{request,batchId}' in (${sql.join(lineIds.map((id) => sql`${id}`), sql`, `)})`))) as IntentRow[]
  const by = new Map<string, string[]>()
  for (const r of rows) by.set(r.batchId, [...(by.get(r.batchId) ?? []), r.status])
  for (const id of lineIds) out.set(id, syncStateOf(by.get(id) ?? []))
  return out
}

export function syncStateOf(statuses: readonly string[]): SyncState {
  if (statuses.length === 0) return 'none'
  if (statuses.some((s) => s === 'failed' || s === 'uncertain')) return 'attention'
  if (statuses.some((s) => s === 'pending' || s === 'in_progress')) return 'in_progress'
  return 'complete'
}

const factOf = (e: typeof financialEntries.$inferSelect): FinanceEntryFact => ({ entryType: e.entryType, currency: e.currency, amountMinor: e.amountMinor, completeness: e.completeness, source: e.source })

/** The figures of one line: its own entries, plus the order-level ones when the order has exactly one line (nothing to split). */
export function figuresOf(
  line: { readonly unitPriceMinor: bigint; readonly quantity: number; readonly currency: string },
  paymentState: string,
  entries: readonly FinanceEntryFact[],
): Pick<SaleRow, 'gross' | 'fees' | 'refunds' | 'shipping' | 'adjustments' | 'net'> {
  const gross = grossItemMinor(line.unitPriceMinor, line.quantity)
  const refunded = paymentState === 'refunded' || paymentState === 'partially_refunded'
  const fees = summariseFigure(entries, 'fee', line.currency)
  const refunds = summariseFigure(entries, 'refund', line.currency, { noneMeansZero: !refunded })
  const shipping = summariseFigure(entries, 'shipping', line.currency)
  const adjustments = summariseFigure(entries, 'adjustment', line.currency, { noneMeansZero: true })
  return { gross, fees, refunds, shipping, adjustments, net: netItem(gross, line.currency, fees, refunds, adjustments) }
}

/** Finance entries of the page's lines and orders, grouped for `figuresOf`. */
async function financeFor(db: DbOrTx, workspaceId: string, lineIds: readonly string[], orderIds: readonly string[]) {
  if (lineIds.length === 0) return { byLine: new Map<string, (typeof financialEntries.$inferSelect)[]>(), byOrder: new Map<string, (typeof financialEntries.$inferSelect)[]>(), lineCount: new Map<string, number>() }
  const rows = await db.select().from(financialEntries)
    .where(and(eq(financialEntries.workspaceId, workspaceId), or(inArray(financialEntries.orderLineId, [...lineIds]), inArray(financialEntries.orderId, [...orderIds]))))
    .orderBy(asc(financialEntries.effectiveAt), asc(financialEntries.id))
  const counts = await db.select({ orderId: orderLines.orderId, n: count() }).from(orderLines).where(and(eq(orderLines.workspaceId, workspaceId), inArray(orderLines.orderId, [...orderIds]))).groupBy(orderLines.orderId)
  const byLine = new Map<string, (typeof financialEntries.$inferSelect)[]>()
  const byOrder = new Map<string, (typeof financialEntries.$inferSelect)[]>() // entries with no line
  for (const r of rows) {
    if (r.orderLineId) byLine.set(r.orderLineId, [...(byLine.get(r.orderLineId) ?? []), r])
    else if (r.orderId) byOrder.set(r.orderId, [...(byOrder.get(r.orderId) ?? []), r])
  }
  return { byLine, byOrder, lineCount: new Map(counts.map((c) => [c.orderId, c.n])) }
}

async function unitSums(db: DbOrTx, workspaceId: string, lineIds: readonly string[]): Promise<Map<string, { sold: number; restocked: number }>> {
  const out = new Map<string, { sold: number; restocked: number }>()
  if (lineIds.length === 0) return out
  const rows = await db
    .select({
      lineId: inventoryMovements.orderLineId,
      sold: sql<number>`coalesce(sum(-${inventoryMovements.onHandDelta}) filter (where ${inventoryMovements.reason} = 'sale'), 0)::int`,
      restocked: sql<number>`coalesce(sum(${inventoryMovements.onHandDelta}) filter (where ${inventoryMovements.reason} in ('cancellation', 'return_restock')), 0)::int`,
    })
    .from(inventoryMovements)
    .where(and(eq(inventoryMovements.workspaceId, workspaceId), inArray(inventoryMovements.orderLineId, [...lineIds])))
    .groupBy(inventoryMovements.orderLineId)
  for (const r of rows) if (r.lineId) out.set(r.lineId, { sold: r.sold, restocked: r.restocked })
  return out
}

/** One row per order line, newest order first by default. `total` counts every row matching the filters. */
export async function listSaleRows(db: DbOrTx, workspaceId: string, query: SalesQuery = {}): Promise<{ items: SaleRow[]; total: number; page: number; pageSize: number }> {
  const page = clampPage(query.page)
  const pageSize = clampSize(query.pageSize)
  const where = conditions(workspaceId, query)
  if (where === null) return { items: [], total: 0, page, pageSize }
  const base = () => db.select({ n: count() }).from(orderLines)
    .innerJoin(customerOrders, and(eq(customerOrders.id, orderLines.orderId), eq(customerOrders.workspaceId, orderLines.workspaceId)))
    .innerJoin(marketplaceAccounts, eq(marketplaceAccounts.id, customerOrders.accountId))
    .leftJoin(products, eq(products.id, orderLines.productId))
    .leftJoin(orderConflicts, eq(orderConflicts.orderLineId, orderLines.id))
    .where(and(...where))
  const [totalRow] = await base()

  const dir = query.direction === 'asc' ? asc : desc
  const sortColumn = query.sort === 'order' ? customerOrders.externalOrderId : query.sort === 'sku' ? sql`coalesce(${orderLines.skuSnapshot}, ${products.sku}, ${orderLines.externalSku})` : customerOrders.orderedAt
  const rows = await db
    .select({
      line: orderLines, order: customerOrders, account: { id: marketplaceAccounts.id, providerKey: marketplaceAccounts.providerKey, displayName: marketplaceAccounts.displayName },
      productSku: products.sku, conflictId: orderConflicts.id, conflictStatus: orderConflicts.status,
    })
    .from(orderLines)
    .innerJoin(customerOrders, and(eq(customerOrders.id, orderLines.orderId), eq(customerOrders.workspaceId, orderLines.workspaceId)))
    .innerJoin(marketplaceAccounts, eq(marketplaceAccounts.id, customerOrders.accountId))
    .leftJoin(products, eq(products.id, orderLines.productId))
    .leftJoin(orderConflicts, eq(orderConflicts.orderLineId, orderLines.id))
    .where(and(...where))
    .orderBy(dir(sortColumn), dir(orderLines.id))
    .limit(pageSize)
    .offset((page - 1) * pageSize)

  const lineIds = rows.map((r) => r.line.id)
  const orderIds = [...new Set(rows.map((r) => r.order.id))]
  const [finance, units, syncs] = await Promise.all([financeFor(db, workspaceId, lineIds, orderIds), unitSums(db, workspaceId, lineIds), syncStates(db, workspaceId, lineIds)])

  const items = rows.map((r): SaleRow => {
    const single = finance.lineCount.get(r.order.id) === 1
    const entries = [...(finance.byLine.get(r.line.id) ?? []), ...(single ? (finance.byOrder.get(r.order.id) ?? []) : [])].map(factOf)
    const u = units.get(r.line.id) ?? { sold: 0, restocked: 0 }
    return {
      lineId: r.line.id, orderId: r.order.id, orderedAt: r.order.orderedAt, account: r.account, manual: isManualProvider(r.account.providerKey), externalOrderId: r.order.externalOrderId,
      sku: r.line.skuSnapshot ?? r.productSku ?? r.line.externalSku, title: r.line.titleSnapshot, productId: r.line.productId, quantity: r.line.quantity,
      unitPriceMinor: r.line.unitPriceMinor, currency: r.line.currency, ...figuresOf(r.line, r.order.paymentState, entries),
      paymentState: r.order.paymentState, cancellationState: r.order.cancellationState, fulfilmentState: r.order.fulfilmentState,
      match: r.line.productId === null ? 'unmatched' : 'matched',
      conflict: { id: r.conflictId, status: (r.conflictStatus ?? 'none') as SaleConflictStatus },
      units: { ...u, restockable: restockableUnits(u.sold, u.restocked) }, syncState: syncs.get(r.line.id) ?? 'none',
      hasOrderLevelFinance: !single && (finance.byOrder.get(r.order.id)?.length ?? 0) > 0,
    }
  })
  return { items, total: totalRow?.n ?? 0, page, pageSize }
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Detail

export type FinanceEntryView = {
  readonly id: string
  readonly entryType: string
  readonly currency: string
  readonly amountMinor: bigint
  readonly effectiveAt: Date
  readonly source: string
  readonly completeness: string
  readonly scope: 'line' | 'order'
  /** The owner's reason of a manual correction (from its audit event); null for imported entries. */
  readonly reason: string | null
}

export type MovementView = { readonly id: string; readonly reason: string; readonly onHandDelta: number; readonly reservedDelta: number; readonly note: string | null; readonly createdAt: Date }

export type RemovalView = {
  readonly listingId: string
  readonly account: { readonly id: string; readonly providerKey: string; readonly displayName: string }
  readonly desiredState: string
  readonly observedState: string
  readonly operationState: string
  readonly lastError: string | null
  readonly externalUrl: string | null
  /** The delist or quantity-sync intents queued for this sale (batch id = the order line id), oldest first. */
  readonly intents: readonly { readonly intentId: string; readonly operationType: string; readonly status: string; readonly code: string | null; readonly attempts: number; readonly completedAt: Date | null }[]
  /** This listing is on the account the order came from (that marketplace ends its own listing). */
  readonly isSourceListing: boolean
}

export type AuditView = { readonly id: string; readonly occurredAt: Date; readonly actorType: string; readonly actorName: string | null; readonly action: string; readonly change: unknown }

export type SaleDetail = {
  readonly row: SaleRow
  readonly order: { readonly externalStatus: string | null; readonly paidAt: Date | null; readonly buyerRef: string | null; readonly totalMinor: bigint; readonly version: number; readonly externalUpdatedAt: Date | null }
  readonly line: { readonly externalLineId: string; readonly externalSku: string | null; readonly externalListingRef: string | null; readonly categorySnapshot: string | null; readonly costSnapshotMinor: bigint | null; readonly costSnapshotCurrency: string | null }
  readonly product: { readonly id: string; readonly sku: string; readonly status: string; readonly onHand: number; readonly reserved: number; readonly archived: boolean } | null
  readonly sourceListing: { readonly id: string; readonly externalUrl: string | null } | null
  readonly finance: readonly FinanceEntryView[]
  readonly movements: readonly MovementView[]
  readonly removals: readonly RemovalView[]
  readonly conflictId: string | null
  readonly audit: readonly AuditView[]
}

export const AUDIT_DETAIL_LIMIT = 100

/** Audit events about this line: those targeting it and those correlated with it (the sale, the conflict, the delists, restocks). Newest first. */
async function auditForLine(db: DbOrTx, workspaceId: string, lineId: string) {
  return db
    .select({ id: auditLogs.id, occurredAt: auditLogs.occurredAt, actorType: auditLogs.actorType, actorName: user.name, action: auditLogs.action, change: auditLogs.change, targetType: auditLogs.targetType })
    .from(auditLogs)
    .leftJoin(user, eq(user.id, auditLogs.actorUserId))
    .where(and(eq(auditLogs.workspaceId, workspaceId), or(and(eq(auditLogs.targetType, 'order_line'), eq(auditLogs.targetId, lineId)), eq(auditLogs.correlationId, lineId))))
    .orderBy(desc(auditLogs.occurredAt), desc(auditLogs.id))
    .limit(AUDIT_DETAIL_LIMIT)
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

export async function getSaleDetailRow(db: DbOrTx, workspaceId: string, lineId: string): Promise<SaleDetail | null> {
  if (!UUID.test(lineId)) return null
  const [first] = await db.select({ id: orderLines.id }).from(orderLines).where(and(eq(orderLines.id, lineId), eq(orderLines.workspaceId, workspaceId)))
  if (!first) return null
  // The list query with an exact id filter would need a new filter; the row is rebuilt through the same functions instead.
  const [r] = await db
    .select({ line: orderLines, order: customerOrders, account: { id: marketplaceAccounts.id, providerKey: marketplaceAccounts.providerKey, displayName: marketplaceAccounts.displayName }, product: products, conflictId: orderConflicts.id, conflictStatus: orderConflicts.status })
    .from(orderLines)
    .innerJoin(customerOrders, and(eq(customerOrders.id, orderLines.orderId), eq(customerOrders.workspaceId, orderLines.workspaceId)))
    .innerJoin(marketplaceAccounts, eq(marketplaceAccounts.id, customerOrders.accountId))
    .leftJoin(products, eq(products.id, orderLines.productId))
    .leftJoin(orderConflicts, eq(orderConflicts.orderLineId, orderLines.id))
    .where(and(eq(orderLines.id, lineId), eq(orderLines.workspaceId, workspaceId)))
  if (!r) return null

  const [entries, movementRows, intents, auditRows, siblings, units] = await Promise.all([
    db.select().from(financialEntries).where(and(eq(financialEntries.workspaceId, workspaceId), or(eq(financialEntries.orderLineId, lineId), and(eq(financialEntries.orderId, r.order.id), sql`${financialEntries.orderLineId} is null`)))).orderBy(asc(financialEntries.effectiveAt), asc(financialEntries.createdAt), asc(financialEntries.id)),
    db.select().from(inventoryMovements).where(and(eq(inventoryMovements.workspaceId, workspaceId), eq(inventoryMovements.orderLineId, lineId))).orderBy(asc(inventoryMovements.createdAt), asc(inventoryMovements.id)),
    db.select().from(operationIntents).where(and(eq(operationIntents.workspaceId, workspaceId), sql`${operationIntents.result} #>> '{request,batchId}' = ${lineId}`)).orderBy(asc(operationIntents.createdAt), asc(operationIntents.id)),
    auditForLine(db, workspaceId, lineId),
    db.select({ n: count() }).from(orderLines).where(and(eq(orderLines.workspaceId, workspaceId), eq(orderLines.orderId, r.order.id))),
    unitSums(db, workspaceId, [lineId]),
  ])

  const single = (siblings[0]?.n ?? 0) === 1
  const own = entries.filter((e) => e.orderLineId === lineId || (single && e.orderLineId === null))
  const u = units.get(lineId) ?? { sold: 0, restocked: 0 }
  const reasons = new Map<string, string>()
  for (const a of auditRows) {
    if (a.action === 'finance.adjustment_recorded' && isRecord(a.change) && typeof a.change.entryId === 'string' && typeof a.change.reason === 'string') reasons.set(a.change.entryId, a.change.reason)
  }
  const row: SaleRow = {
    lineId, orderId: r.order.id, orderedAt: r.order.orderedAt, account: r.account, manual: isManualProvider(r.account.providerKey), externalOrderId: r.order.externalOrderId,
    sku: r.line.skuSnapshot ?? r.product?.sku ?? r.line.externalSku, title: r.line.titleSnapshot, productId: r.line.productId, quantity: r.line.quantity, unitPriceMinor: r.line.unitPriceMinor, currency: r.line.currency,
    ...figuresOf(r.line, r.order.paymentState, own.map(factOf)),
    paymentState: r.order.paymentState, cancellationState: r.order.cancellationState, fulfilmentState: r.order.fulfilmentState, match: r.line.productId === null ? 'unmatched' : 'matched',
    conflict: { id: r.conflictId, status: (r.conflictStatus ?? 'none') as SaleConflictStatus },
    units: { ...u, restockable: restockableUnits(u.sold, u.restocked) }, syncState: syncStateOf(intents.map((i) => i.status)),
    hasOrderLevelFinance: !single && entries.some((e) => e.orderLineId === null),
  }

  // Other channels: every listing of the matched product, with the intents queued for this sale.
  const listingRows = r.line.productId
    ? await db.select({ listing: listings, account: { id: marketplaceAccounts.id, providerKey: marketplaceAccounts.providerKey, displayName: marketplaceAccounts.displayName } })
      .from(listings).innerJoin(marketplaceAccounts, eq(marketplaceAccounts.id, listings.accountId))
      .where(and(eq(listings.workspaceId, workspaceId), eq(listings.productId, r.line.productId))).orderBy(asc(marketplaceAccounts.displayName), asc(listings.id))
    : []
  const removals = listingRows.map(({ listing, account }): RemovalView => ({
    listingId: listing.id, account, desiredState: listing.desiredState, observedState: listing.observedState, operationState: listing.operationState, lastError: listing.lastError, externalUrl: listing.externalUrl,
    isSourceListing: listing.accountId === r.order.accountId,
    intents: intents.filter((i) => i.listingId === listing.id).map((i) => ({ intentId: i.id, operationType: i.operationType, status: i.status, code: i.lastError, attempts: i.attempts, completedAt: i.completedAt })),
  }))
  const matchedListing = r.line.listingId ? listingRows.find((l) => l.listing.id === r.line.listingId)?.listing ?? null : null

  return {
    row,
    order: { externalStatus: r.order.externalStatus, paidAt: r.order.paidAt, buyerRef: r.order.buyerRef, totalMinor: r.order.totalMinor ?? 0n, version: r.order.version, externalUpdatedAt: r.order.externalUpdatedAt },
    line: { externalLineId: r.line.externalLineId, externalSku: r.line.externalSku, externalListingRef: r.line.externalListingRef, categorySnapshot: r.line.categorySnapshot, costSnapshotMinor: r.line.costSnapshotMinor, costSnapshotCurrency: r.line.costSnapshotCurrency },
    product: r.product ? { id: r.product.id, sku: r.product.sku, status: r.product.status, onHand: r.product.onHand, reserved: r.product.reserved, archived: r.product.archivedAt !== null } : null,
    sourceListing: matchedListing ? { id: matchedListing.id, externalUrl: matchedListing.externalUrl } : null,
    finance: entries.map((e): FinanceEntryView => ({
      id: e.id, entryType: e.entryType, currency: e.currency, amountMinor: e.amountMinor, effectiveAt: e.effectiveAt, source: e.source, completeness: e.completeness,
      scope: e.orderLineId === null ? 'order' : 'line', reason: reasons.get(e.id) ?? null,
    })),
    movements: movementRows.map((m) => ({ id: m.id, reason: m.reason, onHandDelta: m.onHandDelta, reservedDelta: m.reservedDelta, note: m.note, createdAt: m.createdAt })),
    removals,
    conflictId: r.conflictId,
    audit: auditRows.map((a) => ({ id: a.id, occurredAt: a.occurredAt, actorType: a.actorType, actorName: a.actorName, action: a.action, change: a.change })),
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Conflicts

export type ConflictQuery = { readonly status?: 'open' | 'resolved' | 'dismissed' | 'closed'; readonly page?: number; readonly pageSize?: number }

export type ConflictRow = {
  readonly id: string
  readonly status: string
  readonly version: number
  readonly orderLineId: string
  readonly orderId: string
  readonly externalOrderId: string
  readonly orderedAt: Date
  readonly account: { readonly id: string; readonly providerKey: string; readonly displayName: string }
  readonly productId: string | null
  readonly sku: string | null
  readonly requestedQuantity: number
  readonly allocatedQuantity: number
  readonly unfulfilledQuantity: number
  readonly resolutionNote: string | null
  readonly resolvedAt: Date | null
  readonly createdAt: Date
}

const conflictSelect = {
  c: orderConflicts, line: { id: orderLines.id, sku: orderLines.skuSnapshot }, order: { id: customerOrders.id, externalOrderId: customerOrders.externalOrderId, orderedAt: customerOrders.orderedAt },
  account: { id: marketplaceAccounts.id, providerKey: marketplaceAccounts.providerKey, displayName: marketplaceAccounts.displayName }, productSku: products.sku,
}
const toConflictRow = (r: { c: typeof orderConflicts.$inferSelect; line: { id: string; sku: string | null }; order: { id: string; externalOrderId: string; orderedAt: Date }; account: ConflictRow['account']; productSku: string | null }): ConflictRow => ({
  id: r.c.id, status: r.c.status, version: r.c.version, orderLineId: r.c.orderLineId, orderId: r.c.orderId, externalOrderId: r.order.externalOrderId, orderedAt: r.order.orderedAt, account: r.account,
  productId: r.c.productId, sku: r.line.sku ?? r.productSku, requestedQuantity: r.c.requestedQuantity, allocatedQuantity: r.c.allocatedQuantity, unfulfilledQuantity: r.c.unfulfilledQuantity,
  resolutionNote: r.c.resolutionNote, resolvedAt: r.c.resolvedAt, createdAt: r.c.createdAt,
})
const conflictFrom = (db: DbOrTx) => db.select(conflictSelect).from(orderConflicts)
  .innerJoin(orderLines, eq(orderLines.id, orderConflicts.orderLineId))
  .innerJoin(customerOrders, eq(customerOrders.id, orderConflicts.orderId))
  .innerJoin(marketplaceAccounts, eq(marketplaceAccounts.id, customerOrders.accountId))
  .leftJoin(products, eq(products.id, orderConflicts.productId))

/** Open conflicts first (oldest first, so the longest waiting is on top), then the closed ones newest first. */
export async function listConflictRows(db: DbOrTx, workspaceId: string, query: ConflictQuery = {}): Promise<{ items: ConflictRow[]; total: number; page: number; pageSize: number }> {
  const page = clampPage(query.page)
  const pageSize = clampSize(query.pageSize)
  const filters: SQL[] = [eq(orderConflicts.workspaceId, workspaceId)]
  if (query.status === 'closed') filters.push(inArray(orderConflicts.status, ['resolved', 'dismissed']))
  else if (query.status) filters.push(eq(orderConflicts.status, query.status))
  const [totalRow] = await db.select({ n: count() }).from(orderConflicts).where(and(...filters))
  const rows = await conflictFrom(db).where(and(...filters))
    .orderBy(sql`case when ${orderConflicts.status} = 'open' then 0 else 1 end`, sql`case when ${orderConflicts.status} = 'open' then ${orderConflicts.createdAt} end asc`, desc(orderConflicts.createdAt), asc(orderConflicts.id))
    .limit(pageSize).offset((page - 1) * pageSize)
  return { items: rows.map(toConflictRow), total: totalRow?.n ?? 0, page, pageSize }
}

export type CompetingSale = { readonly orderLineId: string; readonly orderId: string; readonly externalOrderId: string; readonly account: ConflictRow['account']; readonly orderedAt: Date; readonly quantity: number; readonly committedAt: Date }

export type ConflictDetail = {
  readonly row: ConflictRow
  readonly kind: ConflictResolutionKind | null
  readonly product: { readonly id: string; readonly sku: string; readonly status: string; readonly onHand: number; readonly reserved: number; readonly available: number } | null
  /** The sales that took the units before this order arrived (most recent first, at most 10): the "first order" of the conflict. */
  readonly competing: readonly CompetingSale[]
  readonly audit: readonly AuditView[]
}

const COMPETING_LIMIT = 10

export async function getConflictDetail(db: DbOrTx, workspaceId: string, conflictId: string): Promise<ConflictDetail | null> {
  if (!UUID.test(conflictId)) return null
  const [r] = await conflictFrom(db).where(and(eq(orderConflicts.id, conflictId), eq(orderConflicts.workspaceId, workspaceId)))
  if (!r) return null
  const row = toConflictRow(r)
  const [product] = row.productId ? await db.select().from(products).where(and(eq(products.id, row.productId), eq(products.workspaceId, workspaceId))) : []
  const competing = row.productId
    ? await db
      .select({
        orderLineId: orderLines.id, orderId: customerOrders.id, externalOrderId: customerOrders.externalOrderId, orderedAt: customerOrders.orderedAt, quantity: sql<number>`(-${inventoryMovements.onHandDelta})::int`, committedAt: inventoryMovements.createdAt,
        account: { id: marketplaceAccounts.id, providerKey: marketplaceAccounts.providerKey, displayName: marketplaceAccounts.displayName },
      })
      .from(inventoryMovements)
      .innerJoin(orderLines, eq(orderLines.id, inventoryMovements.orderLineId))
      .innerJoin(customerOrders, eq(customerOrders.id, orderLines.orderId))
      .innerJoin(marketplaceAccounts, eq(marketplaceAccounts.id, customerOrders.accountId))
      .where(and(eq(inventoryMovements.workspaceId, workspaceId), eq(inventoryMovements.productId, row.productId), eq(inventoryMovements.reason, 'sale'), sql`${inventoryMovements.orderLineId} <> ${row.orderLineId}`, lt(inventoryMovements.createdAt, row.createdAt)))
      .orderBy(desc(inventoryMovements.createdAt), desc(inventoryMovements.id)).limit(COMPETING_LIMIT)
    : []
  const auditRows = await db
    .select({ id: auditLogs.id, occurredAt: auditLogs.occurredAt, actorType: auditLogs.actorType, actorName: user.name, action: auditLogs.action, change: auditLogs.change })
    .from(auditLogs).leftJoin(user, eq(user.id, auditLogs.actorUserId))
    .where(and(eq(auditLogs.workspaceId, workspaceId), or(and(eq(auditLogs.targetType, 'order_conflict'), eq(auditLogs.targetId, conflictId)), and(eq(auditLogs.targetType, 'order_line'), eq(auditLogs.targetId, row.orderLineId), eq(auditLogs.action, 'order.conflict_flagged')))))
    .orderBy(desc(auditLogs.occurredAt), desc(auditLogs.id)).limit(AUDIT_DETAIL_LIMIT)
  const resolved = auditRows.find((a) => a.action === 'conflict.resolved')
  const kind = resolved && isRecord(resolved.change) && typeof resolved.change.kind === 'string' && (CONFLICT_RESOLUTION_KINDS as readonly string[]).includes(resolved.change.kind) ? (resolved.change.kind as ConflictResolutionKind) : null
  return {
    row, kind,
    product: product ? { id: product.id, sku: product.sku, status: product.status, onHand: product.onHand, reserved: product.reserved, available: product.onHand - product.reserved } : null,
    competing,
    audit: auditRows.map((a) => ({ id: a.id, occurredAt: a.occurredAt, actorType: a.actorType, actorName: a.actorName, action: a.action, change: a.change })),
  }
}
