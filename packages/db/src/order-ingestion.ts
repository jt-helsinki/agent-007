// Order ingestion (task S01, requirements R17 to R20, R24, docs/architecture.md section 6 step 1). `ingestVerifiedOrder(tx, ...)` takes ONE verified, already
// normalised order (from a poll today, a webhook later: the function does not care) and, in the caller's transaction:
//   1. records the event in `incoming_events` (unique per workspace, source, account and event key; a repeat of the same VERSION of an order is a
//      duplicate and changes nothing; the payload is ids, statuses, instants and amounts only, no buyer reference, country or title);
//   2. upserts the `customer_orders` row under the unique (account, external order id) identity, merging the three status dimensions FORWARD ONLY
//      (pure rules `mergeOrderFacts`: a late event cannot undo a later fact; an older version is ignored as a whole);
//   3. inserts the lines under the unique (order, external line id) identity and matches each to a local listing by the marketplace's listing id
//      (`listings.external_listing_id`, then the offer id, then the historical `listing_external_refs`); an unmatched line is KEPT with no product and
//      takes no stock; `rematchUnmatchedLines` fills it in when the listing appears;
//   4. appends the finance entries the order implies (`financeEntriesFor`: revenue per line, refunds; deduplicated by source reference);
//   5. calls S02's `commitSale` for every matched line of an order that is paid (`ordersCommitStock`), also again on every repeat (idempotent);
//   6. marks the event processed and audits a new order or a status change (ids and statuses only).
// A cancellation or a refund changes status and finance only: nothing is restocked and nothing is republished here (restock is the explicit
// `restockSale`). Never logs or stores a title outside `order_lines.title_snapshot`, never a buyer detail beyond the opaque `buyer_ref`.
import { and, asc, eq, isNull, sql } from 'drizzle-orm'
import {
  FINANCE_SOURCE, ORDER_EVENT_SOURCE, financeEntriesFor, mergeOrderFacts, orderEventKey, orderEventPayload, ordersCommitStock,
  type IngestOrder, type OrderFacts,
} from '@marketplace/domain'
import type { Db, Tx } from './client.ts'
import { recordAudit } from './audit.ts'
import { commitSale, SaleError, type CommitSaleResult } from './sales.ts'
import { customerOrders, financialEntries, incomingEvents, listingExternalRefs, listings, marketplaceAccounts, orderLines, products } from './schema/index.ts'

export class OrderIngestError extends Error {
  readonly code: 'invalid_order' | 'account_not_found' | 'not_verified' | 'not_in_transaction'
  constructor(code: OrderIngestError['code'], message: string) {
    super(message)
    this.name = 'OrderIngestError'
    this.code = code
  }
}

export type IngestOrderInput = {
  readonly workspaceId: string
  readonly accountId: string
  readonly order: IngestOrder
  /** Must be `true`: the caller fetched the order from an authenticated provider call or verified a webhook signature. Unverified data is never ingested. */
  readonly verified: true
  /** `incoming_events.source`; default `orders.poll`. */
  readonly source?: string
  readonly receivedAt?: Date
  readonly correlationId?: string | null
}

export type IngestedLine = { readonly orderLineId: string; readonly externalLineId: string; readonly matched: boolean; readonly sale: CommitSaleResult['status'] | 'not_attempted' }

export type IngestResult =
  /** The same version of this order was handled before; `lines` shows the idempotent `commitSale` repeat (replayed), nothing new was written. */
  | { readonly outcome: 'duplicate'; readonly eventId: string; readonly orderId: string | null; readonly lines: readonly IngestedLine[] }
  /** An older version than the stored one: nothing applied. */
  | { readonly outcome: 'stale'; readonly eventId: string; readonly orderId: string }
  | { readonly outcome: 'ingested'; readonly eventId: string; readonly orderId: string; readonly created: boolean; readonly changed: boolean; readonly lines: readonly IngestedLine[]; readonly financeEntries: number; readonly driftedLines: number }
  /** Deterministic failure (invalid data, a constraint): the event is stored `failed` with a fixed code, the order was NOT stored. Only from `ingestOrder`. */
  | { readonly outcome: 'quarantined'; readonly code: string }

