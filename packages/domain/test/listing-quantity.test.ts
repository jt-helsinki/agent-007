// Quantity sync rules (task S03), pure: no database.
import { describe, expect, it } from 'vitest'
import {
  MAX_STALE_GENERATIONS, QUANTITY_BLOCK_CODES, QUANTITY_HARD_MAX, QUANTITY_OPERATION_TYPE, availableQuantity, isRetryableQuantityCode, judgeUnknownQuantityWrite, planQuantitySync,
  notificationDedupKey, NotificationError, parseNotificationParams, quantityIntentKey, quantityPriority, renderNotification, settleQuantity, type QuantityProvider, type QuantitySnapshot,
} from '../src/index.ts'

const L1 = '11111111-1111-4111-8111-111111111111'
const provider: QuantityProvider = { known: true, inventoryUpdate: true, quantityMin: 0, quantityMax: 999, canEnd: true }
const snap = (over: { listing?: Partial<QuantitySnapshot['listing']>; product?: Partial<QuantitySnapshot['product']>; provider?: Partial<QuantityProvider>; health?: string } = {}): QuantitySnapshot => ({
  listing: { desiredState: 'active', observedState: 'active', operationState: 'idle', externalListingId: 'EXT-1', remoteRevision: 'r1', observedQuantity: 5, drift: false, ...over.listing },
  account: { health: over.health ?? 'healthy' },
  product: { onHand: 3, reserved: 0, ...over.product },
  provider: { ...provider, ...over.provider },
})

describe('availableQuantity', () => {
  it('is on_hand minus reserved and never negative', () => {
    expect(availableQuantity({ onHand: 5, reserved: 2 })).toBe(3)
    expect(availableQuantity({ onHand: 2, reserved: 2 })).toBe(0)
    expect(availableQuantity({ onHand: 1, reserved: 4 })).toBe(0)
  })
})

