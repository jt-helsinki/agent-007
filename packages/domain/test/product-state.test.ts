import { describe, expect, it } from 'vitest'
import { PRODUCT_EVENT_TYPES, PRODUCT_STATUSES, PRODUCT_TRANSITIONS, nextProductStatus, type ProductEvent, type ProductStatus } from '../src/index.ts'

// Every event shape worth testing, including the boundary values of its payload.
const EVENTS: { name: string; event: ProductEvent }[] = [
  { name: 'listing_confirmed_active', event: { type: 'listing_confirmed_active' } },
  { name: 'all_inactive, stock available', event: { type: 'all_listings_confirmed_inactive', stockAvailable: true } },
  { name: 'all_inactive, no stock', event: { type: 'all_listings_confirmed_inactive', stockAvailable: false } },
  { name: 'sale exhausts stock', event: { type: 'sale_committed', onHandAfter: 0 } },
  // A19: units still on hand (3 here, even if all 3 are reserved so that available is 0) are NOT sold out.
  { name: 'sale leaves stock', event: { type: 'sale_committed', onHandAfter: 3 } },
  { name: 'restock verified with stock', event: { type: 'restock_approved', remoteStateVerified: true, availableAfter: 3 } },
  { name: 'restock not verified', event: { type: 'restock_approved', remoteStateVerified: false, availableAfter: 3 } },
  { name: 'restock verified without stock', event: { type: 'restock_approved', remoteStateVerified: true, availableAfter: 0 } },
  { name: 'remote state unknown', event: { type: 'remote_state_unknown' } },
]

type Expected = { status: ProductStatus; flags?: Partial<{ criticalExposure: boolean; uncertain: boolean; waitingForStock: boolean }> } | { error: string }

// The complete table: 3 statuses x 9 events. Anything not listed in PRODUCT_TRANSITIONS must keep the status or be an error.
const EXPECTED: Record<ProductStatus, Record<string, Expected>> = {
  UNLISTED: {
    'listing_confirmed_active': { status: 'LISTED' },
    'all_inactive, stock available': { status: 'UNLISTED' },
    'all_inactive, no stock': { status: 'UNLISTED' },
    'sale exhausts stock': { status: 'SOLD' },
    'sale leaves stock': { status: 'UNLISTED' },
    'restock verified with stock': { error: 'illegal_transition' },
    'restock not verified': { error: 'illegal_transition' },
    'restock verified without stock': { error: 'illegal_transition' },
    'remote state unknown': { status: 'UNLISTED', flags: { uncertain: true } },
  },
  LISTED: {
    'listing_confirmed_active': { status: 'LISTED' },
    'all_inactive, stock available': { status: 'UNLISTED' },
    'all_inactive, no stock': { status: 'LISTED', flags: { waitingForStock: true } },
    'sale exhausts stock': { status: 'SOLD' },
    'sale leaves stock': { status: 'LISTED' },
    'restock verified with stock': { error: 'illegal_transition' },
    'restock not verified': { error: 'illegal_transition' },
    'restock verified without stock': { error: 'illegal_transition' },
    'remote state unknown': { status: 'LISTED', flags: { uncertain: true } },
  },
  SOLD: {
    'listing_confirmed_active': { status: 'SOLD', flags: { criticalExposure: true } },
    'all_inactive, stock available': { status: 'SOLD' },
    'all_inactive, no stock': { status: 'SOLD' },
    'sale exhausts stock': { status: 'SOLD' },
    'sale leaves stock': { status: 'SOLD' },
    'restock verified with stock': { status: 'UNLISTED' },
    'restock not verified': { error: 'remote_state_not_verified' },
    'restock verified without stock': { error: 'no_stock_to_restore' },
    'remote state unknown': { status: 'SOLD', flags: { uncertain: true } },
  },
}

