// The sale transaction (task S02, docs/architecture.md section 6 "Sale transaction", requirements R17 to R20). Pure rules come from
// @marketplace/domain (`sales.ts`: eligibility, effects, fan-out selection); the stock arithmetic is `applyInventoryMovement` (I02) and the
// delist machinery is M05's `requestDelistInTransaction`. This file is the glue that makes them ONE atomic unit.
//
// `commitSale(tx, { workspaceId, orderLineId, ... })` takes an order line that is ALREADY stored (S01's ingestion upserts the order and its
// lines first; S01 does not exist yet, so tests insert the rows) and, in the caller's transaction:
//   1. loads the line and its order (workspace-scoped); an unmatched line (no product) or a cancelled / failed / refunded order commits nothing;
//   2. LOCKS the product's listings (id order) and then the product (`SELECT ... FOR UPDATE`): two sales of one product are serialised here;
//   3. looks for a stored result: an `order_conflicts` row for the line, or the ledger row under the idempotency key
//      `mov:v1:line:<orderLineId>:sale` (`...:reservation_to_sale`); a duplicate event, a poll overlap or a redelivered job gets that result
//      back and writes nothing;
//   4. inserts ONE ledger row and decrements on_hand through `applyInventoryMovement` (the only code allowed to write stock; it opens the
//      `app.stock_write` guard itself); SOLD is set there, only when on_hand = 0 afterwards (decision A19);
//   5. a shortfall (R19) is kept: the line gets an `order_conflicts` row (status open), whatever was available is allocated, stock never goes
//      negative, nothing is cancelled, and ONE critical `order_conflict` notification per line is queued (dedup key, ids only);
//   6. records the quantity every live listing should offer (`listings.desired_quantity`, S03 syncs it) and, when nothing is AVAILABLE any more
//      (including units on hand that are all reserved), queues a critical `listing.delist` for every OTHER active or pending listing
//      (`requestDelistInTransaction`: intent + job on the account queue + audit; a manual sale includes the listing of the order's account);
//   7. writes the audit events (ids and counts only).
// Everything is in the CALLER'S transaction: a rollback leaves no movement, no conflict, no job, no notification and no audit row.
//
// LOCK ORDER: listings of the product (ascending id), then the product row. This is the order the listing settlement already takes (listing,
// then product), so the two cannot deadlock each other. If PostgreSQL still reports a deadlock (40P01) or serialisation failure (40001)
// the whole transaction is retried: use `runCommitSale`, which does that.
//
// `products.version` is NOT bumped (docs/data-model.md: it counts content edits only; a sale must not 409 the editor or touch approvals).
// A manual (offline) sale has no marketplace account in the schema (an order needs one), so it is expressed as a line of an order on an
// account the caller owns plus `manual: true`; see docs/data-model.md (Sale transaction).
import { and, asc, eq, inArray, sql } from 'drizzle-orm'
import {
  listingsToDelist, listingsToSync, orderLineMovementKey, restockableUnits, saleEffects, saleEligibility, saleMovementKey,
  type ListingFacts, type RestockReason, type SaleRefusalCode,
} from '@marketplace/domain'
import type { Db, Tx } from './client.ts'
import { recordAudit, type AuditActor, type AuditSource } from './audit.ts'
import { applyInventoryMovement, type ProductStock } from './inventory.ts'
import { requestDelistInTransaction } from './listing-commands.ts'
import { requestQuantitySyncInTransaction } from './listing-quantity.ts'
import { enqueueNotification } from './notifications.ts'
import { customerOrders, inventoryMovements, listings, orderConflicts, orderLines, products } from './schema/index.ts'

export class SaleError extends Error {
  readonly code: 'order_line_not_found' | 'product_not_found' | 'invalid_sale' | 'not_in_transaction'
  constructor(code: SaleError['code'], message: string) {
    super(message)
    this.name = 'SaleError'
    this.code = code
  }
}

export type CommitSaleInput = {
  readonly workspaceId: string
  readonly orderLineId: string
  /** The line was reserved earlier: convert the reservation (on_hand and reserved both drop). Default: a direct sale from available stock. */
  readonly fromReservation?: boolean
  /** An explicit manual sale: no marketplace sold the unit, so EVERY live listing is withdrawn, the one on the order's account included. */
  readonly manual?: boolean
}