const sqlState = (error: unknown): string | undefined => ((error as { cause?: { code?: string } }).cause?.code ?? (error as { code?: string }).code)
const RETRYABLE = new Set(['40P01', '40001'])

function assertTransaction(tx: unknown): void {
  if (typeof tx !== 'object' || tx === null || typeof (tx as { rollback?: unknown }).rollback !== 'function') {
    throw new OrderIngestError('not_in_transaction', 'ingestVerifiedOrder must run inside a transaction: the order, its lines, its finance entries and the sale commit together')
  }
}

const instant = (value: string | null, what: string): Date | null => {
  if (value === null) return null
  const d = new Date(value)
  if (value.length > 40 || Number.isNaN(d.getTime())) throw new OrderIngestError('invalid_order', `${what} is not a valid instant`)
  return d
}
const amount = (value: string, what: string): bigint => {
  if (!/^-?\d{1,19}$/.test(value)) throw new OrderIngestError('invalid_order', `${what} is not an integer amount`)
  return BigInt(value)
}

const factsOf = (row: { paymentState: string; cancellationState: string; fulfilmentState: string; externalUpdatedAt: Date | null; paidAt: Date | null }): OrderFacts => ({
  payment: row.paymentState as OrderFacts['payment'], cancellation: row.cancellationState as OrderFacts['cancellation'], fulfilment: row.fulfilmentState as OrderFacts['fulfilment'],
  updatedAtMs: row.externalUpdatedAt?.getTime() ?? null, paidAtMs: row.paidAt?.getTime() ?? null,
})

export type ListingMatch = { readonly listingId: string; readonly productId: string }

/** Finds the local listing of a marketplace listing id (account scoped): the listing's own external id, its offer id, then the historical references (a relisted item's old id). */
export async function findListingMatch(tx: Tx, workspaceId: string, accountId: string, reference: string | null): Promise<ListingMatch | null> {
  if (reference === null || reference === '') return null
  const [direct] = await tx.select({ id: listings.id, productId: listings.productId }).from(listings)
    .where(and(eq(listings.workspaceId, workspaceId), eq(listings.accountId, accountId), sql`(${listings.externalListingId} = ${reference} or ${listings.externalOfferId} = ${reference})`)).limit(1)
  if (direct) return { listingId: direct.id, productId: direct.productId }
  const [historic] = await tx.select({ id: listings.id, productId: listings.productId }).from(listingExternalRefs)
    .innerJoin(listings, and(eq(listings.id, listingExternalRefs.listingId), eq(listings.workspaceId, listingExternalRefs.workspaceId)))
    .where(and(eq(listingExternalRefs.workspaceId, workspaceId), eq(listingExternalRefs.accountId, accountId), eq(listingExternalRefs.reference, reference), sql`${listingExternalRefs.refType} in ('listing_id', 'offer_id')`)).limit(1)
  return historic ? { listingId: historic.id, productId: historic.productId } : null
}

/** The sale-time snapshots of a product (sku, category, cost and its currency). */
async function snapshotOf(tx: Tx, workspaceId: string, productId: string) {
  const [p] = await tx.select({ sku: products.sku, category: products.category, costMinor: products.costMinor, currency: products.currency }).from(products).where(and(eq(products.id, productId), eq(products.workspaceId, workspaceId)))
  if (!p) return {}
  return { skuSnapshot: p.sku, categorySnapshot: p.category, ...(p.costMinor !== null ? { costSnapshotMinor: p.costMinor, costSnapshotCurrency: p.currency } : {}) }
}

