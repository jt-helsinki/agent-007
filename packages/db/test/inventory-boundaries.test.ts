// Mutation-testing additions (task C10): replay results, error messages, processing order of several movements and the SOLD rule.
import { randomUUID } from 'node:crypto'
import { afterAll, beforeEach, describe, expect, it } from 'vitest'
import { applyInventoryMovement, applyInventoryMovements, InventoryError, transitionProductStatus } from '../src/index.ts'
import { newLine, newAccount, newOrder, newProduct, newWorkspace, openDb, resetTables } from './helpers.ts'

const { db, pool, close } = openDb(undefined, 20)
afterAll(close)
beforeEach(() => resetTables(pool))

async function setup(initial = 0) {
  const ws = await newWorkspace(db)
  const product = await newProduct(db, ws.id, { onHand: 0 })
  const account = await newAccount(db, ws.id)
  const order = await newOrder(db, ws.id, account.id)
  const base = { workspaceId: ws.id, productId: product.id }
  if (initial > 0) await applyInventoryMovement(db, { ...base, idempotencyKey: `init-${randomUUID()}`, movement: { reason: 'initial_stock', quantity: initial } })
  const line = async () => (await newLine(db, ws.id, order.id, product.id)).id
  return { ws, product, base, line, order }
}
const status = async (id: string) => (await pool.query('select status from products where id = $1', [id])).rows[0].status as string

describe('errors', () => {
  it('names the code and message for an unknown product, a blank key and a reused key', async () => {
    const t = await setup(1)
    const fails = async (p: Promise<unknown>) => {
      try {
        await p
      } catch (e) {
        expect(e).toBeInstanceOf(InventoryError)
        return e as InventoryError
      }
      throw new Error('expected an InventoryError')
    }
    const unknown = await fails(applyInventoryMovement(db, { workspaceId: t.ws.id, productId: randomUUID(), idempotencyKey: 'k', movement: { reason: 'initial_stock', quantity: 1 } }))
    expect([unknown.name, unknown.code, unknown.message]).toEqual(['InventoryError', 'product_not_found', 'no such product in this workspace'])
    for (const key of ['', '   ', '\n\t', undefined, null, 5]) {
      const blank = await fails(applyInventoryMovement(db, { ...t.base, idempotencyKey: key as never, movement: { reason: 'initial_stock', quantity: 1 } }))
      expect([blank.code, blank.message]).toEqual(['blank_idempotency_key', 'every stock movement needs an idempotency key'])
    }
    await applyInventoryMovement(db, { ...t.base, idempotencyKey: 'dup', movement: { reason: 'initial_stock', quantity: 2 } })
    const reused = await fails(applyInventoryMovement(db, { ...t.base, idempotencyKey: 'dup', movement: { reason: 'initial_stock', quantity: 3 } }))
    expect([reused.code, reused.message]).toEqual(['idempotency_key_reused', 'this idempotency key was used for a different movement'])
    const product2 = await newProduct(db, t.ws.id, { onHand: 0 })
    const reusedOnOther = await fails(applyInventoryMovement(db, { workspaceId: t.ws.id, productId: product2.id, idempotencyKey: 'dup', movement: { reason: 'initial_stock', quantity: 2 } }))
    expect(reusedOnOther.code).toBe('idempotency_key_reused')
  })
})

describe('replays', () => {
  it('an applied movement replays as applied with replayed true, writes nothing and never reports SOLD', async () => {
    const t = await setup(2)
    const sale = { ...t.base, idempotencyKey: 'sale-all', movement: { reason: 'sale' as const, quantity: 2, orderLineId: await t.line(), fromReservation: false } }
    const first = await applyInventoryMovement(db, sale)
    expect(first).toMatchObject({ status: 'applied', replayed: false, becameSold: true })
    const again = await applyInventoryMovement(db, sale)
    expect(again).toMatchObject({ status: 'applied', replayed: true, becameSold: false, product: { onHand: 0, status: 'SOLD' } })
    if (again.status === 'applied' && first.status === 'applied') expect(again.movement.id).toBe(first.movement.id)
    expect((await pool.query('select count(*)::int as n from inventory_movements')).rows[0].n).toBe(2)
  })
  it('a partly honoured reservation replays as the same conflict with replayed true', async () => {
    const t = await setup(3)
    const request = { ...t.base, idempotencyKey: 'res-big', movement: { reason: 'reservation' as const, quantity: 5 } }
    const first = await applyInventoryMovement(db, request)
    expect(first).toMatchObject({ status: 'conflict', code: 'insufficient_stock', replayed: false, requested: 5, allocated: 3, available: 3, unfulfilled: 2 })
    const again = await applyInventoryMovement(db, request)
    expect(again).toMatchObject({ status: 'conflict', code: 'insufficient_stock', replayed: true, requested: 5, allocated: 3, unfulfilled: 2, becameSold: false, available: 0, product: { onHand: 3, reserved: 3, available: 0 } })
    if (again.status === 'conflict') expect(again.movement).not.toBeNull()
    expect((await pool.query('select count(*)::int as n from inventory_movements')).rows[0].n).toBe(2)
  })
  it('an unfulfilled conflict writes nothing: no movement, allocated 0', async () => {
    const t = await setup(0)
    const r = await applyInventoryMovement(db, { ...t.base, idempotencyKey: 'res-none', movement: { reason: 'reservation', quantity: 2 } })
    expect(r).toMatchObject({ status: 'conflict', replayed: false, requested: 2, allocated: 0, available: 0, unfulfilled: 2, movement: null })
    expect((await pool.query('select count(*)::int as n from inventory_movements')).rows[0].n).toBe(0)
  })
  it('an invalid request returns its code and message and writes nothing', async () => {
    const t = await setup(1)
    const r = await applyInventoryMovement(db, { ...t.base, idempotencyKey: 'bad', movement: { reason: 'manual_adjustment', delta: 1, note: ' ' } })
    expect(r).toEqual({ status: 'invalid', code: 'missing_note', message: 'a manual adjustment needs a reason note' })
  })
})