describe('product status machine: exhaustive table', () => {
  for (const status of PRODUCT_STATUSES) {
    for (const { name, event } of EVENTS) {
      it(`${status} + ${name}`, () => {
        const expected = EXPECTED[status][name]
        if (!expected) throw new Error('the table must cover every pair')
        const result = nextProductStatus(status, event)
        if ('error' in expected) {
          expect(result.ok).toBe(false)
          if (!result.ok) expect(result.error).toMatchObject({ code: expected.error, from: status, event: event.type })
        } else {
          expect(result.ok).toBe(true)
          if (result.ok) {
            expect(result.status).toBe(expected.status)
            expect(result.changed).toBe(expected.status !== status)
            expect(result.flags).toEqual({ criticalExposure: false, uncertain: false, waitingForStock: false, ...expected.flags })
          }
        }
      })
    }
  }

  it('covers every event type', () => {
    expect(new Set(EVENTS.map((e) => e.event.type))).toEqual(new Set(PRODUCT_EVENT_TYPES))
  })

  it('only ever changes status along a documented transition', () => {
    for (const status of PRODUCT_STATUSES) {
      for (const { event } of EVENTS) {
        const result = nextProductStatus(status, event)
        if (result.ok && result.changed) {
          expect(PRODUCT_TRANSITIONS.some((t) => t.from === status && t.to === result.status && t.event === event.type)).toBe(true)
        }
      }
    }
    // and every documented transition is reachable
    for (const t of PRODUCT_TRANSITIONS) {
      const reachable = EVENTS.some(({ event }) => {
        const r = nextProductStatus(t.from, event)
        return event.type === t.event && r.ok && r.changed && r.status === t.to
      })
      expect(reachable, `${t.from} -> ${t.to} via ${t.event}`).toBe(true)
    }
  })

  it('never produces UNLISTED from an unknown remote state', () => {
    for (const status of PRODUCT_STATUSES) {
      const r = nextProductStatus(status, { type: 'remote_state_unknown' })
      expect(r).toMatchObject({ ok: true, status, changed: false })
    }
  })

  it('SOLD only follows a committed sale that exhausted available stock (reservations never make SOLD)', () => {
    for (const status of PRODUCT_STATUSES) {
      for (const { event } of EVENTS) {
        const r = nextProductStatus(status, event)
        if (status !== 'SOLD' && r.ok && r.status === 'SOLD') expect(event).toEqual({ type: 'sale_committed', onHandAfter: 0 })
      }
    }
  })

  it('stays SOLD with critical exposure when a listing is confirmed active', () => {
    expect(nextProductStatus('SOLD', { type: 'listing_confirmed_active' })).toMatchObject({ ok: true, status: 'SOLD', flags: { criticalExposure: true } })
  })

  it('refuses malformed events with a typed error instead of guessing', () => {
    const bad: ProductEvent[] = [
      { type: 'sale_committed', onHandAfter: -1 },
      { type: 'sale_committed', onHandAfter: 1.5 },
      { type: 'sale_committed', onHandAfter: NaN },
      { type: 'sale_committed', onHandAfter: Number.MAX_SAFE_INTEGER + 1 },
      { type: 'restock_approved', remoteStateVerified: true, availableAfter: Number.MAX_SAFE_INTEGER + 1 },
      { type: 'restock_approved', remoteStateVerified: true, availableAfter: -2 },
      { type: 'all_listings_confirmed_inactive', stockAvailable: undefined as unknown as boolean },
      { type: 'restock_approved', remoteStateVerified: undefined as unknown as boolean, availableAfter: 1 },
    ]
    for (const status of PRODUCT_STATUSES) {
      for (const event of bad) expect(nextProductStatus(status, event), `${status} ${JSON.stringify(event)}`).toMatchObject({ ok: false, error: { code: 'invalid_event' } })
    }
  })

  it('is pure: the same input gives the same output and nothing is mutated', () => {
    const event: ProductEvent = { type: 'sale_committed', onHandAfter: 0 }
    const frozen = Object.freeze({ ...event })
    expect(nextProductStatus('LISTED', frozen)).toEqual(nextProductStatus('LISTED', frozen))
  })

  it('payload boundaries: 0 sells out, 1 and large safe integers do not, MAX_SAFE_INTEGER is accepted', () => {
    expect(nextProductStatus('LISTED', { type: 'sale_committed', onHandAfter: 0 })).toMatchObject({ ok: true, status: 'SOLD' })
    for (const onHandAfter of [1, 1000, Number.MAX_SAFE_INTEGER]) {
      expect(nextProductStatus('LISTED', { type: 'sale_committed', onHandAfter }), String(onHandAfter)).toMatchObject({ ok: true, status: 'LISTED', changed: false })
    }
    for (const availableAfter of [1, Number.MAX_SAFE_INTEGER]) {
      expect(nextProductStatus('SOLD', { type: 'restock_approved', remoteStateVerified: true, availableAfter }), String(availableAfter)).toMatchObject({ ok: true, status: 'UNLISTED' })
    }
  })

  it('A19: a sale that leaves units on hand never makes SOLD, whatever is reserved', () => {
    // on_hand 3, reserved 3, available 0 after the sale: the caller reports onHandAfter 3
    for (const from of ['UNLISTED', 'LISTED'] as const) {
      expect(nextProductStatus(from, { type: 'sale_committed', onHandAfter: 3 })).toMatchObject({ ok: true, status: from, changed: false })
    }
  })
})
