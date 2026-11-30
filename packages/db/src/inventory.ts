// The transaction layer for stock (task I02): the ONLY code that changes products.on_hand / reserved / status together with the
// inventory ledger. Pure rules come from @marketplace/domain (`planMovement`, `nextProductStatus`); this file adds the locking,
// the idempotency lookup and the writes. It knows nothing about orders, listings or marketplaces (those are S02 and M05): the
// caller passes the order line or incoming event it wants recorded on the ledger row.
//
// One call is one atomic unit:
//   1. lock the product row (SELECT ... FOR UPDATE), scoped to the workspace;
//   2. find an existing ledger row with the same idempotency key: if there is one, return ITS result and write nothing;
//   3. plan the movement against the locked state (domain rules);
//   4. insert the immutable ledger row, update on_hand / reserved (and SOLD after a sale that exhausts stock) in the same transaction.
// A conflict (insufficient stock) never writes a negative or over-reserved state: it writes at most the movement for the units that
// ARE available, and returns the shortfall for the caller to keep as an `order_conflicts` row.
//
// `products.version` is NOT bumped: it counts content edits only (docs/data-model.md, Domain rules).
//
// LOCK ORDER AND DEADLOCKS. One product per transaction cannot deadlock. A transaction that touches several products must lock them
// in ONE global order: `applyInventoryMovements` sorts by product id before locking. Any other code that locks two products must do
// the same. If PostgreSQL still reports a deadlock (SQLSTATE 40P01) or a serialisation failure (40001), retry the OUTERMOST
// transaction from its start (never just the inner call: the victim's whole transaction was rolled back). READ COMMITTED (the
// PostgreSQL default) is assumed: the key lookup after the row lock sees every committed movement.
//
// ZERO-ALLOCATION CONFLICTS WRITE NO LEDGER ROW (the table's CHECK forbids a zero movement). A replay of such an event therefore
// finds nothing under its key and plans again against the CURRENT stock: after a restock it would be applied. The caller (S02) MUST
// look up `order_conflicts` by `order_line_id` before calling and must not call again for a line that already has a conflict.
//
// STOCK GUARD (migration 0007). A trigger refuses any change of products.on_hand or reserved unless the transaction-local setting
// `app.stock_write` is 'on'. This function sets it around its own UPDATE only. It is an ACCIDENT guard, not a security boundary: the
// app role can set the setting too. Reconcile with `inventoryLedgerSum`.
import { and, eq, sql } from 'drizzle-orm'
import {
  movementMatchesRequest, nextProductStatus, planMovement, requestedDeltas, isPartiallyAllocatable,
  type ConflictCode, type InvalidCode, type MovementRequest, type ProductEvent, type ProductStatus, type ProductTransition,
} from '@marketplace/domain'
import type { Db, DbOrTx } from './client.ts'
import { inventoryMovements, products } from './schema/index.ts'

export type MovementRow = typeof inventoryMovements.$inferSelect

type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never
/** A movement request without its key: the key is a separate argument so that it is never forgotten. */
export type MovementCommand = DistributiveOmit<MovementRequest, 'idempotencyKey'>

export type ProductStock = { readonly onHand: number; readonly reserved: number; readonly available: number; readonly status: ProductStatus; readonly version: number }

export type ApplyMovementInput = {
  readonly workspaceId: string
  readonly productId: string
  readonly movement: MovementCommand
  /** Required. The same key always yields the same result and never a second movement. */
  readonly idempotencyKey: string
  /** Source rows recorded on the ledger row (S02 passes them; both are optional foreign keys). */
  readonly incomingEventId?: string
}

