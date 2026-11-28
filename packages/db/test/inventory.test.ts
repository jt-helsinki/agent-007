import { randomUUID } from 'node:crypto'
import { eq, sql } from 'drizzle-orm'
import { ledgerSum, planMovement, type MovementRequest } from '@marketplace/domain'
import { rng } from '@marketplace/domain/testing'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { applyInventoryMovement, applyInventoryMovements, inventoryLedgerSum, InventoryError, schema as s, transitionProductStatus, type MovementCommand } from '../src/index.ts'
import { expectDbError, newAccount, newLine, newOrder, newProduct, newWorkspace, openDb, PG, resetTables, withStockWrite } from './helpers.ts'

// The pool is larger than the biggest number of concurrent callers in this file (12), so a caller never waits for a connection that a
// lock-blocked caller holds.
const { db, pool, close } = openDb(undefined, 20)
afterAll(close)
beforeEach(() => resetTables(pool))

/** A workspace and a product that starts EMPTY, so the ledger describes all of its stock. */
async function setup(initial = 0) {
  const ws = await newWorkspace(db)
  const product = await newProduct(db, ws.id, { onHand: 0 })
  const account = await newAccount(db, ws.id)
  const order = await newOrder(db, ws.id, account.id)
  const base = { workspaceId: ws.id, productId: product.id }
  const stock = (quantity: number, key = `init-${randomUUID()}`) =>
    applyInventoryMovement(db, { ...base, idempotencyKey: key, movement: { reason: 'initial_stock', quantity } })
  if (initial > 0) await stock(initial)
  const line = async () => (await newLine(db, ws.id, order.id, product.id)).id
  const sale = async (quantity: number, over: { key?: string; lineId?: string; fromReservation?: boolean } = {}) =>
    applyInventoryMovement(db, {
      ...base,
      idempotencyKey: over.key ?? `sale-${randomUUID()}`,
      movement: { reason: 'sale', quantity, orderLineId: over.lineId ?? (await line()), fromReservation: over.fromReservation ?? false },
    })
  const row = async () => (await db.select().from(s.products).where(eq(s.products.id, product.id)))[0]!
  const ledger = () => db.select().from(s.inventoryMovements).where(eq(s.inventoryMovements.productId, product.id))
  return { ws, product, base, stock, sale, line, row, ledger, order }
}

describe('applyInventoryMovement: writes', () => {
  it('writes the ledger row and the product columns together, and leaves version alone (content edits only)', async () => {
    const t = await setup(5)
    const result = await t.sale(2)
    expect(result).toMatchObject({ status: 'applied', replayed: false, becameSold: false, product: { onHand: 3, reserved: 0, available: 3, status: 'UNLISTED' } })
    expect(await t.row()).toMatchObject({ onHand: 3, reserved: 0, version: 1 })
    const rows = await t.ledger()
    expect(rows).toHaveLength(2)
    expect(rows.find((r) => r.reason === 'sale')).toMatchObject({ onHandDelta: -2, reservedDelta: 0, productId: t.product.id })
  })
  it('sets SOLD when a sale exhausts available stock, not before', async () => {
    const t = await setup(2)
    expect(await t.sale(1)).toMatchObject({ becameSold: false, product: { status: 'UNLISTED' } })
    expect(await t.sale(1)).toMatchObject({ becameSold: true, product: { status: 'SOLD', onHand: 0 } })
    expect((await t.row()).status).toBe('SOLD')
  })
  it('a reservation makes stock unavailable without SOLD; converting it to a sale then does', async () => {
    const t = await setup(1)
    const reserve = await applyInventoryMovement(db, { ...t.base, idempotencyKey: 'res-1', movement: { reason: 'reservation', quantity: 1 } })
    expect(reserve).toMatchObject({ status: 'applied', product: { onHand: 1, reserved: 1, available: 0, status: 'UNLISTED' } })
    const converted = await t.sale(1, { fromReservation: true })
    expect(converted).toMatchObject({ status: 'applied', becameSold: true, product: { onHand: 0, reserved: 0, status: 'SOLD' } })
  })
  it('records source rows on the ledger and refuses an unknown order line through the database', async () => {
    const t = await setup(3)
    const lineId = await t.line()
    const ok = await t.sale(1, { lineId })
    expect(ok.status === 'applied' && ok.movement.orderLineId).toBe(lineId)
    await expectDbError(t.sale(1, { lineId: randomUUID() }), { code: PG.fk })
    expect((await t.row()).onHand).toBe(2) // the failed call left nothing behind
  })
})