/** Calls `commitSale` for the matched lines (ordered by product so concurrent ingestions take product locks in the same order). */
async function commitMatchedLines(tx: Tx, workspaceId: string, orderId: string): Promise<IngestedLine[]> {
  const rows = await tx.select({ id: orderLines.id, externalLineId: orderLines.externalLineId, productId: orderLines.productId }).from(orderLines)
    .where(and(eq(orderLines.workspaceId, workspaceId), eq(orderLines.orderId, orderId))).orderBy(asc(orderLines.productId), asc(orderLines.id))
  const out: IngestedLine[] = []
  for (const r of rows) {
    if (r.productId === null) {
      out.push({ orderLineId: r.id, externalLineId: r.externalLineId, matched: false, sale: 'unmatched' })
      continue
    }
    const sale = await commitSale(tx, { workspaceId, orderLineId: r.id })
    out.push({ orderLineId: r.id, externalLineId: r.externalLineId, matched: true, sale: sale.status })
  }
  return out
}

/**
 * Ingests one verified order in the caller's transaction (see the file header). Throws `OrderIngestError` for data it cannot store (the wrapper
 * `ingestOrder` quarantines those) and lets database errors through (a transient one retries the whole transaction).
 */
export async function ingestVerifiedOrder(tx: Tx, input: IngestOrderInput): Promise<Exclude<IngestResult, { outcome: 'quarantined' }>> {
  assertTransaction(tx)
  if ((input as { verified?: unknown }).verified !== true) throw new OrderIngestError('not_verified', 'only verified events are ingested')
  const { workspaceId, accountId, order } = input
  const source = input.source ?? ORDER_EVENT_SOURCE
  const [account] = await tx.select({ id: marketplaceAccounts.id }).from(marketplaceAccounts).where(and(eq(marketplaceAccounts.id, accountId), eq(marketplaceAccounts.workspaceId, workspaceId)))
  if (!account) throw new OrderIngestError('account_not_found', 'no such marketplace account in this workspace')

  // Validate everything that could fail BEFORE writing (a violation then writes nothing).
  const placedAt = instant(order.placedAt, 'placedAt')!
  const paidAt = instant(order.paidAt, 'paidAt')
  const updatedAt = instant(order.updatedAt, 'updatedAt')!
  const totalMinor = amount(order.total.minor, 'total')
  for (const l of order.lines) {
    amount(l.unitPrice.minor, 'unit price')
    if (!Number.isInteger(l.quantity) || l.quantity < 1) throw new OrderIngestError('invalid_order', 'quantity must be a positive integer')
  }

  // 1. The event. A conflict means this VERSION of this order was seen before.
  const eventKey = orderEventKey(order)
  const [inserted] = await tx.insert(incomingEvents).values({
    workspaceId, accountId, source, eventKey, payload: orderEventPayload(order), verified: true, status: 'processing', attempts: 1, receivedAt: input.receivedAt ?? new Date(),
  }).onConflictDoNothing().returning({ id: incomingEvents.id })
  if (!inserted) {
    const [seen] = await tx.select({ id: incomingEvents.id, status: incomingEvents.status }).from(incomingEvents)
      .where(and(eq(incomingEvents.workspaceId, workspaceId), eq(incomingEvents.source, source), eq(incomingEvents.accountId, accountId), eq(incomingEvents.eventKey, eventKey)))
    const [stored] = await tx.select().from(customerOrders).where(and(eq(customerOrders.workspaceId, workspaceId), eq(customerOrders.accountId, accountId), eq(customerOrders.externalOrderId, order.externalOrderId)))
    // The repeat of S02's commit (idempotent: `replayed`) for a processed order that is paid.
    const lines = seen?.status === 'processed' && stored && ordersCommitStock({ payment: stored.paymentState, cancellation: stored.cancellationState }) ? await commitMatchedLines(tx, workspaceId, stored.id) : []
    return { outcome: 'duplicate', eventId: seen!.id, orderId: stored?.id ?? null, lines }
  }
  const eventId = inserted.id

  // 2. The order: insert, or lock and merge forward.
  let [stored] = await tx.select().from(customerOrders).where(and(eq(customerOrders.workspaceId, workspaceId), eq(customerOrders.accountId, accountId), eq(customerOrders.externalOrderId, order.externalOrderId))).for('update')
  const incoming: OrderFacts = { payment: order.payment, cancellation: order.cancellation, fulfilment: order.fulfilment, updatedAtMs: updatedAt.getTime(), paidAtMs: paidAt?.getTime() ?? null }
  let created = false
  if (!stored) {
    const [row] = await tx.insert(customerOrders).values({
      workspaceId, accountId, externalOrderId: order.externalOrderId, orderedAt: placedAt, paymentState: order.payment, cancellationState: order.cancellation, fulfilmentState: order.fulfilment,
      buyerRef: order.buyer.ref, totalMinor, currency: order.total.currency, externalUpdatedAt: updatedAt, paidAt, sourceEventId: eventId,
    }).onConflictDoNothing().returning()
    created = row !== undefined
    // A concurrent ingestion of the same order committed first: take its row under lock and merge into it.
    stored = row ?? (await tx.select().from(customerOrders).where(and(eq(customerOrders.workspaceId, workspaceId), eq(customerOrders.accountId, accountId), eq(customerOrders.externalOrderId, order.externalOrderId))).for('update'))[0]!
  }
  const before = created ? null : factsOf(stored)
  const merged = created ? { next: incoming, stale: false, changed: true } : mergeOrderFacts(before, incoming)
  if (merged.stale) {
    await tx.update(incomingEvents).set({ status: 'ignored', processedAt: new Date() }).where(eq(incomingEvents.id, eventId))
    return { outcome: 'stale', eventId, orderId: stored.id }
  }
  if (!created && merged.changed) {
    await tx.update(customerOrders).set({
      paymentState: merged.next.payment, cancellationState: merged.next.cancellation, fulfilmentState: merged.next.fulfilment,
      externalUpdatedAt: merged.next.updatedAtMs === null ? null : new Date(merged.next.updatedAtMs), paidAt: merged.next.paidAtMs === null ? null : new Date(merged.next.paidAtMs),
      totalMinor, buyerRef: stored.buyerRef ?? order.buyer.ref, sourceEventId: eventId, version: sql`${customerOrders.version} + 1`,
    }).where(eq(customerOrders.id, stored.id))
  }
  const orderId = stored.id

  // 3. Lines: insert the missing ones (match first), never change an existing line's quantity or price (the sale key is per line and its quantity is immutable).
  let driftedLines = 0
  const existing = await tx.select().from(orderLines).where(and(eq(orderLines.workspaceId, workspaceId), eq(orderLines.orderId, orderId)))
  const byExternal = new Map(existing.map((l) => [l.externalLineId, l]))
  for (const l of order.lines) {
    const known = byExternal.get(l.externalLineId)
    if (known) {
      if (known.quantity !== l.quantity || known.unitPriceMinor !== BigInt(l.unitPrice.minor)) driftedLines += 1
      continue
    }
    const match = await findListingMatch(tx, workspaceId, accountId, l.externalListingId)
    await tx.insert(orderLines).values({
      workspaceId, orderId, externalLineId: l.externalLineId, titleSnapshot: l.title, externalSku: l.sku, externalListingRef: l.externalListingId, quantity: l.quantity,
      unitPriceMinor: BigInt(l.unitPrice.minor), currency: l.unitPrice.currency, ...(match ? { productId: match.productId, listingId: match.listingId, ...(await snapshotOf(tx, workspaceId, match.productId)) } : {}),
    }).onConflictDoNothing()
  }

  // 4. Finance entries (append-only, deduplicated by source reference).
  const lineIds = new Map((await tx.select({ id: orderLines.id, externalLineId: orderLines.externalLineId }).from(orderLines).where(and(eq(orderLines.workspaceId, workspaceId), eq(orderLines.orderId, orderId)))).map((r) => [r.externalLineId, r.id]))
  let financeEntriesWritten = 0
  for (const e of financeEntriesFor(order, merged.next)) {
    const rows = await tx.insert(financialEntries).values({
      workspaceId, accountId, orderId, orderLineId: e.externalLineId === null ? null : (lineIds.get(e.externalLineId) ?? null), entryType: e.entryType, currency: e.currency, amountMinor: e.amountMinor,
      effectiveAt: new Date(e.effectiveAtMs), source: FINANCE_SOURCE, sourceRef: e.sourceRef, completeness: e.completeness,
    }).onConflictDoNothing().returning({ id: financialEntries.id })
    financeEntriesWritten += rows.length
  }

  // 5. Stock: only for a paid order, line by line, through S02.
  const lines: IngestedLine[] = ordersCommitStock({ payment: merged.next.payment, cancellation: merged.next.cancellation })
    ? await commitMatchedLines(tx, workspaceId, orderId)
    : (await tx.select({ id: orderLines.id, externalLineId: orderLines.externalLineId, productId: orderLines.productId }).from(orderLines).where(and(eq(orderLines.workspaceId, workspaceId), eq(orderLines.orderId, orderId))))
        .map((r) => ({ orderLineId: r.id, externalLineId: r.externalLineId, matched: r.productId !== null, sale: 'not_attempted' as const }))

  // 6. Event and audit.
  await tx.update(incomingEvents).set({ status: 'processed', processedAt: new Date() }).where(eq(incomingEvents.id, eventId))
  if (created || merged.changed) {
    await recordAudit(tx, {
      workspaceId, actor: { type: 'worker' }, source: 'worker', action: created ? 'order.ingested' : 'order.status_changed', targetType: 'customer_order', targetId: orderId,
      change: {
        accountId, eventId, lineCount: order.lines.length, unmatchedLines: lines.filter((l) => !l.matched).length,
        payment: merged.next.payment, cancellation: merged.next.cancellation, fulfilment: merged.next.fulfilment,
        ...(created || before === null ? {} : { from: { payment: before.payment, cancellation: before.cancellation, fulfilment: before.fulfilment } }),
      },
      correlationId: input.correlationId ?? orderId,
    })
  }
  return { outcome: 'ingested', eventId, orderId, created, changed: merged.changed, lines, financeEntries: financeEntriesWritten, driftedLines }
}