export type DelistOutcome = { readonly listingId: string; readonly accountId: string; readonly decision: 'queued' | 'already_requested' | 'refused'; readonly blocks: readonly string[] }

type SaleCommon = {
  /** True when this line had been handled before: nothing was written by this call. */
  readonly replayed: boolean
  readonly productId: string
  readonly product: ProductStock
}

export type CommitSaleResult =
  | (SaleCommon & {
      readonly status: 'committed'
      readonly movementId: string
      readonly quantity: number
      readonly becameSold: boolean
      /** The listings a delist was queued (or already open) for, and the ones refused (not live, or an operation in flight that settles by itself). */
      readonly delists: readonly DelistOutcome[]
      /** Listings whose `desired_quantity` was set to the new available quantity. */
      readonly quantitySynced: number
    })
  | (SaleCommon & {
      readonly status: 'conflict'
      readonly conflictId: string
      readonly requested: number
      /** Units actually taken from stock (0 when nothing was available). */
      readonly allocated: number
      readonly unfulfilled: number
      readonly movementId: string | null
      readonly becameSold: boolean
      readonly notificationId: string | null
      readonly delists: readonly DelistOutcome[]
      readonly quantitySynced: number
    })
  | { readonly status: 'unmatched'; readonly orderLineId: string }
  | { readonly status: 'refused'; readonly code: SaleRefusalCode; readonly orderLineId: string }

const stockOf = (row: { onHand: number; reserved: number; status: ProductStock['status']; version: number }): ProductStock => ({ onHand: row.onHand, reserved: row.reserved, available: row.onHand - row.reserved, status: row.status, version: row.version })