describe('applyInventoryMovement: idempotency', () => {
  it('the same key twice yields one movement and an identical result', async () => {
    const t = await setup(5)
    const lineId = await t.line()
    const first = await t.sale(2, { key: 'sale-A', lineId })
    const second = await t.sale(2, { key: 'sale-A', lineId })
    expect(first).toMatchObject({ status: 'applied', replayed: false })
    expect(second).toMatchObject({ status: 'applied', replayed: true })
    if (first.status !== 'applied' || second.status !== 'applied') throw new Error('unreachable')
    expect(second.movement).toEqual(first.movement)
    expect(second.product).toEqual(first.product)
    expect((await t.ledger()).filter((r) => r.reason === 'sale')).toHaveLength(1)
    expect((await t.row()).onHand).toBe(3) // decremented once
  })
  it('five concurrent calls with one key apply exactly once', async () => {
    const t = await setup(5)
    const lineId = await t.line()
    const results = await Promise.all(Array.from({ length: 5 }, () => t.sale(1, { key: 'sale-B', lineId })))
    expect(results.filter((r) => r.status === 'applied' && !r.replayed)).toHaveLength(1)
    expect(results.filter((r) => r.status === 'applied' && r.replayed)).toHaveLength(4)
    expect((await t.row()).onHand).toBe(4)
    expect((await t.ledger()).filter((r) => r.reason === 'sale')).toHaveLength(1)
  })
  it('refuses a key reused for a different request or product, and writes nothing', async () => {
    const t = await setup(5)
    const lineId = await t.line()
    await t.sale(2, { key: 'sale-C', lineId })
    // (a retry may ask for the SAME quantity or more, because a partial sale is stored as fewer units than asked; asking for fewer is a different request)
    await expect(t.sale(1, { key: 'sale-C', lineId })).rejects.toMatchObject({ code: 'idempotency_key_reused' })
    await expect(applyInventoryMovement(db, { ...t.base, idempotencyKey: 'sale-C', movement: { reason: 'reservation', quantity: 1 } })).rejects.toBeInstanceOf(InventoryError)
    const other = await newProduct(db, t.ws.id, { onHand: 0 })
    await expect(
      applyInventoryMovement(db, { workspaceId: t.ws.id, productId: other.id, idempotencyKey: 'sale-C', movement: { reason: 'sale', quantity: 1, orderLineId: lineId, fromReservation: false } }),
    ).rejects.toMatchObject({ code: 'idempotency_key_reused' })
    expect((await t.row()).onHand).toBe(3)
  })
  it('a replayed partial sale reports the same conflict', async () => {
    const t = await setup(2)
    const lineId = await t.line()
    const first = await t.sale(3, { key: 'sale-D', lineId })
    const second = await t.sale(3, { key: 'sale-D', lineId })
    expect(first).toMatchObject({ status: 'conflict', replayed: false, requested: 3, allocated: 2, unfulfilled: 1 })
    expect(second).toMatchObject({ status: 'conflict', replayed: true, requested: 3, allocated: 2, unfulfilled: 1 })
    expect((await t.row()).onHand).toBe(0)
  })
  it('refuses a blank key before touching the database', async () => {
    const t = await setup(1)
    await expect(applyInventoryMovement(db, { ...t.base, idempotencyKey: '  ', movement: { reason: 'reservation', quantity: 1 } })).rejects.toMatchObject({ code: 'blank_idempotency_key' })
  })
})

describe('applyInventoryMovement: conflicts and concurrency (R19)', () => {
  it('two concurrent sales of the last unit: exactly one applied, the other a conflict, nobody negative', async () => {
    const t = await setup(1)
    const [lineA, lineB] = [await t.line(), await t.line()]
    const results = await Promise.all([t.sale(1, { lineId: lineA }), t.sale(1, { lineId: lineB })])
    expect(results.filter((r) => r.status === 'applied')).toHaveLength(1)
    const conflicts = results.filter((r) => r.status === 'conflict')
    expect(conflicts).toHaveLength(1)
    expect(conflicts[0]).toMatchObject({ requested: 1, allocated: 0, available: 0, unfulfilled: 1, movement: null, code: 'insufficient_stock' })
    expect(await t.row()).toMatchObject({ onHand: 0, reserved: 0, status: 'SOLD' })
    expect((await t.ledger()).filter((r) => r.reason === 'sale')).toHaveLength(1)
  })
  it('twelve concurrent single-unit sales of 5 units apply exactly 5', async () => {
    const t = await setup(5)
    const lines = await Promise.all(Array.from({ length: 12 }, () => t.line()))
    const results = await Promise.all(lines.map((lineId) => t.sale(1, { lineId })))
    expect(results.filter((r) => r.status === 'applied')).toHaveLength(5)
    expect(results.filter((r) => r.status === 'conflict')).toHaveLength(7)
    expect(await t.row()).toMatchObject({ onHand: 0, status: 'SOLD' })
    expect(await inventoryLedgerSum(db, t.base)).toMatchObject({ onHand: 0, reserved: 0 })
  })
  it('concurrent reservations never promise more than is available', async () => {
    const t = await setup(3)
    const results = await Promise.all(Array.from({ length: 8 }, (_, i) => applyInventoryMovement(db, { ...t.base, idempotencyKey: `res-${i}`, movement: { reason: 'reservation', quantity: 1 } })))
    expect(results.filter((r) => r.status === 'applied')).toHaveLength(3)
    expect(await t.row()).toMatchObject({ onHand: 3, reserved: 3 })
  })
  it('a partial sale writes only the available units and the shortfall fits an order_conflicts row', async () => {
    const t = await setup(2)
    const lineId = await t.line()
    const result = await t.sale(3, { lineId })
    if (result.status !== 'conflict') throw new Error(`expected a conflict, got ${result.status}`)
    expect(result).toMatchObject({ requested: 3, allocated: 2, available: 2, unfulfilled: 1, product: { onHand: 0, status: 'SOLD' } })
    expect(result.movement).toMatchObject({ onHandDelta: -2, reason: 'sale' })
    // The database's own CHECKs (allocated + unfulfilled = requested, unfulfilled > 0) accept the values as returned.
    await expect(
      db.insert(s.orderConflicts).values({
        workspaceId: t.ws.id, orderId: t.order.id, orderLineId: lineId, productId: t.product.id,
        requestedQuantity: result.requested, allocatedQuantity: result.allocated, unfulfilledQuantity: result.unfulfilled,
      }),
    ).resolves.toBeDefined()
  })
  it('a sale with nothing available writes no movement and no negative state', async () => {
    const t = await setup(0)
    const result = await t.sale(1)
    expect(result).toMatchObject({ status: 'conflict', allocated: 0, unfulfilled: 1, movement: null })
    expect(await t.ledger()).toHaveLength(0)
    expect(await t.row()).toMatchObject({ onHand: 0, status: 'UNLISTED' })
  })
  it('restock after cancellation needs explicit approval (R20)', async () => {
    const t = await setup(0)
    const denied = await applyInventoryMovement(db, { ...t.base, idempotencyKey: 'cancel-1', movement: { reason: 'cancellation', quantity: 1, restockApproved: false } })
    expect(denied).toMatchObject({ status: 'conflict', code: 'restock_not_approved', movement: null })
    expect((await t.row()).onHand).toBe(0)
    const approved = await applyInventoryMovement(db, { ...t.base, idempotencyKey: 'cancel-2', movement: { reason: 'cancellation', quantity: 1, restockApproved: true } })
    expect(approved).toMatchObject({ status: 'applied', product: { onHand: 1 } })
  })
  it('returns invalid requests as typed results without writing (missing note, bad quantity)', async () => {
    const t = await setup(2)
    expect(await applyInventoryMovement(db, { ...t.base, idempotencyKey: 'adj-1', movement: { reason: 'manual_adjustment', delta: -1, note: '' } })).toMatchObject({ status: 'invalid', code: 'missing_note' })
    expect(await applyInventoryMovement(db, { ...t.base, idempotencyKey: 'adj-2', movement: { reason: 'reservation', quantity: 0 } })).toMatchObject({ status: 'invalid', code: 'invalid_quantity' })
    expect(await t.ledger()).toHaveLength(1)
  })
  it('scopes by workspace: another workspace id finds no product', async () => {
    const t = await setup(1)
    await expect(applyInventoryMovement(db, { workspaceId: randomUUID(), productId: t.product.id, idempotencyKey: 'x', movement: { reason: 'reservation', quantity: 1 } })).rejects.toMatchObject({ code: 'product_not_found' })
    await expect(applyInventoryMovement(db, { ...t.base, productId: randomUUID(), idempotencyKey: 'y', movement: { reason: 'reservation', quantity: 1 } })).rejects.toMatchObject({ code: 'product_not_found' })
  })
})