describe('SOLD only by a sale', () => {
  it('a manual adjustment or release to zero stock does not mark the product SOLD; a sale of the last unit does', async () => {
    const t = await setup(2)
    const adj = await applyInventoryMovement(db, { ...t.base, idempotencyKey: 'adj', movement: { reason: 'manual_adjustment', delta: -2, note: 'lost' } })
    expect(adj).toMatchObject({ status: 'applied', becameSold: false, product: { onHand: 0, status: 'UNLISTED' } })
    expect(await status(t.product.id)).toBe('UNLISTED')
    await applyInventoryMovement(db, { ...t.base, idempotencyKey: 'more', movement: { reason: 'initial_stock', quantity: 1 } })
    const sold = await applyInventoryMovement(db, { ...t.base, idempotencyKey: 'sell', movement: { reason: 'sale', quantity: 1, orderLineId: await t.line(), fromReservation: false } })
    expect(sold).toMatchObject({ becameSold: true, product: { status: 'SOLD' } })
  })
  it('a LISTED product stays LISTED while units remain and becomes SOLD at zero', async () => {
    const t = await setup(2)
    await pool.query(`update products set status = 'LISTED' where id = $1`, [t.product.id])
    const one = await applyInventoryMovement(db, { ...t.base, idempotencyKey: 's1', movement: { reason: 'sale', quantity: 1, orderLineId: await t.line(), fromReservation: false } })
    expect(one).toMatchObject({ becameSold: false, product: { status: 'LISTED' } })
    const two = await applyInventoryMovement(db, { ...t.base, idempotencyKey: 's2', movement: { reason: 'sale', quantity: 1, orderLineId: await t.line(), fromReservation: false } })
    expect(two).toMatchObject({ becameSold: true, product: { status: 'SOLD' } })
  })
})

describe('applyInventoryMovements', () => {
  it('returns results in the caller\'s order and writes in ascending product id order, equal ids in caller order', async () => {
    const t = await setup()
    const products = await Promise.all([newProduct(db, t.ws.id, { onHand: 0 }), newProduct(db, t.ws.id, { onHand: 0 }), newProduct(db, t.ws.id, { onHand: 0 })])
    const sorted = [...products].sort((a, b) => (a.id < b.id ? -1 : 1)).map((p) => p.id)
    const [hi, mid, lo] = [sorted[2]!, sorted[1]!, sorted[0]!]
    const item = (productId: string, key: string, quantity: number) => ({ workspaceId: t.ws.id, productId, idempotencyKey: key, movement: { reason: 'initial_stock' as const, quantity } })
    const results = await applyInventoryMovements(db, [item(hi, 'a', 1), item(lo, 'b', 2), item(mid, 'c', 3), item(lo, 'd', 4)])
    expect(results).toHaveLength(4)
    expect(results.map((r) => (r.status === 'applied' ? r.movement.idempotencyKey : null))).toEqual(['a', 'b', 'c', 'd'])
    const written = (await pool.query('select idempotency_key from inventory_movements order by ctid')).rows.map((r) => r.idempotency_key)
    expect(written).toEqual(['b', 'd', 'c', 'a'])
  })
  it('undoes every item when one throws', async () => {
    const t = await setup()
    await expect(applyInventoryMovements(db, [
      { ...t.base, idempotencyKey: 'ok', movement: { reason: 'initial_stock', quantity: 1 } },
      { workspaceId: t.ws.id, productId: randomUUID(), idempotencyKey: 'boom', movement: { reason: 'initial_stock', quantity: 1 } },
    ])).rejects.toThrow(expect.objectContaining({ code: 'product_not_found' }))
    expect((await pool.query('select count(*)::int as n from inventory_movements')).rows[0].n).toBe(0)
    expect(await applyInventoryMovements(db, [])).toEqual([])
  })
})

describe('transitionProductStatus', () => {
  it('returns the stock and writes only when the status changes', async () => {
    const t = await setup(3)
    const changed = await transitionProductStatus(db, { ...t.base, event: { type: 'listing_confirmed_active' } })
    expect(changed).toMatchObject({ ok: true, status: 'LISTED', changed: true, product: { onHand: 3, status: 'LISTED' } })
    const again = await transitionProductStatus(db, { ...t.base, event: { type: 'listing_confirmed_active' } })
    expect(again).toMatchObject({ ok: true, status: 'LISTED', changed: false, product: { status: 'LISTED', onHand: 3, available: 3 } })
    const illegal = await transitionProductStatus(db, { ...t.base, event: { type: 'restock_approved', availableAfter: 1, remoteStateVerified: true } })
    expect(illegal).toMatchObject({ ok: false, error: { code: 'illegal_transition' }, product: { status: 'LISTED', onHand: 3 } })
    expect(await status(t.product.id)).toBe('LISTED')
    await expect(transitionProductStatus(db, { workspaceId: t.ws.id, productId: randomUUID(), event: { type: 'listing_confirmed_active' } })).rejects.toThrow(expect.objectContaining({ code: 'product_not_found' }))
  })
})
