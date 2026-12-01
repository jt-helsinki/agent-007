// Sale rules (task S02), pure: no database.
import { describe, expect, it } from 'vitest'
import {
  isLiveOrPending, listingsToDelist, listingsToSync, notificationDedupKey, NotificationError, parseNotificationParams, renderNotification, restockableUnits, saleEffects, saleEligibility,
  saleMovementKey, SALE_REFUSAL_CODES, planMovement, type ListingFacts,
} from '../src/index.ts'

const L1 = '11111111-1111-4111-8111-111111111111'
const P1 = '22222222-2222-4222-8222-222222222222'
const idle = { desiredState: 'inactive', observedState: 'inactive', operationState: 'idle' } as const
const listing = (id: string, accountId: string, over: Partial<ListingFacts> = {}): ListingFacts => ({ id, accountId, ...idle, ...over })

describe('saleEligibility', () => {
  it('refuses cancelled, failed and refunded orders and nothing else', () => {
    expect(saleEligibility({ paymentState: 'paid', cancellationState: 'cancelled' })).toEqual({ ok: false, code: 'order_cancelled' })
    expect(saleEligibility({ paymentState: 'failed', cancellationState: 'none' })).toEqual({ ok: false, code: 'payment_failed' })
    expect(saleEligibility({ paymentState: 'refunded', cancellationState: 'none' })).toEqual({ ok: false, code: 'order_refunded' })
    for (const paymentState of ['pending', 'paid', 'partially_refunded']) {
      for (const cancellationState of ['none', 'requested']) expect(saleEligibility({ paymentState, cancellationState })).toEqual({ ok: true })
    }
    expect(SALE_REFUSAL_CODES).toEqual(['order_cancelled', 'payment_failed', 'order_refunded'])
  })
})

describe('saleMovementKey', () => {
  it('is per line and transition, and different for a reservation conversion', () => {
    expect(saleMovementKey(L1, false)).toBe(`mov:v1:line:${L1}:sale`)
    expect(saleMovementKey(L1, true)).toBe(`mov:v1:line:${L1}:reservation_to_sale`)
    expect(saleMovementKey(L1, false)).toBe(saleMovementKey(L1, false))
  })
})

describe('saleEffects', () => {
  it('a partial sale changes the quantity but does not exhaust', () => {
    expect(saleEffects({ before: { onHand: 3, reserved: 0 }, after: { onHand: 2, reserved: 0 }, unfulfilled: 0 })).toEqual({ exhausted: false, quantityChanged: true, conflict: false, desiredQuantity: 2 })
  })
  it('the last unit exhausts', () => {
    expect(saleEffects({ before: { onHand: 1, reserved: 0 }, after: { onHand: 0, reserved: 0 }, unfulfilled: 0 })).toEqual({ exhausted: true, quantityChanged: true, conflict: false, desiredQuantity: 0 })
  })
  it('A19: all remaining units reserved exhausts availability (quantity 0) although units are on hand', () => {
    expect(saleEffects({ before: { onHand: 3, reserved: 2 }, after: { onHand: 2, reserved: 2 }, unfulfilled: 0 })).toEqual({ exhausted: true, quantityChanged: true, conflict: false, desiredQuantity: 0 })
  })
  it('a conflict with nothing allocated changes nothing but is still exhausted', () => {
    expect(saleEffects({ before: { onHand: 0, reserved: 0 }, after: { onHand: 0, reserved: 0 }, unfulfilled: 1 })).toEqual({ exhausted: true, quantityChanged: false, conflict: true, desiredQuantity: 0 })
  })
  it('available stock left is not a conflict and does not exhaust', () => {
    expect(saleEffects({ before: { onHand: 5, reserved: 1 }, after: { onHand: 4, reserved: 1 }, unfulfilled: 0 }).exhausted).toBe(false)
  })
  it('agrees with the movement planner on the status rule: SOLD needs on_hand 0, exhausted only available 0', () => {
    const plan = planMovement({ onHand: 3, reserved: 2 }, { reason: 'sale', quantity: 1, orderLineId: L1, fromReservation: false, idempotencyKey: 'k' })
    if (plan.kind !== 'applied') throw new Error('expected applied')
    expect(plan.after).toEqual({ onHand: 2, reserved: 2 })
    expect(saleEffects({ before: plan.before, after: plan.after, unfulfilled: 0 }).exhausted).toBe(true)
  })
})