describe('applyInventoryMovement: atomicity', () => {
  const rollback = new Error('roll everything back')

  it('a caller error after a successful call leaves no ledger row and no stock change', async () => {
    const t = await setup(3)
    await expect(
      db.transaction(async (tx) => {
        await applyInventoryMovement(tx, { ...t.base, idempotencyKey: 'late-fail', movement: { reason: 'reservation', quantity: 2 } })
        throw rollback
      }),
    ).rejects.toBe(rollback)
    expect(await t.ledger()).toHaveLength(1) // only the initial stock
    expect(await t.row()).toMatchObject({ onHand: 3, reserved: 0 })
  })

  it('an error AFTER the ledger insert (inside the call) undoes the insert: no partial movement', async () => {
    const t = await setup(3)
    // Inside a transaction that is always rolled back (so the trigger below never outlives the test), make the products UPDATE fail:
    // that statement runs after the ledger INSERT.
    let ledgerDuring = -1
    let stockDuring: { onHand: number; reserved: number } | undefined
    await expect(
      db.transaction(async (tx) => {
        await tx.execute(sql`create function boom_after_ledger() returns trigger language plpgsql as $$ begin raise exception 'boom after ledger insert' using errcode = 'P0001'; end $$`)
        await tx.execute(sql`create trigger boom_after_ledger before update on products for each row execute function boom_after_ledger()`)
        await expect(applyInventoryMovement(tx, { ...t.base, idempotencyKey: 'boom', movement: { reason: 'reservation', quantity: 1 } })).rejects.toMatchObject({ cause: { message: expect.stringMatching(/boom after ledger insert/) } })
        ledgerDuring = (await tx.select().from(s.inventoryMovements).where(eq(s.inventoryMovements.idempotencyKey, 'boom'))).length
        const [p] = await tx.select().from(s.products).where(eq(s.products.id, t.product.id))
        stockDuring = { onHand: p!.onHand, reserved: p!.reserved }
        throw rollback
      }),
    ).rejects.toBe(rollback)
    expect(ledgerDuring).toBe(0) // the savepoint took the ledger insert with it
    expect(stockDuring).toEqual({ onHand: 3, reserved: 0 })
    expect((await t.ledger()).filter((r) => r.idempotencyKey === 'boom')).toHaveLength(0)
    const left = await pool.query(`select 1 from pg_trigger where tgname = 'boom_after_ledger'`)
    expect(left.rowCount).toBe(0) // the test left no schema change behind (the drift guard would object)
  })

  it('a standalone call (no caller transaction) is atomic too: the database refusal leaves nothing behind', async () => {
    const t = await setup(3)
    await expectDbError(t.sale(1, { lineId: randomUUID() }), { code: PG.fk })
    expect(await t.ledger()).toHaveLength(1)
    expect(await t.row()).toMatchObject({ onHand: 3 })
  })
})