async function loadLine(tx: Tx, workspaceId: string, orderLineId: string) {
  const [row] = await tx
    .select({
      id: orderLines.id, productId: orderLines.productId, quantity: orderLines.quantity, orderId: orderLines.orderId, accountId: customerOrders.accountId,
      paymentState: customerOrders.paymentState, cancellationState: customerOrders.cancellationState,
    })
    .from(orderLines)
    .innerJoin(customerOrders, and(eq(customerOrders.id, orderLines.orderId), eq(customerOrders.workspaceId, orderLines.workspaceId)))
    .where(and(eq(orderLines.id, orderLineId), eq(orderLines.workspaceId, workspaceId)))
  return row
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

function assertTransaction(tx: unknown): void {
  if (typeof tx !== 'object' || tx === null || typeof (tx as { rollback?: unknown }).rollback !== 'function') {
    throw new SaleError('not_in_transaction', 'commitSale must run inside a transaction (db.transaction(async (tx) => ...)): the sale, its jobs and its notification commit together')
  }
}

/** Locks the product's listings (id order) and then the product itself. See the header for why this order. */
async function lockForSale(tx: Tx, workspaceId: string, productId: string) {
  const listingRows = await tx.select().from(listings).where(and(eq(listings.workspaceId, workspaceId), eq(listings.productId, productId))).orderBy(asc(listings.id)).for('update')
  const [locked] = await tx
    .select({ id: products.id, onHand: products.onHand, reserved: products.reserved, status: products.status, version: products.version })
    .from(products)
    .where(and(eq(products.id, productId), eq(products.workspaceId, workspaceId)))
    .for('update')
  if (!locked) throw new SaleError('product_not_found', 'no such product in this workspace')
  return { listingRows, locked }
}

/**
 * Commits the sale of one stored order line, atomically and idempotently. See the file header. Call it inside the transaction that also
 * stores the order (S01) so ingestion and stock commit together, or on its own through `runCommitSale`.
 */
export async function commitSale(tx: Tx, input: CommitSaleInput): Promise<CommitSaleResult> {
  assertTransaction(tx)
  const { workspaceId, orderLineId } = input
  if (typeof orderLineId !== 'string' || !UUID.test(orderLineId)) throw new SaleError('order_line_not_found', 'no such order line in this workspace')
  const fromReservation = input.fromReservation === true
  const manual = input.manual === true

  const line = await loadLine(tx, workspaceId, orderLineId)
  if (!line) throw new SaleError('order_line_not_found', 'no such order line in this workspace')
  if (line.productId === null) return { status: 'unmatched', orderLineId } // unmatched orders are preserved, and take no stock until matched
  const eligible = saleEligibility(line)
  if (!eligible.ok) return { status: 'refused', code: eligible.code, orderLineId }
  const productId = line.productId

  const { listingRows, locked } = await lockForSale(tx, workspaceId, productId)

  // A stored result first (under the lock, so a concurrent twin has finished). A zero-allocation conflict writes NO ledger row (the ledger
  // forbids a zero movement), so its only trace is the conflict row: without this check a replay after a restock would sell the unit.
  const key = saleMovementKey(orderLineId, fromReservation)
  const [storedConflict] = await tx.select().from(orderConflicts).where(and(eq(orderConflicts.workspaceId, workspaceId), eq(orderConflicts.orderLineId, orderLineId)))
  if (storedConflict) {
    const [stored] = await tx.select({ id: inventoryMovements.id }).from(inventoryMovements).where(and(eq(inventoryMovements.workspaceId, workspaceId), eq(inventoryMovements.idempotencyKey, key)))
    return {
      status: 'conflict', replayed: true, productId, product: stockOf(locked), conflictId: storedConflict.id, requested: storedConflict.requestedQuantity,
      allocated: storedConflict.allocatedQuantity, unfulfilled: storedConflict.unfulfilledQuantity, movementId: stored?.id ?? null, becameSold: false, notificationId: null, delists: [], quantitySynced: 0,
    }
  }

  const before = { onHand: locked.onHand, reserved: locked.reserved }
  const result = await applyInventoryMovement(tx, {
    workspaceId, productId, idempotencyKey: key,
    movement: { reason: 'sale', quantity: line.quantity, orderLineId, fromReservation },
  })
  if (result.status === 'invalid') throw new SaleError('invalid_sale', `the sale was refused by the ledger rules (${result.code})`)
  if (result.replayed && result.status === 'applied') {
    return { status: 'committed', replayed: true, productId, product: result.product, movementId: result.movement.id, quantity: line.quantity, becameSold: false, delists: [], quantitySynced: 0 }
  }

  const unfulfilled = result.status === 'conflict' ? result.unfulfilled : 0
  const allocated = result.status === 'conflict' ? result.allocated : line.quantity
  const effects = saleEffects({ before, after: { onHand: result.product.onHand, reserved: result.product.reserved }, unfulfilled })
  const movement = result.movement

  // R19: keep the part that could not be honoured. Both orders stay stored; nothing is cancelled.
  let conflictId: string | null = null
  let notificationId: string | null = null
  if (result.status === 'conflict') {
    const [created] = await tx
      .insert(orderConflicts)
      .values({ workspaceId, orderId: line.orderId, orderLineId, productId, requestedQuantity: line.quantity, allocatedQuantity: allocated, unfulfilledQuantity: unfulfilled })
      .onConflictDoNothing()
      .returning({ id: orderConflicts.id })
    // The lock makes a concurrent twin impossible; the fallback only covers an unexpected race without losing the id.
    conflictId = created?.id ?? (await tx.select({ id: orderConflicts.id }).from(orderConflicts).where(and(eq(orderConflicts.workspaceId, workspaceId), eq(orderConflicts.orderLineId, orderLineId))))[0]!.id
    if (created) {
      await recordAudit(tx, {
        workspaceId, actor: { type: 'system' }, source: 'worker', action: 'order.conflict_flagged', targetType: 'order_line', targetId: orderLineId,
        change: { conflictId, productId, requested: line.quantity, allocated, unfulfilled, code: result.code }, correlationId: orderLineId,
      })
      const note = await enqueueNotification(tx, { workspaceId, kind: 'order_conflict', params: { productId, orderLineId }, severity: 'critical', correlationId: orderLineId })
      notificationId = note.notificationId
    }
  }

  // The quantity every live listing should offer; the sync itself is S03 (there is no quantity-update command in M05).
  let quantitySynced = 0
  if (movement && effects.quantityChanged) {
    const facts = listingRows.map(toFacts)
    const ids = listingsToSync(facts).map((l) => l.id)
    if (ids.length > 0) {
      const updated = await tx
        .update(listings)
        .set({ desiredQuantity: effects.desiredQuantity, version: sql`${listings.version} + 1` })
        .where(and(eq(listings.workspaceId, workspaceId), eq(listings.productId, productId), inArray(listings.id, ids), sql`${listings.desiredQuantity} is distinct from ${effects.desiredQuantity}`))
        .returning({ id: listings.id })
      quantitySynced = updated.length
    }
  }

  // Nothing available any more: withdraw every other active or pending listing, in this transaction, critical priority.
  const delists: DelistOutcome[] = []
  if (effects.exhausted) {
    for (const l of listingsToDelist(listingRows.map(toFacts), { soldAccountId: line.accountId, manual })) {
      const r = await requestDelistInTransaction(tx, { workspaceId, listingId: l.id, actor: { type: 'system' }, reason: manual ? 'out_of_stock' : 'sold_elsewhere', batchId: orderLineId })
      delists.push({ listingId: l.id, accountId: l.accountId, decision: r.decision === 'queued' || r.decision === 'already_requested' ? r.decision : 'refused', blocks: r.blocks.map((b) => b.code) })
    }
  }

  // Task S03: queue the quantity sync (`listing.sync_quantity`) for every live listing the delist did NOT take over (a partial sale; with nothing available,
  // the source account's own listing, which that marketplace ends itself, and any listing a delist could not be queued for). The request decides again under
  // the listing lock: a listing that is not observed active, an operation in flight, or a provider without inventory update is refused and only the need stays recorded.
  let quantityJobs = 0
  if (movement && effects.quantityChanged) {
    const delisted = new Set(delists.filter((d) => d.decision === 'queued' || d.decision === 'already_requested').map((d) => d.listingId))
    for (const l of listingsToSync(listingRows.map(toFacts))) {
      if (delisted.has(l.id)) continue
      const queued = await requestQuantitySyncInTransaction(tx, { workspaceId, listingId: l.id, actor: { type: 'system' }, batchId: orderLineId })
      if (queued.decision === 'queued' || queued.decision === 'ended') quantityJobs += 1
    }
  }

  if (movement) {
    await recordAudit(tx, {
      workspaceId, actor: { type: 'system' }, source: 'worker', action: 'stock.sale_committed', targetType: 'product', targetId: productId,
      change: {
        orderLineId, movementId: movement.id, quantity: allocated, requested: line.quantity, fromReservation, manual,
        onHandAfter: result.product.onHand, reservedAfter: result.product.reserved, availableAfter: result.product.available, status: result.product.status, becameSold: result.becameSold,
        exhausted: effects.exhausted, delistsQueued: delists.filter((d) => d.decision === 'queued').length, quantitySynced, quantityJobs,
      },
      correlationId: orderLineId,
    })
  }

  if (result.status === 'conflict') {
    return {
      status: 'conflict', replayed: false, productId, product: result.product, conflictId: conflictId!, requested: line.quantity, allocated, unfulfilled,
      movementId: movement?.id ?? null, becameSold: result.becameSold, notificationId, delists, quantitySynced,
    }
  }
  return { status: 'committed', replayed: false, productId, product: result.product, movementId: result.movement.id, quantity: line.quantity, becameSold: result.becameSold, delists, quantitySynced }
}

const toFacts = (l: typeof listings.$inferSelect): ListingFacts => ({ id: l.id, accountId: l.accountId, desiredState: l.desiredState, observedState: l.observedState, operationState: l.operationState })

const RETRYABLE = new Set(['40P01', '40001'])
const sqlState = (error: unknown): string | undefined => ((error as { cause?: { code?: string } }).cause?.code ?? (error as { code?: string }).code)

/**
 * `commitSale` in its own transaction, retried from the start (up to `attempts`, default 3) on a deadlock (40P01) or serialisation failure
 * (40001): the victim's whole transaction was rolled back, so repeating it is safe (the key makes it idempotent).
 */
export async function runCommitSale(db: Db, input: CommitSaleInput, attempts = 3): Promise<CommitSaleResult> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await db.transaction((tx) => commitSale(tx, input))
    } catch (error) {
      const state = sqlState(error)
      if (attempt >= attempts || state === undefined || !RETRYABLE.has(state)) throw error
    }
  }
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Explicit restock after a cancellation or a return (R20)

