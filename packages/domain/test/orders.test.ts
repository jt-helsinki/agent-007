// Order ingestion rules (task S01), pure: status ordering, the sale gate, finance entries, event keys and the poll cursor state.
import { describe, expect, it } from 'vitest'
import {
  CANCELLATION_STATES, DEFAULT_OVERLAP_SECONDS, EMPTY_CURSOR_STATE, FULFILMENT_STATES, PAYMENT_STATES, POLL_LEASE_MS, claimHeld, financeEntriesFor, laterInstant, mergeOrderFacts, orderEventKey,
  orderEventPayload, ordersCommitStock, parseCursorState, pollIntervalSeconds, scanStart, serializeCursorState, type IngestOrder, type OrderFacts, type OrdersCursorState,
} from '../src/index.ts'

const T0 = Date.parse('2026-03-01T10:00:00.000Z')
const facts = (over: Partial<OrderFacts> = {}): OrderFacts => ({ payment: 'pending', cancellation: 'none', fulfilment: 'unfulfilled', updatedAtMs: T0, paidAtMs: null, ...over })
const order = (over: Partial<IngestOrder> = {}): IngestOrder => ({
  externalOrderId: 'O-1', payment: 'paid', cancellation: 'none', fulfilment: 'unfulfilled', placedAt: '2026-03-01T10:00:00.000Z', paidAt: '2026-03-01T10:01:00.000Z', updatedAt: '2026-03-01T10:01:00.000Z',
  total: { minor: '2500', currency: 'EUR' }, buyer: { ref: 'buyer_x' },
  lines: [{ externalLineId: 'L-1', externalListingId: 'EXT-1', sku: 'S-1', title: 'Secret brass lamp', quantity: 2, unitPrice: { minor: '1000', currency: 'EUR' } }, { externalLineId: 'L-2', externalListingId: null, sku: null, title: 'Other', quantity: 1, unitPrice: { minor: '500', currency: 'EUR' } }],
  ...over,
})

describe('mergeOrderFacts: forward only', () => {
  it('first sight takes the incoming facts', () => {
    const incoming = facts({ payment: 'paid' })
    expect(mergeOrderFacts(null, incoming)).toEqual({ next: incoming, stale: false, changed: true })
  })
  it('an older version is ignored as a whole', () => {
    const stored = facts({ payment: 'paid', updatedAtMs: T0 + 1000 })
    const r = mergeOrderFacts(stored, facts({ payment: 'refunded', cancellation: 'cancelled', updatedAtMs: T0 }))
    expect(r).toEqual({ next: stored, stale: true, changed: false })
  })
  it('a cancellation that arrives before the payment is never undone by it', () => {
    const afterCancel = mergeOrderFacts(null, facts({ cancellation: 'cancelled', updatedAtMs: T0 + 2000 })).next
    const r = mergeOrderFacts(afterCancel, facts({ payment: 'paid', cancellation: 'none', updatedAtMs: T0 + 3000, paidAtMs: T0 + 2500 }))
    expect(r.next).toMatchObject({ payment: 'paid', cancellation: 'cancelled' })
    expect(ordersCommitStock(r.next)).toBe(false)
  })
  it('a refund after fulfilment keeps the fulfilment; a stale shipped event does not move a delivered order back', () => {
    const delivered = facts({ payment: 'paid', fulfilment: 'delivered', updatedAtMs: T0 + 5000, paidAtMs: T0 })
    expect(mergeOrderFacts(delivered, facts({ payment: 'refunded', fulfilment: 'delivered', updatedAtMs: T0 + 6000 })).next).toMatchObject({ payment: 'refunded', fulfilment: 'delivered' })
    // equal timestamp, lower rank: merged, not applied backwards
    expect(mergeOrderFacts(delivered, facts({ payment: 'pending', fulfilment: 'shipped', updatedAtMs: T0 + 5000 })).next).toMatchObject({ payment: 'paid', fulfilment: 'delivered' })
  })
  it('every dimension only moves to a higher rank, whatever the order of delivery', () => {
    for (const [states, key] of [[PAYMENT_STATES, 'payment'], [CANCELLATION_STATES, 'cancellation'], [FULFILMENT_STATES, 'fulfilment']] as const) {
      for (const a of states) {
        for (const b of states) {
          const ab = mergeOrderFacts(facts({ [key]: a } as Partial<OrderFacts>), facts({ [key]: b } as Partial<OrderFacts>)).next[key]
          const ba = mergeOrderFacts(facts({ [key]: b } as Partial<OrderFacts>), facts({ [key]: a } as Partial<OrderFacts>)).next[key]
          expect(ab).toBe(ba) // commutative: the same result in either order
          expect([a, b]).toContain(ab)
        }
      }
    }
  })
  it('a failed payment after a paid one is ignored; a payment after a failure wins', () => {
    expect(mergeOrderFacts(facts({ payment: 'paid' }), facts({ payment: 'failed' })).next.payment).toBe('paid')
    expect(mergeOrderFacts(facts({ payment: 'failed' }), facts({ payment: 'paid' })).next.payment).toBe('paid')
  })
  it('paidAt is set once, the modification instant only grows, and an identical repeat changes nothing', () => {
    const stored = facts({ payment: 'paid', paidAtMs: T0, updatedAtMs: T0 + 10 })
    const r = mergeOrderFacts(stored, facts({ payment: 'paid', paidAtMs: T0 + 999, updatedAtMs: T0 + 10 }))
    expect(r.next.paidAtMs).toBe(T0)
    expect(r.changed).toBe(false)
    expect(mergeOrderFacts(facts({ updatedAtMs: null }), facts({ updatedAtMs: T0 })).next.updatedAtMs).toBe(T0)
  })
})