describe('ledger consistency', () => {
  it('on_hand and reserved equal the ledger sum after a mixed run, with concurrency', async () => {
    const t = await setup(4)
    const lines = await Promise.all(Array.from({ length: 10 }, () => t.line()))
    const commands: [string, MovementCommand][] = [
      ['r1', { reason: 'reservation', quantity: 2 }],
      ['r2', { reason: 'reservation', quantity: 1 }],
      ['a1', { reason: 'manual_adjustment', delta: 3, note: 'found a box' }],
      ['s1', { reason: 'sale', quantity: 1, orderLineId: lines[0]!, fromReservation: true }],
      ['s2', { reason: 'sale', quantity: 4, orderLineId: lines[1]!, fromReservation: false }],
      ['rel', { reason: 'reservation_release', quantity: 1 }],
      ['c1', { reason: 'correction', onHandDelta: -1, reservedDelta: 0, note: 'recount' }],
      ['x1', { reason: 'cancellation', quantity: 2, restockApproved: true }],
      ['x2', { reason: 'return_restock', quantity: 1, restockApproved: false }],
      ['s3', { reason: 'sale', quantity: 9, orderLineId: lines[2]!, fromReservation: false }],
    ]
    // Fire them all at once, twice (the second round are replays): the lock serialises, the keys deduplicate.
    await Promise.all([...commands, ...commands].map(([key, movement]) => applyInventoryMovement(db, { ...t.base, idempotencyKey: key, movement })))
    const [product] = await db.select().from(s.products).where(eq(s.products.id, t.product.id))
    const sum = await inventoryLedgerSum(db, t.base)
    expect({ onHand: sum.onHand, reserved: sum.reserved }).toEqual({ onHand: product!.onHand, reserved: product!.reserved })
    expect(product!.onHand).toBeGreaterThanOrEqual(0)
    expect(product!.reserved).toBeLessThanOrEqual(product!.onHand)
    // and the pure domain agrees with the database on the same rows
    expect(ledgerSum(await t.ledger())).toEqual({ onHand: product!.onHand, reserved: product!.reserved })
    // no key produced two rows
    const keys = (await t.ledger()).map((r) => r.idempotencyKey)
    expect(new Set(keys).size).toBe(keys.length)
  })

  it('a sequential seeded random run agrees step by step with the pure planner and exercises every reason, direction and sign', async () => {
    const SEED = 4242
    const r = rng(SEED)
    const t = await setup(0)
    let state = { onHand: 0, reserved: 0 }
    const seen = { initial_stock: 0, reservation: 0, reservation_release: 0, saleFromReservation: 0, saleDirect: 0, adjustUp: 0, adjustDown: 0 }
    const history: string[] = []
    const label = () => `seed ${SEED}; history: ${history.join(' | ')}`
    for (let i = 0; i < 120; i++) {
      const q = r.int(1, 3)
      const lineId = await t.line()
      const fromReservation = r.next() < 0.5
      const up = r.next() < 0.5
      const choices: [keyof typeof seen, MovementCommand][] = [
        ['initial_stock', { reason: 'initial_stock', quantity: q }],
        ['reservation', { reason: 'reservation', quantity: q }],
        ['reservation_release', { reason: 'reservation_release', quantity: q }],
        [fromReservation ? 'saleFromReservation' : 'saleDirect', { reason: 'sale', quantity: q, orderLineId: lineId, fromReservation }],
        [up ? 'adjustUp' : 'adjustDown', { reason: 'manual_adjustment', delta: up ? q : -q, note: 'n' }],
      ]
      const [tag, movement] = r.pick(choices)
      const key = `seq-${i}`
      const plan = planMovement(state, { ...movement, idempotencyKey: key } as MovementRequest)
      const result = await applyInventoryMovement(db, { ...t.base, idempotencyKey: key, movement })
      const taken = plan.kind === 'applied' ? plan : plan.kind === 'conflict' ? plan.partial : null
      if (taken) state = taken.after
      if (taken) seen[tag]++
      history.push(`${i}:${tag}x${q}->${plan.kind}`)
      expect(result.status === 'invalid' ? undefined : { onHand: result.product.onHand, reserved: result.product.reserved }, `step ${i}; ${label()}`).toEqual(state)
    }
    for (const [tag, count] of Object.entries(seen)) expect(count, `${tag} was never applied; ${label()}`).toBeGreaterThan(0)
    const sum = await inventoryLedgerSum(db, t.base)
    expect({ onHand: sum.onHand, reserved: sum.reserved }, label()).toEqual(state)
  })

  it('keeps the ledger immutable: rows applied by the function cannot be changed or deleted', async () => {
    const t = await setup(2)
    await t.sale(1)
    await expectDbError(db.update(s.inventoryMovements).set({ onHandDelta: 99 }), { code: PG.restrict, message: /append-only/ })
    await expectDbError(db.delete(s.inventoryMovements), { code: PG.restrict, message: /append-only/ })
    expect(await t.ledger()).toHaveLength(2)
  })
})

describe('transitionProductStatus', () => {
  it('moves along the machine, refuses illegal events without writing, and never turns unknown into UNLISTED', async () => {
    const t = await setup(1)
    const status = async () => (await t.row()).status
    expect(await transitionProductStatus(db, { ...t.base, event: { type: 'listing_confirmed_active' } })).toMatchObject({ ok: true, changed: true, status: 'LISTED' })
    expect(await status()).toBe('LISTED')
    expect(await transitionProductStatus(db, { ...t.base, event: { type: 'remote_state_unknown' } })).toMatchObject({ ok: true, changed: false, flags: { uncertain: true } })
    expect(await status()).toBe('LISTED')
    expect(await transitionProductStatus(db, { ...t.base, event: { type: 'restock_approved', remoteStateVerified: true, availableAfter: 1 } })).toMatchObject({ ok: false, error: { code: 'illegal_transition' } })
    expect(await status()).toBe('LISTED')
    expect(await transitionProductStatus(db, { ...t.base, event: { type: 'all_listings_confirmed_inactive', stockAvailable: true } })).toMatchObject({ ok: true, status: 'UNLISTED' })
    await t.sale(1)
    expect(await status()).toBe('SOLD')
    expect(await transitionProductStatus(db, { ...t.base, event: { type: 'restock_approved', remoteStateVerified: false, availableAfter: 1 } })).toMatchObject({ ok: false, error: { code: 'remote_state_not_verified' } })
    expect(await status()).toBe('SOLD')
    await applyInventoryMovement(db, { ...t.base, idempotencyKey: 'restock', movement: { reason: 'return_restock', quantity: 1, restockApproved: true } })
    expect(await status()).toBe('SOLD') // stock alone never un-sells a product
    expect(await transitionProductStatus(db, { ...t.base, event: { type: 'restock_approved', remoteStateVerified: true, availableAfter: 1 } })).toMatchObject({ ok: true, status: 'UNLISTED' })
    expect(await status()).toBe('UNLISTED')
  })
  it('does not exist for another workspace', async () => {
    const t = await setup(1)
    await expect(transitionProductStatus(db, { workspaceId: randomUUID(), productId: t.product.id, event: { type: 'listing_confirmed_active' } })).rejects.toMatchObject({ code: 'product_not_found' })
  })
})