/**
 * `ingestVerifiedOrder` in its own transaction: retried from the start on a deadlock (40P01) or serialisation failure (40001, up to `attempts`),
 * and a DETERMINISTIC failure (an `OrderIngestError invalid_order`, a constraint or data-exception SQLSTATE 22/23, a refused sale) QUARANTINES the
 * event: the whole transaction is rolled back and a `failed` event with a fixed code is stored, so one poison order never blocks the cursor.
 * Anything else (a lost connection, a timeout) is rethrown: the caller retries and the cursor stays where it was.
 */
export async function ingestOrder(db: Db, input: IngestOrderInput, attempts = 3): Promise<IngestResult> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await db.transaction((tx) => ingestVerifiedOrder(tx, input))
    } catch (error) {
      const state = sqlState(error)
      if (state !== undefined && RETRYABLE.has(state) && attempt < attempts) continue
      const code = quarantineCode(error, state)
      if (code === null) throw error
      await quarantine(db, input, code)
      return { outcome: 'quarantined', code }
    }
  }
}

function quarantineCode(error: unknown, state: string | undefined): string | null {
  if (error instanceof OrderIngestError) return error.code === 'invalid_order' ? 'invalid_order' : null
  if (error instanceof SaleError) return error.code === 'not_in_transaction' ? null : `sale_${error.code}`
  if (state !== undefined && (state.startsWith('22') || state.startsWith('23'))) return `constraint_${state}`
  return null
}