describe('ordersCommitStock', () => {
  it('only a paid or partially refunded order that is not cancelled takes stock', () => {
    expect(ordersCommitStock({ payment: 'paid', cancellation: 'none' })).toBe(true)
    expect(ordersCommitStock({ payment: 'paid', cancellation: 'requested' })).toBe(true)
    expect(ordersCommitStock({ payment: 'partially_refunded', cancellation: 'none' })).toBe(true)
    expect(ordersCommitStock({ payment: 'pending', cancellation: 'none' })).toBe(false)
    expect(ordersCommitStock({ payment: 'failed', cancellation: 'none' })).toBe(false)
    expect(ordersCommitStock({ payment: 'refunded', cancellation: 'none' })).toBe(false)
    expect(ordersCommitStock({ payment: 'paid', cancellation: 'cancelled' })).toBe(false)
  })
})

describe('event key and payload', () => {
  it('the key is per VERSION of an order', () => {
    expect(orderEventKey(order())).toBe(orderEventKey(order()))
    expect(orderEventKey(order())).not.toBe(orderEventKey(order({ updatedAt: '2026-03-01T10:05:00.000Z' })))
    expect(orderEventKey(order())).toMatch(/^evt:v1:order:O-1:/)
  })
  it('the payload holds ids, statuses and amounts but no title, buyer reference or country', () => {
    const text = JSON.stringify(orderEventPayload(order()))
    expect(text).not.toContain('Secret brass lamp')
    expect(text).not.toContain('buyer_x')
    expect(text).toContain('"externalLineId":"L-1"')
    expect(text).toContain('"minor":"2500"')
  })
})