// ---------------------------------------------------------------------------------------------------------------------------------
// Review additions: conflict shape, key reuse, ordering and deadlocks, key races, lock waits, status rules, stock guard.
// ---------------------------------------------------------------------------------------------------------------------------------

/** Polls pg_stat_activity until `count` sessions wait on a lock (bounded; each poll is a query, not a sleep). */
async function waitForLockWaiters(count = 1, timeoutMs = 10000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const { rows } = await pool.query(
      `select count(*)::int as n from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock' and pid <> pg_backend_pid()`,
    )
    if (rows[0].n >= count) return
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${count} lock waiter(s)`)
  }
}

const sizeOf = (m: { onHandDelta: number; reservedDelta: number } | null) => (m ? Math.max(Math.abs(m.onHandDelta), Math.abs(m.reservedDelta)) : 0)

describe('conflict results fit order_conflicts on every path', () => {
  it('allocated equals the applied units (0 without a movement) and the values insert into the real table', async () => {
    const t = await setup(5)
    await applyInventoryMovement(db, { ...t.base, idempotencyKey: 'pre-res', movement: { reason: 'reservation', quantity: 3 } }) // on_hand 5, reserved 3, available 2
    const cases: [string, MovementCommand][] = [
      ['partial reservation', { reason: 'reservation', quantity: 4 }],
      ['partial direct sale', { reason: 'sale', quantity: 9, orderLineId: await t.line(), fromReservation: false }],
      ['conversion without enough reservation', { reason: 'sale', quantity: 9, orderLineId: await t.line(), fromReservation: true }],
      ['release more than reserved', { reason: 'reservation_release', quantity: 9 }],
      ['adjustment into reserved units', { reason: 'manual_adjustment', delta: -4, note: 'n' }],
      ['cancellation without approval', { reason: 'cancellation', quantity: 2, restockApproved: false }],
      ['return without approval', { reason: 'return_restock', quantity: 2, restockApproved: false }],
      ['invariant-breaking correction', { reason: 'correction', onHandDelta: -4, reservedDelta: 0, note: 'n' }],
    ]
    // reservation partial changes the state; apply the partial last so the others see the same stock
    const ordered = [...cases.filter(([name]) => name !== 'partial reservation'), ...cases.filter(([name]) => name === 'partial reservation')]
    let n = 0
    for (const [name, movement] of ordered) {
      const result = await applyInventoryMovement(db, { ...t.base, idempotencyKey: `c-${n++}`, movement })
      if (result.status !== 'conflict') throw new Error(`${name}: expected a conflict, got ${result.status}`)
      expect(result.allocated, `${name}: allocated is what was applied`).toBe(sizeOf(result.movement))
      expect(result.unfulfilled, name).toBe(result.requested - result.allocated)
      expect(result.requested, name).toBeGreaterThan(0)
      expect(result.unfulfilled, name).toBeGreaterThan(0)
      // the real table accepts exactly these values
      const lineId = await t.line()
      await expect(
        db.insert(s.orderConflicts).values({
          workspaceId: t.ws.id, orderId: t.order.id, orderLineId: lineId, productId: t.product.id,
          requestedQuantity: result.requested, allocatedQuantity: result.allocated, unfulfilledQuantity: result.unfulfilled,
        }),
        name,
      ).resolves.toBeDefined()
    }
  })

  it('the zero-allocation shape is accepted, and a second conflict for the same line is refused by order_conflicts_line_unique', async () => {
    const t = await setup(0)
    const lineId = await t.line()
    const result = await t.sale(2, { lineId })
    if (result.status !== 'conflict') throw new Error('expected a conflict')
    expect(result).toMatchObject({ allocated: 0, available: 0, unfulfilled: 2, movement: null })
    const conflict = () =>
      db.insert(s.orderConflicts).values({
        workspaceId: t.ws.id, orderId: t.order.id, orderLineId: lineId, productId: t.product.id,
        requestedQuantity: result.requested, allocatedQuantity: result.allocated, unfulfilledQuantity: result.unfulfilled,
      })
    await expect(conflict()).resolves.toBeDefined()
    await expectDbError(conflict(), { code: PG.unique, constraint: 'order_conflicts_line_unique' })
  })
})

describe('zero-allocation replay (pinned behaviour)', () => {
  it('a conflict with nothing allocated writes no ledger row, so replaying after a restock re-plans against the CURRENT stock', async () => {
    const t = await setup(0)
    const lineId = await t.line()
    const first = await t.sale(1, { key: 'zero-1', lineId })
    expect(first).toMatchObject({ status: 'conflict', allocated: 0, movement: null })
    expect(await t.ledger()).toHaveLength(0)
    await t.stock(1)
    const again = await t.sale(1, { key: 'zero-1', lineId })
    // Deliberate and pinned: S02 must look up order_conflicts by order_line_id BEFORE calling. Change this test only on purpose.
    expect(again).toMatchObject({ status: 'applied', replayed: false })
    expect((await t.row()).onHand).toBe(0)
  })
})

describe('key reuse is pinned', () => {
  it('a partial sale stored with fewer units is a replay for the same or a larger quantity; a smaller quantity is key reuse', async () => {
    const t = await setup(2)
    const lineId = await t.line()
    expect(await t.sale(3, { key: 'pin-1', lineId })).toMatchObject({ status: 'conflict', allocated: 2, replayed: false })
    expect(await t.sale(3, { key: 'pin-1', lineId })).toMatchObject({ status: 'conflict', allocated: 2, replayed: true })
    expect(await t.sale(5, { key: 'pin-1', lineId })).toMatchObject({ status: 'conflict', allocated: 2, replayed: true }) // larger: still a replay
    await expect(t.sale(1, { key: 'pin-1', lineId })).rejects.toMatchObject({ code: 'idempotency_key_reused' }) // smaller than stored
    expect((await t.row()).onHand).toBe(0)
  })
  it('a different line, reason or direction throws idempotency_key_reused and writes nothing', async () => {
    const t = await setup(5)
    const lineId = await t.line()
    await t.sale(2, { key: 'pin-2', lineId })
    await expect(t.sale(2, { key: 'pin-2', lineId: await t.line() })).rejects.toMatchObject({ code: 'idempotency_key_reused' })
    await expect(applyInventoryMovement(db, { ...t.base, idempotencyKey: 'pin-2', movement: { reason: 'return_restock', quantity: 2, restockApproved: true } })).rejects.toMatchObject({ code: 'idempotency_key_reused' })
    await expect(applyInventoryMovement(db, { ...t.base, idempotencyKey: 'pin-2', movement: { reason: 'manual_adjustment', delta: 2, note: 'n' } })).rejects.toMatchObject({ code: 'idempotency_key_reused' })
    await expect(t.sale(2, { key: 'pin-2', lineId, fromReservation: true })).rejects.toMatchObject({ code: 'idempotency_key_reused' })
    expect((await t.row()).onHand).toBe(3)
  })
  it('compares the incoming event when one is passed', async () => {
    const t = await setup(5)
    const [event] = await db.insert(s.incomingEvents).values({ workspaceId: t.ws.id, source: 'test', eventKey: 'e1' }).returning()
    const [other] = await db.insert(s.incomingEvents).values({ workspaceId: t.ws.id, source: 'test', eventKey: 'e2' }).returning()
    const lineId = await t.line()
    const input = (incomingEventId?: string) => ({ ...t.base, idempotencyKey: 'pin-3', incomingEventId, movement: { reason: 'sale', quantity: 1, orderLineId: lineId, fromReservation: false } as const })
    const first = await applyInventoryMovement(db, input(event!.id))
    expect(first.status === 'applied' && first.movement.incomingEventId).toBe(event!.id)
    expect(await applyInventoryMovement(db, input(event!.id))).toMatchObject({ replayed: true })
    expect(await applyInventoryMovement(db, input())).toMatchObject({ replayed: true }) // not passed: not compared
    await expect(applyInventoryMovement(db, input(other!.id))).rejects.toMatchObject({ code: 'idempotency_key_reused' })
  })
})

describe('the same key used for two products at once', () => {
  it('exactly one winner; the other gets idempotency_key_reused, not a raw 23505 (racing)', async () => {
    const t = await setup(0)
    const other = await newProduct(db, t.ws.id, { onHand: 0 })
    for (let round = 0; round < 5; round++) {
      const key = `race-${round}`
      const results = await Promise.allSettled([
        applyInventoryMovement(db, { ...t.base, idempotencyKey: key, movement: { reason: 'initial_stock', quantity: 1 } }),
        applyInventoryMovement(db, { workspaceId: t.ws.id, productId: other.id, idempotencyKey: key, movement: { reason: 'initial_stock', quantity: 1 } }),
      ])
      expect(results.filter((r) => r.status === 'fulfilled'), `round ${round}`).toHaveLength(1)
      const lost = results.find((r): r is PromiseRejectedResult => r.status === 'rejected')!
      expect(lost.reason, `round ${round}`).toBeInstanceOf(InventoryError)
      expect(lost.reason).toMatchObject({ code: 'idempotency_key_reused' })
    }
  })

  it('deterministically: the loser blocks on the unique index behind an uncommitted winner, then reports key reuse', async () => {
    const t = await setup(0)
    const other = await newProduct(db, t.ws.id, { onHand: 0 })
    const winner = await pool.connect()
    try {
      await winner.query('begin')
      // The winner's row exists but is not committed: invisible to the loser's lookup, visible to its unique check.
      await winner.query(
        `insert into inventory_movements (workspace_id, product_id, on_hand_delta, reason, idempotency_key) values ($1, $2, 1, 'initial_stock', 'det-race')`,
        [t.ws.id, other.id],
      )
      const loser = applyInventoryMovement(db, { ...t.base, idempotencyKey: 'det-race', movement: { reason: 'initial_stock', quantity: 1 } })
      const settled = loser.then(() => 'resolved' as const, (e: unknown) => e)
      await waitForLockWaiters(1) // the loser is waiting on the unique index (inventory_movements_idempotency_unique)
      await winner.query('commit')
      const outcome = await settled
      expect(outcome).toBeInstanceOf(InventoryError)
      expect(outcome).toMatchObject({ code: 'idempotency_key_reused' })
    } finally {
      winner.release()
    }
    expect(await t.ledger()).toHaveLength(0) // nothing was written for the loser's product
  })
})

describe('lock waits (deterministic)', () => {
  it('a movement waits behind a FOR UPDATE on the product and completes after the holder commits', async () => {
    const t = await setup(3)
    const holder = await pool.connect()
    try {
      await holder.query('begin')
      await holder.query('select id from products where id = $1 for update', [t.product.id])
      const waiting = applyInventoryMovement(db, { ...t.base, idempotencyKey: 'wait-1', movement: { reason: 'reservation', quantity: 1 } })
      let done = false
      void waiting.then(() => (done = true), () => (done = true))
      await waitForLockWaiters(1)
      expect(done, 'the movement must be blocked while the row is locked').toBe(false)
      await holder.query('commit')
      expect(await waiting).toMatchObject({ status: 'applied', product: { onHand: 3, reserved: 1 } })
    } finally {
      holder.release()
    }
  })
})

describe('applyInventoryMovements (several products)', () => {
  const twoProducts = async () => {
    const t = await setup(0)
    const a = await newProduct(db, t.ws.id, { onHand: 0 })
    const b = await newProduct(db, t.ws.id, { onHand: 0 })
    const [lo, hi] = [a, b].sort((x, y) => (x.id < y.id ? -1 : 1))
    return { t, lo: lo!, hi: hi! }
  }
  const item = (t: { ws: { id: string } }, productId: string, key: string, quantity = 1) =>
    ({ workspaceId: t.ws.id, productId, idempotencyKey: key, movement: { reason: 'initial_stock', quantity } }) as const

  it('returns results in the caller order and applies every item in one transaction', async () => {
    const { t, lo, hi } = await twoProducts()
    const results = await applyInventoryMovements(db, [item(t, hi.id, 'm-hi', 2), item(t, lo.id, 'm-lo', 3)])
    expect(results.map((r) => r.status === 'applied' && r.product.onHand)).toEqual([2, 3])
  })

  it('locks in ascending product id order whatever order the caller lists them in', async () => {
    const { t, lo, hi } = await twoProducts()
    const holder = await pool.connect()
    const probe = await pool.connect()
    try {
      await holder.query('begin')
      await holder.query('select id from products where id = $1 for update', [lo.id]) // the LOWER id is held
      const call = applyInventoryMovements(db, [item(t, hi.id, 'ord-hi'), item(t, lo.id, 'ord-lo')]) // listed higher first
      await waitForLockWaiters(1) // it is blocked on lo: it did not lock hi first
      await probe.query('begin')
      await expect(probe.query('select id from products where id = $1 for update nowait', [hi.id])).resolves.toBeDefined() // hi is NOT locked
      await probe.query('rollback')
      await holder.query('commit')
      expect((await call).every((r) => r.status === 'applied')).toBe(true)
    } finally {
      holder.release()
      probe.release()
    }
  })

  it('two concurrent transactions touching A,B and B,A through the helper never deadlock', async () => {
    const { t, lo, hi } = await twoProducts()
    for (let round = 0; round < 8; round++) {
      const results = await Promise.all([
        db.transaction((tx) => applyInventoryMovements(tx, [item(t, lo.id, `ab-${round}-1`), item(t, hi.id, `ab-${round}-2`)])),
        db.transaction((tx) => applyInventoryMovements(tx, [item(t, hi.id, `ba-${round}-1`), item(t, lo.id, `ba-${round}-2`)])),
      ])
      expect(results.flat().every((r) => r.status === 'applied'), `round ${round}`).toBe(true)
    }
    expect(await inventoryLedgerSum(db, { workspaceId: t.ws.id, productId: lo.id })).toMatchObject({ onHand: 16 })
    expect(await inventoryLedgerSum(db, { workspaceId: t.ws.id, productId: hi.id })).toMatchObject({ onHand: 16 })
  })

  it('WHY: raw row locks taken in opposite orders deadlock (SQLSTATE 40P01); the victim must retry its OUTERMOST transaction', async () => {
    const { lo, hi } = await twoProducts()
    const [c1, c2] = [await pool.connect(), await pool.connect()]
    try {
      await c1.query('begin')
      await c2.query('begin')
      await c1.query('select id from products where id = $1 for update', [lo.id])
      await c2.query('select id from products where id = $1 for update', [hi.id])
      const second = async (client: typeof c1, id: string) => {
        try {
          await client.query('select id from products where id = $1 for update', [id])
          await client.query('commit')
        } catch (error) {
          await client.query('rollback') // the victim's whole transaction is gone: retrying only the inner call would be wrong
          throw error
        }
      }
      const results = await Promise.allSettled([second(c1, hi.id), second(c2, lo.id)]) // each now wants the lock the other holds
      expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1)
      const failed = results.find((r): r is PromiseRejectedResult => r.status === 'rejected')!
      expect((failed.reason as { code?: string }).code).toBe('40P01')
    } finally {
      c1.release()
      c2.release()
    }
  })

  it('one failing item undoes every item', async () => {
    const { t, lo, hi } = await twoProducts()
    await expect(
      applyInventoryMovements(db, [item(t, lo.id, 'all-1'), { ...item(t, hi.id, 'all-2'), productId: randomUUID() }]),
    ).rejects.toMatchObject({ code: 'product_not_found' })
    expect(await inventoryLedgerSum(db, { workspaceId: t.ws.id, productId: lo.id })).toMatchObject({ onHand: 0, movements: 0 })
  })
})

describe('product status from sales (A19: SOLD only when nothing is on hand)', () => {
  const setStatus = async (t: Awaited<ReturnType<typeof setup>>, status: 'LISTED' | 'SOLD') => {
    await db.update(s.products).set({ status }).where(eq(s.products.id, t.product.id))
  }

  it('LISTED becomes SOLD when a sale leaves on_hand 0', async () => {
    const t = await setup(1)
    await setStatus(t, 'LISTED')
    expect(await t.sale(1)).toMatchObject({ status: 'applied', becameSold: true, product: { status: 'SOLD', onHand: 0 } })
  })

  it('a direct sale that leaves units on hand, all reserved, is NOT sold: available is 0 and the status is unchanged', async () => {
    const t = await setup(4)
    await setStatus(t, 'LISTED')
    await applyInventoryMovement(db, { ...t.base, idempotencyKey: 'a19-res', movement: { reason: 'reservation', quantity: 3 } })
    const sold = await t.sale(1) // available was 1: on_hand 3, reserved 3, available 0 afterwards
    expect(sold).toMatchObject({ status: 'applied', becameSold: false, product: { onHand: 3, reserved: 3, available: 0, status: 'LISTED' } })
    // the reservations end: the units are available again, with no manual restock
    const released = await applyInventoryMovement(db, { ...t.base, idempotencyKey: 'a19-rel', movement: { reason: 'reservation_release', quantity: 3 } })
    expect(released).toMatchObject({ status: 'applied', product: { onHand: 3, reserved: 0, available: 3, status: 'LISTED' } })
  })

  it('converting the last reservation (on_hand 3, reserved 3) leaves 0 on hand only when all three units sell', async () => {
    const t = await setup(3)
    await applyInventoryMovement(db, { ...t.base, idempotencyKey: 'a19b-res', movement: { reason: 'reservation', quantity: 3 } })
    expect(await t.sale(2, { fromReservation: true })).toMatchObject({ becameSold: false, product: { onHand: 1, reserved: 1, status: 'UNLISTED' } })
    expect(await t.sale(1, { fromReservation: true })).toMatchObject({ becameSold: true, product: { onHand: 0, reserved: 0, status: 'SOLD' } })
  })

  it('a sale conflict against an already SOLD product changes nothing, status included', async () => {
    const t = await setup(1)
    await t.sale(1)
    expect((await t.row()).status).toBe('SOLD')
    const second = await t.sale(1)
    expect(second).toMatchObject({ status: 'conflict', allocated: 0, movement: null, becameSold: false, product: { status: 'SOLD', onHand: 0 } })
    expect(await t.row()).toMatchObject({ status: 'SOLD', onHand: 0 })
  })

  it('SOLD rolls back together with the ledger row when the status UPDATE fails', async () => {
    const t = await setup(1)
    const rollback = new Error('roll everything back')
    let duringLedger = -1
    let duringStatus = ''
    await expect(
      db.transaction(async (tx) => {
        await tx.execute(sql`create function boom_on_sold() returns trigger language plpgsql as $$ begin raise exception 'boom on SOLD' using errcode = 'P0001'; end $$`)
        await tx.execute(sql`create trigger boom_on_sold before update on products for each row when (new.status = 'SOLD') execute function boom_on_sold()`)
        const lineId = (await newLine(db, t.ws.id, t.order.id, t.product.id)).id
        await expect(
          applyInventoryMovement(tx, { ...t.base, idempotencyKey: 'sold-boom', movement: { reason: 'sale', quantity: 1, orderLineId: lineId, fromReservation: false } }),
        ).rejects.toMatchObject({ cause: { message: expect.stringMatching(/boom on SOLD/) } })
        duringLedger = (await tx.select().from(s.inventoryMovements).where(eq(s.inventoryMovements.idempotencyKey, 'sold-boom'))).length
        duringStatus = (await tx.select().from(s.products).where(eq(s.products.id, t.product.id)))[0]!.status
        throw rollback
      }),
    ).rejects.toBe(rollback)
    expect(duringLedger).toBe(0)
    expect(duringStatus).toBe('UNLISTED')
    expect(await t.row()).toMatchObject({ onHand: 1, status: 'UNLISTED' })
    expect((await pool.query(`select 1 from pg_trigger where tgname = 'boom_on_sold'`)).rowCount).toBe(0)
  })
})

describe('stock guard (products_stock_guard, migration 0007)', () => {
  it('refuses a direct UPDATE of on_hand or reserved by the owner, but not of other columns', async () => {
    const t = await setup(3)
    await expectDbError(db.update(s.products).set({ onHand: 2 }).where(eq(s.products.id, t.product.id)), { code: PG.restrict, message: /inventory ledger/ })
    await expectDbError(db.update(s.products).set({ reserved: 1 }).where(eq(s.products.id, t.product.id)), { code: PG.restrict, message: /inventory ledger/ })
    await expectDbError(pool.query('update products set on_hand = on_hand + 1 where id = $1', [t.product.id]), { code: PG.restrict })
    await expect(db.update(s.products).set({ location: 'shelf 4', status: 'LISTED' }).where(eq(s.products.id, t.product.id))).resolves.toBeDefined()
    expect(await t.row()).toMatchObject({ onHand: 3, reserved: 0 })
  })
  it('lets the ledger path through, in its own transaction and inside a caller transaction, and closes the guard again afterwards', async () => {
    const t = await setup(3)
    expect(await t.sale(1)).toMatchObject({ status: 'applied' })
    await expectDbError(
      db.transaction(async (tx) => {
        await applyInventoryMovement(tx, { ...t.base, idempotencyKey: 'guard-1', movement: { reason: 'reservation', quantity: 1 } })
        // the flag must not leak into the rest of the caller's transaction
        await tx.update(s.products).set({ onHand: 99 }).where(eq(s.products.id, t.product.id))
      }),
      { code: PG.restrict, message: /inventory ledger/ },
    )
    expect(await t.row()).toMatchObject({ onHand: 2, reserved: 0 }) // the whole caller transaction was undone
  })
  it('refuses a direct update inside a transaction that has not opened the guard, and honours the explicit transaction-local flag', async () => {
    const t = await setup(3)
    await expectDbError(db.transaction((tx) => tx.update(s.products).set({ onHand: 1 }).where(eq(s.products.id, t.product.id))), { code: PG.restrict })
    await withStockWrite(db, (tx) => tx.update(s.products).set({ onHand: 1 }).where(eq(s.products.id, t.product.id)))
    expect((await t.row()).onHand).toBe(1)
    await expectDbError(db.update(s.products).set({ onHand: 0 }).where(eq(s.products.id, t.product.id)), { code: PG.restrict }) // flag was transaction-local
  })
})