describe('planQuantitySync', () => {
  it('sets the available quantity on an active, idle, in-sync-able listing', () => {
    expect(planQuantitySync(snap())).toEqual({ ok: true, action: 'set_quantity', quantity: 3 })
  })
  it('reports a listing that already offers the target', () => {
    expect(planQuantitySync(snap({ listing: { observedQuantity: 3 } }))).toEqual({ ok: false, code: 'already_in_sync' })
  })
  it('an unknown observed quantity (null) is a difference', () => {
    expect(planQuantitySync(snap({ listing: { observedQuantity: null } }))).toEqual({ ok: true, action: 'set_quantity', quantity: 3 })
  })
  it('A19: reserved units are not available: all reserved means quantity 0, kept on the listing when the provider can hold 0', () => {
    expect(planQuantitySync(snap({ product: { onHand: 2, reserved: 2 } }))).toEqual({ ok: true, action: 'set_quantity', quantity: 0 })
  })
  it('available again after the reservations are released: the quantity goes back up', () => {
    expect(planQuantitySync(snap({ listing: { observedQuantity: 0 }, product: { onHand: 2, reserved: 0 } }))).toEqual({ ok: true, action: 'set_quantity', quantity: 2 })
  })
  it('never offers more than the provider maximum (the same clamp as the publish draft)', () => {
    expect(planQuantitySync(snap({ product: { onHand: 80 }, provider: { quantityMax: 50 } }))).toEqual({ ok: true, action: 'set_quantity', quantity: 50 })
    expect(planQuantitySync(snap({ listing: { observedQuantity: 50 }, product: { onHand: 80 }, provider: { quantityMax: 50 } }))).toEqual({ ok: false, code: 'already_in_sync' })
    expect(planQuantitySync(snap({ product: { onHand: 5_000_000 }, provider: { quantityMax: null } }))).toEqual({ ok: true, action: 'set_quantity', quantity: QUANTITY_HARD_MAX })
  })
  it('zero on a provider whose minimum is above 0: the listing ends only when NOTHING is on hand; reserved-only is refused and stays visible', () => {
    const ledger = { quantityMin: 1, quantityMax: 50 }
    expect(planQuantitySync(snap({ product: { onHand: 0 }, provider: ledger }))).toEqual({ ok: true, action: 'end' })
    expect(planQuantitySync(snap({ product: { onHand: 2, reserved: 2 }, provider: ledger }))).toEqual({ ok: false, code: 'quantity_below_minimum' })
    expect(planQuantitySync(snap({ product: { onHand: 0 }, provider: { ...ledger, canEnd: false } }))).toEqual({ ok: false, code: 'quantity_below_minimum' })
  })
  it('a target above 0 but below the minimum is refused, never rounded up', () => {
    expect(planQuantitySync(snap({ product: { onHand: 2 }, provider: { quantityMin: 5 } }))).toEqual({ ok: false, code: 'quantity_below_minimum' })
    expect(planQuantitySync(snap({ listing: { observedQuantity: 9 }, product: { onHand: 5 }, provider: { quantityMin: 5 } }))).toEqual({ ok: true, action: 'set_quantity', quantity: 5 })
  })
  it('a provider without inventory update is refused; an unknown manifest is left to the worker', () => {
    expect(planQuantitySync(snap({ provider: { inventoryUpdate: false } }))).toEqual({ ok: false, code: 'operation_unsupported' })
    expect(planQuantitySync(snap({ provider: { known: false, inventoryUpdate: false } }))).toMatchObject({ ok: true })
  })
  it('is never blind: not active, unknown, drifted, ending or unreachable listings are refused with a fixed code', () => {
    expect(planQuantitySync(snap({ listing: { observedState: 'inactive' } }))).toEqual({ ok: false, code: 'not_active' })
    expect(planQuantitySync(snap({ listing: { observedState: 'sold' } }))).toEqual({ ok: false, code: 'not_active' })
    expect(planQuantitySync(snap({ listing: { externalListingId: null } }))).toEqual({ ok: false, code: 'not_active' })
    expect(planQuantitySync(snap({ listing: { desiredState: 'inactive' } }))).toEqual({ ok: false, code: 'not_active' })
    expect(planQuantitySync(snap({ listing: { observedState: 'unknown' } }))).toEqual({ ok: false, code: 'remote_state_unknown' })
    expect(planQuantitySync(snap({ listing: { observedState: 'draft' } }))).toEqual({ ok: false, code: 'remote_state_unknown' })
    expect(planQuantitySync(snap({ listing: { observedState: 'unknown', externalListingId: null } }))).toEqual({ ok: false, code: 'not_active' })
    expect(planQuantitySync(snap({ listing: { operationState: 'delisting' } }))).toEqual({ ok: false, code: 'not_active' })
    expect(planQuantitySync(snap({ listing: { drift: true } }))).toEqual({ ok: false, code: 'drift_unresolved' })
    expect(planQuantitySync(snap({ health: 'reauth_required' }))).toEqual({ ok: false, code: 'account_reauth_required' })
    expect(planQuantitySync(snap({ health: 'degraded' }))).toMatchObject({ ok: true })
  })
  it('every refusal code the plan can return is in the closed vocabulary', () => {
    for (const code of ['not_active', 'remote_state_unknown', 'drift_unresolved', 'account_reauth_required', 'operation_unsupported', 'quantity_below_minimum', 'already_in_sync']) {
      expect(QUANTITY_BLOCK_CODES).toContain(code)
    }
  })
})