export type RestockSaleInput = {
  readonly workspaceId: string
  readonly orderLineId: string
  readonly reason: RestockReason
  readonly quantity: number
  /** Must be exactly `true`: the owner decided to put the units back on the shelf. Anything else is refused and writes nothing. */
  readonly restockApproved: boolean
  /** The provider's cancellation or refund event id, or a client key: two partial restocks of one line need different ones; a repeat of the same one is a replay. */
  readonly discriminator: string
  /** Task S05: who restocked (default the system/worker, the S02 behaviour), where from, and the owner's reason note (stored in the ledger row and the audit event). */
  readonly actor?: AuditActor
  readonly source?: AuditSource
  readonly note?: string
}

export type RestockSaleResult =
  | { readonly status: 'restocked'; readonly replayed: boolean; readonly movementId: string; readonly product: ProductStock }
  | { readonly status: 'refused'; readonly code: 'restock_not_approved' | 'exceeds_sold' | 'unmatched' }

/** What a line sold and what was already put back: the ledger sums the restock bound is computed from (task S05 shares it with the preview). */
export async function lineSaleSums(tx: Tx | Db, workspaceId: string, orderLineId: string): Promise<{ sold: number; restocked: number }> {
  const [sums] = await tx
    .select({
      sold: sql<number>`coalesce(sum(-${inventoryMovements.onHandDelta}) filter (where ${inventoryMovements.reason} = 'sale'), 0)::int`,
      restocked: sql<number>`coalesce(sum(${inventoryMovements.onHandDelta}) filter (where ${inventoryMovements.reason} in ('cancellation', 'return_restock')), 0)::int`,
    })
    .from(inventoryMovements)
    .where(and(eq(inventoryMovements.workspaceId, workspaceId), eq(inventoryMovements.orderLineId, orderLineId)))
  return { sold: sums?.sold ?? 0, restocked: sums?.restocked ?? 0 }
}