async function quarantine(db: Db, input: IngestOrderInput, code: string): Promise<void> {
  const source = input.source ?? ORDER_EVENT_SOURCE
  const key = (() => {
    try {
      return orderEventKey(input.order)
    } catch {
      return null
    }
  })()
  if (key === null) return
  await db.insert(incomingEvents).values({
    workspaceId: input.workspaceId, accountId: input.accountId, source, eventKey: key, payload: {}, verified: true, status: 'failed', attempts: 1, error: code, receivedAt: input.receivedAt ?? new Date(), processedAt: new Date(),
  }).onConflictDoUpdate({
    target: [incomingEvents.workspaceId, incomingEvents.source, incomingEvents.accountId, incomingEvents.eventKey],
    set: { status: 'failed', error: code, attempts: sql`${incomingEvents.attempts} + 1`, processedAt: new Date() },
    setWhere: sql`${incomingEvents.status} <> 'processed'`,
  })
}

export type RematchResult = { readonly matched: number; readonly sales: number; readonly quarantined: number }

/**
 * Re-matches the lines of one account that have no product yet (the listing did not exist, or had no marketplace id, when the order arrived) and,
 * for an order that is paid, commits their sale (S02, same transaction as the match). Idempotent; call it at the end of every poll and after a
 * listing gets its marketplace id. At most `limit` lines per call.
 */