describe('quantityIntentKey', () => {
  const base = { listingId: L1, quantity: 2, expectedRevision: 'r7', cycle: 0 }
  it('is stable for the same request and changes with the listing, quantity, revision and cycle', () => {
    expect(quantityIntentKey(base)).toBe(quantityIntentKey({ ...base }))
    const keys = new Set([base, { ...base, quantity: 1 }, { ...base, expectedRevision: 'r8' }, { ...base, cycle: 1 }, { ...base, expectedRevision: null }, { ...base, listingId: '22222222-2222-4222-8222-222222222222' }].map(quantityIntentKey))
    expect(keys.size).toBe(6)
  })
  it('names the type and fits the key and idempotency-key limits (printable ASCII, 255 at most)', () => {
    const key = quantityIntentKey({ ...base, expectedRevision: 'a revision with spaces and ünïcode and / slashes' })
    expect(key.startsWith(`op:v1:${QUANTITY_OPERATION_TYPE}:listing:${L1}:`)).toBe(true)
    expect(key).toMatch(/^[\x21-\x7e]{8,255}$/)
  })
  it('refuses a quantity or cycle out of range', () => {
    expect(() => quantityIntentKey({ ...base, quantity: -1 })).toThrow(RangeError)
    expect(() => quantityIntentKey({ ...base, quantity: 1.5 })).toThrow(RangeError)
    expect(() => quantityIntentKey({ ...base, quantity: QUANTITY_HARD_MAX + 1 })).toThrow(RangeError)
    expect(() => quantityIntentKey({ ...base, cycle: -1 })).toThrow(RangeError)
    expect(quantityIntentKey({ ...base, quantity: 0 })).toBeTruthy()
    expect(quantityIntentKey({ ...base, quantity: QUANTITY_HARD_MAX })).toBeTruthy()
  })
})

describe('quantityPriority', () => {
  it('a reduction or an unknown observed quantity is critical; an increase or no change is normal', () => {
    expect(quantityPriority(2, 5)).toBe('critical')
    expect(quantityPriority(0, 1)).toBe('critical')
    expect(quantityPriority(2, null)).toBe('critical')
    expect(quantityPriority(5, 2)).toBe('normal')
    expect(quantityPriority(3, 3)).toBe('normal')
  })
})

describe('settleQuantity', () => {
  const remote = { state: 'active', remoteRevision: 'r2', listingId: 'EXT-1', offerId: null, quantity: 2, url: null, publishedAt: null } as const
  const fail = (code: string, extra: { retryable?: boolean; outcomeUnknown?: boolean } = {}) => ({ kind: 'adapter_error', code, retryable: false, outcomeUnknown: false, ...extra }) as const
  it('success keeps the listing as it is', () => {
    expect(settleQuantity({ kind: 'success', remote }, false)).toEqual({ intentStatus: 'succeeded', code: null, next: 'none', drift: null, remoteGone: false })
  })
  it('a remote that is not active after the write is a failure with drift', () => {
    expect(settleQuantity({ kind: 'success', remote: { ...remote, state: 'inactive' } }, false)).toMatchObject({ intentStatus: 'failed', code: 'unexpected_remote_state', drift: true })
  })
  it('an unknown outcome is uncertain and reconciled first, whatever the attempt', () => {
    expect(settleQuantity(fail('timeout_after_write', { outcomeUnknown: true }), false)).toMatchObject({ intentStatus: 'uncertain', next: 'reconcile' })
    expect(settleQuantity(fail('internal', { outcomeUnknown: true }), true)).toMatchObject({ intentStatus: 'uncertain', next: 'reconcile' })
  })
  it('a stale revision is never overwritten: failed, re-read, no drift flag for a quantity', () => {
    expect(settleQuantity(fail('stale_revision'), false)).toEqual({ intentStatus: 'failed', code: 'stale_revision', next: 'read_remote', drift: null, remoteGone: false })
  })
  it('not_found means the remote listing is gone: failed, drift, gone', () => {
    expect(settleQuantity(fail('not_found'), false)).toMatchObject({ intentStatus: 'failed', code: 'not_found', drift: true, remoteGone: true })
  })
  it('rate limits and outages retry later and fail on the last attempt', () => {
    expect(settleQuantity(fail('rate_limited', { retryable: true }), false)).toMatchObject({ intentStatus: 'pending', next: 'retry_later' })
    expect(settleQuantity(fail('unavailable', { retryable: true }), false)).toMatchObject({ intentStatus: 'pending', next: 'retry_later' })
    expect(settleQuantity(fail('rate_limited', { retryable: true }), true)).toMatchObject({ intentStatus: 'failed', code: 'rate_limited', next: 'none' })
  })
  it('a refusal and every other error are standing failures with their code', () => {
    expect(settleQuantity({ kind: 'refused', code: 'operation_unsupported' }, false)).toMatchObject({ intentStatus: 'failed', code: 'operation_unsupported', drift: null })
    expect(settleQuantity(fail('validation_rejected'), false)).toMatchObject({ intentStatus: 'failed', code: 'validation_rejected', next: 'none' })
  })
})