/**
 * The ledger side of R20: puts units of a SOLD line back on hand (`cancellation` or `return_restock`), only with explicit approval and never
 * more than the line sold minus what was already restocked. It changes ONLY the ledger and on_hand: the product status stays as it is
 * (a SOLD product becomes UNLISTED only through `transitionProductStatus` with `restock_approved`), and NO listing job is queued, so
 * a cancellation or refund never republishes anything by itself. Idempotent per (line, reason, discriminator). Runs in the caller's transaction.
 */
export async function restockSale(tx: Tx, input: RestockSaleInput): Promise<RestockSaleResult> {
  assertTransaction(tx)
  const { workspaceId, orderLineId } = input
  if (typeof orderLineId !== 'string' || !UUID.test(orderLineId)) throw new SaleError('order_line_not_found', 'no such order line in this workspace')
  const line = await loadLine(tx, workspaceId, orderLineId)
  if (!line) throw new SaleError('order_line_not_found', 'no such order line in this workspace')
  if (line.productId === null) return { status: 'refused', code: 'unmatched' }
  const productId = line.productId
  const key = orderLineMovementKey({ orderLineId, transition: input.reason, discriminator: input.discriminator })

  await lockForSale(tx, workspaceId, productId)
  const [existing] = await tx.select({ id: inventoryMovements.id }).from(inventoryMovements).where(and(eq(inventoryMovements.workspaceId, workspaceId), eq(inventoryMovements.idempotencyKey, key)))
  if (!existing && input.restockApproved === true) {
    const sums = await lineSaleSums(tx, workspaceId, orderLineId)
    if (input.quantity > restockableUnits(sums.sold, sums.restocked)) return { status: 'refused', code: 'exceeds_sold' }
  }
  const result = await applyInventoryMovement(tx, {
    workspaceId, productId, idempotencyKey: key,
    movement: { reason: input.reason, quantity: input.quantity, restockApproved: input.restockApproved === true, orderLineId, ...(input.note === undefined ? {} : { note: input.note }) },
  })
  if (result.status === 'invalid') throw new SaleError('invalid_sale', `the restock was refused by the ledger rules (${result.code})`)
  if (result.status === 'conflict') return { status: 'refused', code: 'restock_not_approved' }
  if (!result.replayed) {
    await recordAudit(tx, {
      workspaceId, actor: input.actor ?? { type: 'system' }, source: input.source ?? 'worker', action: 'stock.restocked', targetType: 'product', targetId: productId,
      change: { orderLineId, movementId: result.movement.id, reason: input.reason, quantity: input.quantity, onHandAfter: result.product.onHand, status: result.product.status, ...(input.note === undefined ? {} : { note: input.note }) }, correlationId: orderLineId,
    })
  }
  return { status: 'restocked', replayed: result.replayed, movementId: result.movement.id, product: result.product }
}