export type InventoryResult =
  | {
      readonly status: 'applied'
      /** True when the key had been applied before: nothing was written by this call. */
      readonly replayed: boolean
      readonly movement: MovementRow
      readonly product: ProductStock
      /** The product became SOLD in this call (never true on a replay). */
      readonly becameSold: boolean
    }
  | {
      /**
       * Not fully honoured. `allocated` units were applied (`movement` is that partial ledger row, null when nothing was
       * allocated and then NOTHING was written); `unfulfilled` units are the caller's `order_conflicts` row:
       * requested = allocated + unfulfilled, which is what that table's CHECKs accept (allocated 0 included).
       */
      readonly status: 'conflict'
      readonly code: ConflictCode
      readonly replayed: boolean
      readonly requested: number
      /** The units actually applied: the size of `movement`'s delta, 0 when `movement` is null. */
      readonly allocated: number
      /** The pool the check ran against (informational; see MovementConflict in @marketplace/domain). */
      readonly available: number
      readonly unfulfilled: number
      readonly movement: MovementRow | null
      readonly product: ProductStock
      readonly becameSold: boolean
    }
  | { readonly status: 'invalid'; readonly code: InvalidCode; readonly message: string }

export class InventoryError extends Error {
  readonly code: 'product_not_found' | 'idempotency_key_reused' | 'blank_idempotency_key'
  constructor(code: InventoryError['code'], message: string) {
    super(message)
    this.name = 'InventoryError'
    this.code = code
  }
}

const stockOf = (row: { onHand: number; reserved: number; status: ProductStatus; version: number }): ProductStock => ({
  onHand: row.onHand, reserved: row.reserved, available: row.onHand - row.reserved, status: row.status, version: row.version,
})

async function lockProduct(tx: DbOrTx, workspaceId: string, productId: string) {
  const rows = await tx
    .select({ id: products.id, onHand: products.onHand, reserved: products.reserved, status: products.status, version: products.version })
    .from(products)
    .where(and(eq(products.id, productId), eq(products.workspaceId, workspaceId)))
    .for('update')
  const row = rows[0]
  if (!row) throw new InventoryError('product_not_found', 'no such product in this workspace')
  return row
}

const run = <T>(executor: DbOrTx, fn: (tx: DbOrTx) => Promise<T>): Promise<T> => (executor as Db).transaction((tx) => fn(tx))

type PgError = { code?: string; constraint?: string }
/** Drizzle wraps driver errors (`cause`); the SQLSTATE and constraint name are on the driver error. */
const pgError = (error: unknown): PgError => ((error as { cause?: PgError }).cause ?? (error as PgError)) ?? {}

type LockedProduct = Awaited<ReturnType<typeof lockProduct>>

async function findByKey(tx: DbOrTx, workspaceId: string, key: string): Promise<MovementRow | undefined> {
  const [row] = await tx
    .select()
    .from(inventoryMovements)
    .where(and(eq(inventoryMovements.workspaceId, workspaceId), eq(inventoryMovements.idempotencyKey, key)))
  return row
}

/** The stored result of a key that was applied before; throws when the key was used for a different request. */
function replayOf(request: MovementRequest, input: ApplyMovementInput, existing: MovementRow, locked: LockedProduct): InventoryResult {
  if (existing.productId !== input.productId || !movementMatchesRequest(request, existing, { incomingEventId: input.incomingEventId })) {
    throw new InventoryError('idempotency_key_reused', 'this idempotency key was used for a different movement')
  }
  const product = stockOf(locked)
  const asked = requestedDeltas(request)
  const requested = Math.max(Math.abs(asked.onHandDelta), Math.abs(asked.reservedDelta))
  const allocated = Math.max(Math.abs(existing.onHandDelta), Math.abs(existing.reservedDelta))
  if (isPartiallyAllocatable(request) && allocated < requested) {
    return { status: 'conflict', code: 'insufficient_stock', replayed: true, requested, allocated, available: product.available, unfulfilled: requested - allocated, movement: existing, product, becameSold: false }
  }
  return { status: 'applied', replayed: true, movement: existing, product, becameSold: false }
}

/**
 * Applies one stock movement atomically and idempotently. Accepts a `Db` (it opens its own transaction) or a caller's `Tx` (it runs
 * inside it as a savepoint, so a failure here undoes only this call and the caller's later error undoes it too).
 * Throws `InventoryError` for an unknown product or a key reused for a DIFFERENT request (including the race where the same key is
 * used at the same moment for two different products); database errors propagate and roll back. See the header for lock order.
 */