describe('isLiveOrPending and the fan-out selection', () => {
  it('counts desired active, in-flight operations and observed active, unknown or draft', () => {
    expect(isLiveOrPending(idle)).toBe(false)
    expect(isLiveOrPending({ ...idle, desiredState: 'active' })).toBe(true)
    expect(isLiveOrPending({ ...idle, operationState: 'publishing' })).toBe(true)
    expect(isLiveOrPending({ ...idle, operationState: 'delisting' })).toBe(true)
    expect(isLiveOrPending({ ...idle, operationState: 'failed' })).toBe(false)
    for (const observedState of ['active', 'unknown', 'draft'] as const) expect(isLiveOrPending({ ...idle, observedState })).toBe(true)
    expect(isLiveOrPending({ ...idle, observedState: 'sold' })).toBe(false)
  })
  const a = listing('a', 'acc-a', { observedState: 'active', desiredState: 'active' })
  const b = listing('b', 'acc-b', { observedState: 'active', desiredState: 'active' })
  const c = listing('c', 'acc-c', { observedState: 'unknown' })
  const d = listing('d', 'acc-d')
  it('excludes the source account of a marketplace sale and the idle ones, sorted by id', () => {
    expect(listingsToDelist([c, b, a, d], { soldAccountId: 'acc-a', manual: false }).map((l) => l.id)).toEqual(['b', 'c'])
  })
  it('a manual sale includes every live listing, the one on the "source" account too', () => {
    expect(listingsToDelist([c, b, a, d], { soldAccountId: 'acc-a', manual: true }).map((l) => l.id)).toEqual(['a', 'b', 'c'])
    expect(listingsToDelist([b, a], { soldAccountId: null, manual: false }).map((l) => l.id)).toEqual(['a', 'b'])
  })
  it('the quantity sync set includes the source listing', () => {
    expect(listingsToSync([c, b, a, d]).map((l) => l.id)).toEqual(['a', 'b', 'c'])
  })
})

describe('restockableUnits', () => {
  it('is sold minus restocked and never negative', () => {
    expect(restockableUnits(3, 1)).toBe(2)
    expect(restockableUnits(1, 1)).toBe(0)
    expect(restockableUnits(1, 4)).toBe(0)
  })
})

describe('order_conflict notification', () => {
  it('keeps ids only and dedups per order line', () => {
    expect(parseNotificationParams('order_conflict', { productId: P1, orderLineId: L1, buyer: 'x', email: 'a@b.test' })).toEqual({ productId: P1, orderLineId: L1 })
    expect(notificationDedupKey('order_conflict', { productId: P1, orderLineId: L1 })).toBe(`order_conflict:${L1}`)
    expect(notificationDedupKey('order_conflict', { productId: P1, orderLineId: L1.toUpperCase() })).toBe(`order_conflict:${L1}`)
    expect(() => parseNotificationParams('order_conflict', { productId: P1 })).toThrow(NotificationError)
    expect(() => parseNotificationParams('order_conflict', { productId: P1, orderLineId: 'nope' })).toThrow(NotificationError)
  })
  it('makes no claim of prevention and says nothing was cancelled', () => {
    const text = renderNotification('order_conflict', { productId: P1, orderLineId: L1 }, { title: 'Brass candle', sku: 'P-7', baseUrl: 'https://shop.example.test' }).text
    expect(text).toContain('<b>Brass candle</b> (P-7)')
    expect(text).toContain('nothing was cancelled or refunded automatically')
    expect(text).not.toMatch(/prevent|guarantee/i)
    expect(text).toContain(`https://shop.example.test/products/${P1}`)
  })
})