describe('financeEntriesFor', () => {
  const paid = { payment: 'paid' as const, paidAtMs: T0, updatedAtMs: T0 + 1 }
  it('revenue per line (unit price times quantity) for a paid order, none for a pending one', () => {
    const e = financeEntriesFor(order(), paid)
    expect(e.map((x) => [x.entryType, x.amountMinor, x.sourceRef, x.externalLineId])).toEqual([['revenue', 2000n, 'rev:O-1:L-1', 'L-1'], ['revenue', 500n, 'rev:O-1:L-2', 'L-2']])
    expect(financeEntriesFor(order({ payment: 'pending', paidAt: null }), { payment: 'pending', paidAtMs: null, updatedAtMs: T0 })).toEqual([])
  })
  it('a full refund is minus the total; a partial one is a zero entry marked incomplete', () => {
    const full = financeEntriesFor(order(), { ...paid, payment: 'refunded' }).filter((x) => x.entryType === 'refund')
    expect(full).toEqual([expect.objectContaining({ amountMinor: -2500n, completeness: 'complete', sourceRef: 'refund:O-1:full', externalLineId: null })])
    const partial = financeEntriesFor(order(), { ...paid, payment: 'partially_refunded' }).filter((x) => x.entryType === 'refund')
    expect(partial).toEqual([expect.objectContaining({ amountMinor: 0n, completeness: 'incomplete', sourceRef: 'refund:O-1:partial' })])
  })
  it('amounts are exact beyond double precision', () => {
    const big = order({ lines: [{ externalLineId: 'L', externalListingId: null, sku: null, title: 't', quantity: 3, unitPrice: { minor: '3074457345618258602', currency: 'EUR' } }] })
    expect(financeEntriesFor(big, paid)[0]!.amountMinor).toBe(9223372036854775806n)
  })
})

describe('poll cursor state', () => {
  const state: OrdersCursorState = { watermark: '2026-03-01T10:00:00.000Z', scan: { since: '2026-03-01T09:50:00.000Z', cursor: 'c1|abc', max: '2026-03-01T10:00:00.000Z' }, claim: { token: 'tok', at: '2026-03-01T10:02:00.000Z' } }
  it('round trips and treats anything malformed as empty (a re-scan, never a skip)', () => {
    expect(parseCursorState(serializeCursorState(state))).toEqual(state)
    for (const bad of [null, undefined, '', 'nope', '{}', '{"v":2}', '[]', '"x"']) expect(parseCursorState(bad)).toEqual(EMPTY_CURSOR_STATE)
    expect(parseCursorState('{"v":1,"watermark":"not a date"}').watermark).toBeNull()
    expect(parseCursorState('{"v":1,"scan":{"since":"x"}}').scan).toBeNull()
    expect(parseCursorState('{"v":1,"claim":{"token":"","at":"2026-03-01T10:02:00.000Z"}}').claim).toBeNull()
  })
  it('a new scan starts the overlap before the watermark, else before the connection time, else at the beginning', () => {
    expect(scanStart({ watermark: '2026-03-01T10:00:00.000Z', connectedAt: null, overlapSeconds: 600 })).toBe('2026-03-01T09:50:00.000Z')
    expect(scanStart({ watermark: null, connectedAt: new Date('2026-03-01T08:00:00.000Z'), overlapSeconds: 60 })).toBe('2026-03-01T07:59:00.000Z')
    expect(scanStart({ watermark: null, connectedAt: null, overlapSeconds: 600 })).toBeNull()
    expect(scanStart({ watermark: '2026-03-01T10:00:00.000Z', connectedAt: null, overlapSeconds: -5 })).toBe('2026-03-01T10:00:00.000Z')
    expect(DEFAULT_OVERLAP_SECONDS).toBeGreaterThan(0)
  })
  it('laterInstant, claimHeld and the interval setting', () => {
    expect(laterInstant(null, null)).toBeNull()
    expect(laterInstant('2026-03-01T10:00:00.000Z', null)).toBe('2026-03-01T10:00:00.000Z')
    expect(laterInstant('2026-03-01T10:00:00.000Z', '2026-03-01T11:00:00.000Z')).toBe('2026-03-01T11:00:00.000Z')
    const at = '2026-03-01T10:00:00.000Z'
    expect(claimHeld({ token: 't', at }, Date.parse(at) + POLL_LEASE_MS - 1)).toBe(true)
    expect(claimHeld({ token: 't', at }, Date.parse(at) + POLL_LEASE_MS)).toBe(false)
    expect(claimHeld(null, 0)).toBe(false)
    expect(pollIntervalSeconds(undefined)).toBe(120)
    expect(pollIntervalSeconds({ intervalSeconds: 45 })).toBe(45)
    for (const bad of [{ intervalSeconds: 5 }, { intervalSeconds: 99999 }, { intervalSeconds: 60.5 }, { intervalSeconds: '60' }, 7, null]) expect(pollIntervalSeconds(bad)).toBe(120)
  })
})