export async function applyInventoryMovement(executor: DbOrTx, input: ApplyMovementInput): Promise<InventoryResult> {
  return run(executor, (tx) => applyLocked(tx, input))
}

/**
 * Several movements in ONE transaction, possibly on several products. Items are processed in ascending product id order (stable for
 * equal ids) so two concurrent callers can never lock in opposite orders; results come back in the caller's order. If any item
 * throws, the whole call is undone. See the header for the deadlock retry rule (retry the outermost transaction).
 */
export async function applyInventoryMovements(executor: DbOrTx, items: readonly ApplyMovementInput[]): Promise<InventoryResult[]> {
  // Stryker disable next-line ConditionalExpression,EqualityOperator,ArithmeticOperator: the first comparison decides every pair of different ids (tested); for equal ids the engine's insertion sort keeps the caller's order whatever positive number the tie-break returns
  const order = items.map((item, index) => ({ item, index })).sort((a, b) => (a.item.productId < b.item.productId ? -1 : a.item.productId > b.item.productId ? 1 : a.index - b.index))
  return run(executor, async (tx) => {
    // Stryker disable next-line ArrayDeclaration: results are assigned by index, so the pre-sized length is only a hint
    const results: InventoryResult[] = new Array(items.length)
    for (const { item, index } of order) results[index] = await applyLocked(tx, item)
    return results
  })
}

async function applyLocked(tx: DbOrTx, input: ApplyMovementInput): Promise<InventoryResult> {
  if (typeof input.idempotencyKey !== 'string' || input.idempotencyKey.trim() === '') {
    throw new InventoryError('blank_idempotency_key', 'every stock movement needs an idempotency key')
  }
  const request = { ...input.movement, idempotencyKey: input.idempotencyKey } as MovementRequest

  // A savepoint per call: an error here undoes only this call's writes, never the caller's earlier work.
  return (tx as Db).transaction(async (sp): Promise<InventoryResult> => {
    // 1. Lock. Two writers on one product queue here, so the state below cannot change under us.
    const locked = await lockProduct(sp, input.workspaceId, input.productId)

    // 2. Idempotency: the first application wins; a replay returns its result and writes nothing.
    const existing = await findByKey(sp, input.workspaceId, input.idempotencyKey)
    if (existing) return replayOf(request, input, existing, locked)

    // 3. Plan against the locked state.
    const plan = planMovement({ onHand: locked.onHand, reserved: locked.reserved }, request)
    if (plan.kind === 'invalid') return { status: 'invalid', code: plan.code, message: plan.message }
    const taken = plan.kind === 'applied' ? plan : plan.partial

    let movement: MovementRow | null = null
    let product = stockOf(locked)
    let becameSold = false
    if (taken) {
      // 4. Ledger row first, then the cached columns. The CHECK constraints are the last line of defence behind the plan.
      try {
        const [row] = await sp.transaction((inner) =>
          inner
            .insert(inventoryMovements)
            .values({
              workspaceId: input.workspaceId,
              productId: input.productId,
              onHandDelta: taken.onHandDelta,
              reservedDelta: taken.reservedDelta,
              reason: taken.reason,
              orderLineId: taken.orderLineId,
              incomingEventId: input.incomingEventId ?? null,
              idempotencyKey: taken.idempotencyKey,
              note: taken.note,
            })
            .returning(),
        )
        movement = row!
      } catch (error) {
        // The same key at the same moment on ANOTHER product: both passed the lookup (different row locks) and the loser reaches the
        // unique index after the winner committed. Look again: the loser is told the key was used for a different movement.
        const e = pgError(error)
        if (e.code === '23505' && e.constraint === 'inventory_movements_idempotency_unique') {
          const winner = await findByKey(sp, input.workspaceId, input.idempotencyKey)
          if (winner) return replayOf(request, input, winner, locked)
        }
        throw error
      }

      // A committed sale that leaves nothing ON HAND makes the product SOLD (decision A19). Units still on hand, even when all are
      // reserved, leave the status alone: the stock is unavailable, not sold, and becomes available again when reservations end.
      let status: ProductStatus = locked.status
      if (taken.reason === 'sale') {
        const next = nextProductStatus(locked.status, { type: 'sale_committed', onHandAfter: taken.after.onHand })
        // Stryker disable next-line ConditionalExpression,LogicalOperator: a sale that does not change the status assigns the status it already has, so skipping the condition gives the same row
        if (next.ok && next.changed) {
          status = next.status
          // Stryker disable next-line ConditionalExpression: only reached when the status changed through a sale, and the only status a sale reaches is SOLD
          becameSold = next.status === 'SOLD'
        }
      }
      // Open the stock guard (migration 0007) for this one statement only, then close it again, so that the flag cannot leak into
      // the caller's transaction.
      await sp.execute(sql`select set_config('app.stock_write', 'on', true)`)
      const [updated] = await sp
        .update(products)
        .set({
          onHand: sql`${products.onHand} + ${taken.onHandDelta}`,
          reserved: sql`${products.reserved} + ${taken.reservedDelta}`,
          status,
        })
        .where(and(eq(products.id, input.productId), eq(products.workspaceId, input.workspaceId)))
        .returning({ onHand: products.onHand, reserved: products.reserved, status: products.status, version: products.version })
      await sp.execute(sql`select set_config('app.stock_write', '', true)`)
      product = stockOf(updated!)
    }

    if (plan.kind === 'conflict') {
      const allocated = movement ? Math.max(Math.abs(movement.onHandDelta), Math.abs(movement.reservedDelta)) : 0
      return {
        status: 'conflict', code: plan.code, replayed: false, requested: plan.requested, allocated, available: plan.available,
        unfulfilled: plan.requested - allocated, movement, product, becameSold,
      }
    }
    return { status: 'applied', replayed: false, movement: movement!, product, becameSold }
  })
}