describe('judgeUnknownQuantityWrite', () => {
  const remote = (over: Partial<{ state: 'active' | 'inactive'; remoteRevision: string; quantity: number | null }> = {}) => ({ state: 'active' as const, remoteRevision: 'r2', quantity: 2, ...over })
  it('applied: the remote already offers the target', () => {
    expect(judgeUnknownQuantityWrite(2, 'r1', remote())).toBe('applied')
  })
  it('not applied: same revision, another quantity', () => {
    expect(judgeUnknownQuantityWrite(2, 'r1', remote({ remoteRevision: 'r1', quantity: 5 }))).toBe('not_applied')
  })
  it('changed: the revision moved and the quantity is not the target', () => {
    expect(judgeUnknownQuantityWrite(2, 'r1', remote({ quantity: 5 }))).toBe('changed')
    expect(judgeUnknownQuantityWrite(2, null, remote({ quantity: 5, remoteRevision: 'r1' }))).toBe('changed')
  })
  it('gone: a listing that is not active any more takes the quantity out of the question, even when its quantity matches', () => {
    expect(judgeUnknownQuantityWrite(2, 'r1', remote({ state: 'inactive' }))).toBe('gone')
  })
  it('an unreported quantity (null) is never "applied"', () => {
    expect(judgeUnknownQuantityWrite(0, 'r1', remote({ quantity: null, remoteRevision: 'r1' }))).toBe('not_applied')
  })
})

describe('retry vocabulary', () => {
  it('transient codes are retryable, standing refusals are not', () => {
    for (const code of ['rate_limited', 'unavailable', 'stale_revision', 'remote_changed', 'adapter_unavailable', 'auth_expired', 'reconcile_failed']) expect(isRetryableQuantityCode(code)).toBe(true)
    for (const code of ['operation_unsupported', 'quantity_below_minimum', 'validation_rejected', 'not_found', null]) expect(isRetryableQuantityCode(code)).toBe(false)
    expect(MAX_STALE_GENERATIONS).toBe(3)
  })
})

describe('listing_withdrawn notification (task S03)', () => {
  const P1 = '22222222-2222-4222-8222-222222222222'
  const B1 = '33333333-3333-4333-8333-333333333333'
  it('keeps ids only and dedups per product and delist batch, whatever the case of the ids', () => {
    expect(parseNotificationParams('listing_withdrawn', { productId: P1, batchId: B1, buyer: 'x', email: 'a@b.test' })).toEqual({ productId: P1, batchId: B1 })
    expect(notificationDedupKey('listing_withdrawn', { productId: P1, batchId: B1 })).toBe(`listing_withdrawn:${P1}:${B1}`)
    expect(notificationDedupKey('listing_withdrawn', { productId: P1.toUpperCase(), batchId: B1.toUpperCase() })).toBe(`listing_withdrawn:${P1}:${B1}`)
    expect(notificationDedupKey('listing_withdrawn', { productId: P1, batchId: B1 })).not.toBe(notificationDedupKey('listing_withdrawn', { productId: P1, batchId: P1 }))
    expect(() => parseNotificationParams('listing_withdrawn', { productId: P1 })).toThrow(NotificationError)
    expect(() => parseNotificationParams('listing_withdrawn', { productId: P1, batchId: 'nope' })).toThrow(NotificationError)
    expect(() => parseNotificationParams('listing_withdrawn', { batchId: B1 })).toThrow(NotificationError)
  })
  it('renders the title and SKU escaped, the review link, and names no marketplace, buyer or order', () => {
    const text = renderNotification('listing_withdrawn', { productId: P1, batchId: B1 }, { title: 'Brass <candle> & co', sku: 'P-7', baseUrl: 'https://shop.example.test' }).text
    expect(text).toContain('<b>Brass &lt;candle&gt; &amp; co</b> (P-7)')
    expect(text).toContain('withdrawn')
    expect(text).toContain(`https://shop.example.test/products/${P1}`)
    expect(text).not.toContain(B1)
  })
})