export async function rematchUnmatchedLines(db: Db, input: { workspaceId: string; accountId: string; limit?: number }): Promise<RematchResult> {
  const candidates = await db.select({ id: orderLines.id, ref: orderLines.externalListingRef }).from(orderLines)
    .innerJoin(customerOrders, and(eq(customerOrders.id, orderLines.orderId), eq(customerOrders.workspaceId, orderLines.workspaceId)))
    .where(and(eq(orderLines.workspaceId, input.workspaceId), eq(customerOrders.accountId, input.accountId), isNull(orderLines.productId), sql`${orderLines.externalListingRef} is not null`))
    .orderBy(asc(orderLines.createdAt), asc(orderLines.id)).limit(input.limit ?? 200)
  let matched = 0
  let sales = 0
  let quarantined = 0
  for (const c of candidates) {
    for (let attempt = 1; ; attempt++) {
      try {
        const result = await db.transaction(async (tx) => {
          const [line] = await tx.select({ id: orderLines.id, orderId: orderLines.orderId, productId: orderLines.productId }).from(orderLines).where(and(eq(orderLines.id, c.id), eq(orderLines.workspaceId, input.workspaceId))).for('update')
          if (!line || line.productId !== null) return { matched: false, sale: false }
          const match = await findListingMatch(tx, input.workspaceId, input.accountId, c.ref)
          if (!match) return { matched: false, sale: false }
          await tx.update(orderLines).set({ productId: match.productId, listingId: match.listingId, ...(await snapshotOf(tx, input.workspaceId, match.productId)) }).where(and(eq(orderLines.id, c.id), isNull(orderLines.productId)))
          const [order] = await tx.select({ payment: customerOrders.paymentState, cancellation: customerOrders.cancellationState }).from(customerOrders).where(eq(customerOrders.id, line.orderId))
          let sale = false
          if (order && ordersCommitStock(order)) {
            const r = await commitSale(tx, { workspaceId: input.workspaceId, orderLineId: c.id })
            sale = r.status === 'committed' || r.status === 'conflict'
          }
          await recordAudit(tx, {
            workspaceId: input.workspaceId, actor: { type: 'worker' }, source: 'worker', action: 'order.line_matched', targetType: 'order_line', targetId: c.id,
            change: { orderId: line.orderId, productId: match.productId, listingId: match.listingId, saleCommitted: sale }, correlationId: c.id,
          })
          return { matched: true, sale }
        })
        if (result.matched) matched += 1
        if (result.sale) sales += 1
        break
      } catch (error) {
        const state = sqlState(error)
        if (state !== undefined && RETRYABLE.has(state) && attempt < 3) continue
        if (error instanceof SaleError || (state !== undefined && (state.startsWith('22') || state.startsWith('23')))) {
          quarantined += 1
          break
        }
        throw error
      }
    }
  }
  return { matched, sales, quarantined }
}