/**
 * Moves the product through its status machine for an event the caller has CONFIRMED (a listing confirmed active, all listings
 * confirmed inactive, an approved restock, unknown remote state). Locks the row, applies `nextProductStatus`, writes the new
 * status when it changed. An illegal transition is returned as an error value and writes nothing. Sales do NOT come through here:
 * `applyInventoryMovement` sets SOLD in the same transaction as the ledger row.
 */
export async function transitionProductStatus(
  executor: DbOrTx,
  input: { readonly workspaceId: string; readonly productId: string; readonly event: ProductEvent },
): Promise<ProductTransition & { readonly product: ProductStock }> {
  return run(executor, async (tx) => {
    const locked = await lockProduct(tx, input.workspaceId, input.productId)
    const result = nextProductStatus(locked.status, input.event)
    if (!result.ok || !result.changed) return { ...result, product: stockOf(locked) }
    const [updated] = await tx
      .update(products)
      .set({ status: result.status })
      .where(and(eq(products.id, input.productId), eq(products.workspaceId, input.workspaceId)))
      .returning({ onHand: products.onHand, reserved: products.reserved, status: products.status, version: products.version })
    return { ...result, product: stockOf(updated!) }
  })
}

/** Sum of every ledger delta of a product: the value on_hand and reserved must equal (the reconciliation of docs/data-model.md). */
export async function inventoryLedgerSum(executor: DbOrTx, input: { readonly workspaceId: string; readonly productId: string }): Promise<{ onHand: number; reserved: number; movements: number }> {
  const [row] = await executor
    .select({
      onHand: sql<number>`coalesce(sum(${inventoryMovements.onHandDelta}), 0)::int`,
      reserved: sql<number>`coalesce(sum(${inventoryMovements.reservedDelta}), 0)::int`,
      movements: sql<number>`count(*)::int`,
    })
    .from(inventoryMovements)
    .where(and(eq(inventoryMovements.workspaceId, input.workspaceId), eq(inventoryMovements.productId, input.productId)))
  return row!
}
