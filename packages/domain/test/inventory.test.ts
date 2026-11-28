import { describe, expect, it } from 'vitest'
import {
  INT32_MAX, available, isPartiallyAllocatable, isValidState, ledgerMatchesState, ledgerSum, movementMatchesRequest, planMovement, requestedDeltas, type AppliedMovement, type InventoryState, type MovementPlan,
  type MovementRequest,
} from '../src/index.ts'
import { rng } from '../src/testing.ts'

const S = (onHand: number, reserved = 0): InventoryState => ({ onHand, reserved })
const key = (n: number | string) => `k-${n}`
const applied = (p: MovementPlan): AppliedMovement => {
  expect(p.kind, JSON.stringify(p)).toBe('applied')
  return p as AppliedMovement
}

describe('available', () => {
  it('is on_hand minus reserved and refuses impossible states', () => {
    expect(available(5, 2)).toBe(3)
    expect(available(0, 0)).toBe(0)
    expect(() => available(1, 2)).toThrow(RangeError)
    expect(() => available(-1, 0)).toThrow(RangeError)
    expect(() => available(1.5, 0)).toThrow(RangeError)
  })
})

describe('planMovement: outcomes by reason', () => {
  it('initial stock', () => {
    expect(applied(planMovement(S(0), { reason: 'initial_stock', quantity: 3, idempotencyKey: key(1) }))).toMatchObject({
      onHandDelta: 3, reservedDelta: 0, reason: 'initial_stock', idempotencyKey: key(1), after: S(3),
    })
  })
  it('manual adjustment needs a reason note, up or down, and cannot cut into reserved units', () => {
    expect(planMovement(S(5), { reason: 'manual_adjustment', delta: 2, note: '', idempotencyKey: key(1) })).toMatchObject({ kind: 'invalid', code: 'missing_note' })
    expect(planMovement(S(5), { reason: 'manual_adjustment', delta: 2, note: '  \t', idempotencyKey: key(1) })).toMatchObject({ kind: 'invalid', code: 'missing_note' })
    expect(applied(planMovement(S(5), { reason: 'manual_adjustment', delta: -5, note: 'broken', idempotencyKey: key(1) })).after).toEqual(S(0))
    expect(applied(planMovement(S(5, 2), { reason: 'manual_adjustment', delta: -3, note: 'lost', idempotencyKey: key(1) })).after).toEqual(S(2, 2))
    expect(planMovement(S(5, 2), { reason: 'manual_adjustment', delta: -4, note: 'lost', idempotencyKey: key(1) })).toMatchObject({
      kind: 'conflict', code: 'insufficient_stock', requested: 4, allocated: 0, available: 3, shortfall: 4, partial: null,
    })
    expect(planMovement(S(5), { reason: 'manual_adjustment', delta: 0, note: 'x', idempotencyKey: key(1) })).toMatchObject({ kind: 'invalid' })
  })
  it('reservation reserves only what is available and records the shortfall', () => {
    expect(applied(planMovement(S(5, 1), { reason: 'reservation', quantity: 4, idempotencyKey: key(1) }))).toMatchObject({ reservedDelta: 4, onHandDelta: 0, after: S(5, 5) })
    const plan = planMovement(S(5, 3), { reason: 'reservation', quantity: 4, idempotencyKey: key(1) })
    expect(plan).toMatchObject({ kind: 'conflict', code: 'insufficient_stock', requested: 4, allocated: 2, available: 2, shortfall: 2 })
    expect((plan as { partial: AppliedMovement }).partial).toMatchObject({ reservedDelta: 2, after: S(5, 5) })
    expect(planMovement(S(5, 5), { reason: 'reservation', quantity: 1, idempotencyKey: key(1) })).toMatchObject({ kind: 'conflict', allocated: 0, available: 0, shortfall: 1, partial: null })
  })
  it('reservation release', () => {
    expect(applied(planMovement(S(5, 3), { reason: 'reservation_release', quantity: 3, idempotencyKey: key(1) })).after).toEqual(S(5, 0))
    expect(planMovement(S(5, 2), { reason: 'reservation_release', quantity: 3, idempotencyKey: key(1) })).toMatchObject({ kind: 'conflict', code: 'insufficient_reservation', partial: null })
  })
  it('sale from a reservation converts it (on_hand and reserved both drop); without enough reservation it is a conflict', () => {
    const plan = applied(planMovement(S(5, 2), { reason: 'sale', quantity: 2, orderLineId: 'L1', fromReservation: true, idempotencyKey: key(1) }))
    expect(plan).toMatchObject({ onHandDelta: -2, reservedDelta: -2, after: S(3, 0), orderLineId: 'L1' })
    expect(planMovement(S(5, 1), { reason: 'sale', quantity: 2, orderLineId: 'L1', fromReservation: true, idempotencyKey: key(1) })).toMatchObject({
      kind: 'conflict', code: 'insufficient_reservation',
    })
  })
  it('direct sale takes only available units, never reserved ones', () => {
    expect(applied(planMovement(S(5, 3), { reason: 'sale', quantity: 2, orderLineId: 'L1', fromReservation: false, idempotencyKey: key(1) })).after).toEqual(S(3, 3))
    const plan = planMovement(S(5, 3), { reason: 'sale', quantity: 4, orderLineId: 'L1', fromReservation: false, idempotencyKey: key(1) })
    expect(plan).toMatchObject({ kind: 'conflict', code: 'insufficient_stock', requested: 4, allocated: 2, shortfall: 2 })
    expect((plan as { partial: AppliedMovement }).partial.after).toEqual(S(3, 3))
  })
  it('a sale needs its order line', () => {
    expect(planMovement(S(5), { reason: 'sale', quantity: 1, orderLineId: '', fromReservation: false, idempotencyKey: key(1) })).toMatchObject({ kind: 'invalid', code: 'missing_order_line' })
  })
  it('cancellation and return restock restore stock only when explicitly approved (R20)', () => {
    for (const reason of ['cancellation', 'return_restock'] as const) {
      expect(planMovement(S(0), { reason, quantity: 1, restockApproved: false, idempotencyKey: key(1) })).toMatchObject({
        kind: 'conflict', code: 'restock_not_approved', partial: null,
      })
      expect(applied(planMovement(S(0), { reason, quantity: 2, restockApproved: true, idempotencyKey: key(1) })).after).toEqual(S(2))
      expect(planMovement(S(0), { reason, quantity: 1, restockApproved: 'yes' as unknown as boolean, idempotencyKey: key(1) })).toMatchObject({ kind: 'conflict' })
    }
  })
  it('correction needs a note and may not break an invariant', () => {
    expect(planMovement(S(5, 2), { reason: 'correction', onHandDelta: -1, reservedDelta: 0, note: '', idempotencyKey: key(1) })).toMatchObject({ code: 'missing_note' })
    expect(applied(planMovement(S(5, 2), { reason: 'correction', onHandDelta: -1, reservedDelta: -1, note: 'recount', idempotencyKey: key(1) })).after).toEqual(S(4, 1))
    expect(planMovement(S(5, 2), { reason: 'correction', onHandDelta: -4, reservedDelta: 0, note: 'recount', idempotencyKey: key(1) })).toMatchObject({ kind: 'conflict', code: 'invariant_violation' })
    expect(planMovement(S(5, 2), { reason: 'correction', onHandDelta: 0, reservedDelta: 0, note: 'x', idempotencyKey: key(1) })).toMatchObject({ kind: 'invalid' })
  })
})

describe('planMovement: invalid requests are typed errors, never throws and never plans', () => {
  it('rejects bad quantities, keys, states and range overflow', () => {
    const base = { idempotencyKey: key(1) }
    for (const q of [0, -1, 1.5, NaN, Infinity, '2' as unknown as number]) {
      expect(planMovement(S(5), { reason: 'reservation', quantity: q, ...base }), String(q)).toMatchObject({ kind: 'invalid', code: 'invalid_quantity' })
    }
    expect(planMovement(S(5), { reason: 'reservation', quantity: INT32_MAX + 1, ...base })).toMatchObject({ code: 'quantity_out_of_range' })
    expect(planMovement(S(INT32_MAX), { reason: 'initial_stock', quantity: 1, ...base })).toMatchObject({ code: 'quantity_out_of_range' })
    expect(planMovement(S(5), { reason: 'initial_stock', quantity: 1, idempotencyKey: '  ' })).toMatchObject({ code: 'missing_key' })
    expect(planMovement(S(5), { reason: 'initial_stock', quantity: 1, idempotencyKey: undefined as unknown as string })).toMatchObject({ code: 'missing_key' })
    for (const state of [S(-1), S(1, 2), S(1, -1), S(1.5), S(INT32_MAX + 1)]) {
      expect(planMovement(state, { reason: 'initial_stock', quantity: 1, ...base })).toMatchObject({ kind: 'invalid', code: 'invalid_state' })
    }
    expect(planMovement(S(5), { reason: 'bogus' } as unknown as MovementRequest)).toMatchObject({ kind: 'invalid' })
  })
  it('does not mutate its input and is deterministic', () => {
    const state = Object.freeze(S(5, 1))
    const request = Object.freeze({ reason: 'sale', quantity: 2, orderLineId: 'L', fromReservation: false, idempotencyKey: key(1) } as const)
    expect(planMovement(state, request)).toEqual(planMovement(state, request))
  })
})

describe('R19: concurrent purchase shape (two commitments on stock of one)', () => {
  it('one is applied, the other is a conflict with nothing allocated, nobody is negative', () => {
    let state = S(1)
    const first = planMovement(state, { reason: 'sale', quantity: 1, orderLineId: 'etsy-line', fromReservation: false, idempotencyKey: key('etsy') })
    state = applied(first).after
    const second = planMovement(state, { reason: 'sale', quantity: 1, orderLineId: 'ebay-line', fromReservation: false, idempotencyKey: key('ebay') })
    expect(second).toMatchObject({ kind: 'conflict', code: 'insufficient_stock', requested: 1, allocated: 0, shortfall: 1, partial: null })
    expect(state).toEqual(S(0))
  })
  it('a partial sale allocates what exists and keeps the remainder as a conflict (3 asked, 2 on hand)', () => {
    const plan = planMovement(S(2), { reason: 'sale', quantity: 3, orderLineId: 'L', fromReservation: false, idempotencyKey: key(1) })
    expect(plan).toMatchObject({ kind: 'conflict', requested: 3, allocated: 2, available: 2, shortfall: 1 })
    expect((plan as { partial: AppliedMovement }).partial.after).toEqual(S(0))
  })
})

describe('property: random sequences keep every invariant and the ledger sum', () => {
  it('never goes negative, never reserves more than on hand, and on_hand equals the ledger sum', () => {
    for (let seed = 1; seed <= 60; seed++) {
      const r = rng(seed)
      let state = S(r.int(0, 6), 0)
      const ledger: { onHandDelta: number; reservedDelta: number }[] = [{ onHandDelta: state.onHand, reservedDelta: 0 }]
      for (let step = 0; step < 150; step++) {
        const q = r.int(1, 4)
        const k = key(`${seed}-${step}`)
        const requests: MovementRequest[] = [
          { reason: 'initial_stock', quantity: q, idempotencyKey: k },
          { reason: 'manual_adjustment', delta: r.int(-4, 4) || 1, note: 'n', idempotencyKey: k },
          { reason: 'reservation', quantity: q, idempotencyKey: k },
          { reason: 'reservation_release', quantity: q, idempotencyKey: k },
          { reason: 'sale', quantity: q, orderLineId: 'L', fromReservation: true, idempotencyKey: k },
          { reason: 'sale', quantity: q, orderLineId: 'L', fromReservation: false, idempotencyKey: k },
          { reason: 'cancellation', quantity: q, restockApproved: r.next() < 0.5, idempotencyKey: k },
          { reason: 'return_restock', quantity: q, restockApproved: true, idempotencyKey: k },
          { reason: 'correction', onHandDelta: r.int(-3, 3), reservedDelta: r.int(-3, 3), note: 'n', idempotencyKey: k },
        ]
        const plan = planMovement(state, r.pick(requests))
        const taken = plan.kind === 'applied' ? plan : plan.kind === 'conflict' ? plan.partial : null
        if (plan.kind === 'conflict') expect(plan.allocated + plan.shortfall).toBe(plan.requested)
        if (taken) {
          expect(taken.before).toEqual(state)
          ledger.push({ onHandDelta: taken.onHandDelta, reservedDelta: taken.reservedDelta })
          state = taken.after
        }
        expect(isValidState(state), `seed ${seed} step ${step}`).toBe(true)
        expect(state.onHand).toBeGreaterThanOrEqual(0)
        expect(state.reserved).toBeLessThanOrEqual(state.onHand)
        expect(ledgerMatchesState(state, ledger), `ledger sum, seed ${seed} step ${step}`).toBe(true)
      }
      expect(ledgerSum(ledger)).toEqual(state)
    }
  })
})

describe('replay matching (idempotency key reuse)', () => {
  const sale = { reason: 'sale', quantity: 3, orderLineId: 'L', fromReservation: false, idempotencyKey: 'k' } as const
  const stored = (over: Partial<{ reason: string; onHandDelta: number; reservedDelta: number; orderLineId: string | null; incomingEventId: string | null }> = {}) => ({
    reason: 'sale', onHandDelta: -3, reservedDelta: 0, orderLineId: 'L', ...over,
  })
  it('accepts the full result of the same request', () => {
    expect(requestedDeltas(sale)).toEqual({ onHandDelta: -3, reservedDelta: 0 })
    expect(movementMatchesRequest(sale, stored())).toBe(true)
  })
  it('PINNED: a partial sale stored with fewer units matches a request for the same or a LARGER quantity (the line quantity must be immutable per key; S02 owns that)', () => {
    expect(movementMatchesRequest(sale, stored({ onHandDelta: -1 }))).toBe(true) // asked 3, got 1
    expect(movementMatchesRequest({ ...sale, quantity: 9 }, stored({ onHandDelta: -3 }))).toBe(true) // stored 3 <= asked 9: looks like a partial replay
    expect(movementMatchesRequest({ ...sale, quantity: 2 }, stored({ onHandDelta: -3 }))).toBe(false) // asked fewer than stored: key reuse
  })
  it('a different reason, line, direction or conversion is key reuse', () => {
    expect(movementMatchesRequest(sale, stored({ onHandDelta: -4 }))).toBe(false)
    expect(movementMatchesRequest(sale, stored({ onHandDelta: 1 }))).toBe(false) // other direction
    expect(movementMatchesRequest(sale, stored({ reason: 'reservation' }))).toBe(false)
    expect(movementMatchesRequest(sale, stored({ orderLineId: 'OTHER' }))).toBe(false)
    expect(movementMatchesRequest(sale, stored({ orderLineId: null }))).toBe(false)
    expect(movementMatchesRequest({ reason: 'initial_stock', quantity: 1, idempotencyKey: 'k' }, { reason: 'initial_stock', onHandDelta: 1, reservedDelta: 0, orderLineId: 'L' })).toBe(false)
  })
  it('compares the incoming event when the caller passes one, and ignores it otherwise', () => {
    expect(movementMatchesRequest(sale, stored({ incomingEventId: 'E1' }), { incomingEventId: 'E1' })).toBe(true)
    expect(movementMatchesRequest(sale, stored({ incomingEventId: 'E1' }), { incomingEventId: 'E2' })).toBe(false)
    expect(movementMatchesRequest(sale, stored({ incomingEventId: null }), { incomingEventId: 'E2' })).toBe(false)
    expect(movementMatchesRequest(sale, stored({ incomingEventId: 'E1' }))).toBe(true)
  })
  it('a reservation conversion is all or nothing', () => {
    const conversion = { ...sale, fromReservation: true } as const
    expect(movementMatchesRequest(conversion, stored({ onHandDelta: -3, reservedDelta: -3 }))).toBe(true)
    expect(movementMatchesRequest(conversion, stored({ onHandDelta: -2, reservedDelta: -2 }))).toBe(false)
    expect(isPartiallyAllocatable(conversion)).toBe(false)
  })
})

describe('conflict results: allocated is what was applied, and the shape fits order_conflicts', () => {
  const magnitude = (m: AppliedMovement | null) => (m ? Math.max(Math.abs(m.onHandDelta), Math.abs(m.reservedDelta)) : 0)
  const fitsOrderConflicts = (c: { requested: number; allocated: number; shortfall: number }) =>
    c.requested > 0 && c.allocated >= 0 && c.shortfall > 0 && c.allocated + c.shortfall === c.requested

  it('holds for EVERY conflict path (named cases)', () => {
    const cases: [string, InventoryState, MovementRequest][] = [
      ['partial reservation', S(5, 3), { reason: 'reservation', quantity: 4, idempotencyKey: 'k' }],
      ['reservation, nothing available', S(5, 5), { reason: 'reservation', quantity: 1, idempotencyKey: 'k' }],
      ['partial direct sale', S(5, 3), { reason: 'sale', quantity: 4, orderLineId: 'L', fromReservation: false, idempotencyKey: 'k' }],
      ['direct sale, nothing available', S(0), { reason: 'sale', quantity: 1, orderLineId: 'L', fromReservation: false, idempotencyKey: 'k' }],
      ['conversion without enough reserved', S(5, 1), { reason: 'sale', quantity: 2, orderLineId: 'L', fromReservation: true, idempotencyKey: 'k' }],
      ['release more than reserved', S(5, 2), { reason: 'reservation_release', quantity: 3, idempotencyKey: 'k' }],
      ['adjustment into reserved units', S(5, 2), { reason: 'manual_adjustment', delta: -4, note: 'n', idempotencyKey: 'k' }],
      ['cancellation not approved', S(5, 2), { reason: 'cancellation', quantity: 1, restockApproved: false, idempotencyKey: 'k' }],
      ['return not approved', S(5, 2), { reason: 'return_restock', quantity: 1, restockApproved: false, idempotencyKey: 'k' }],
      ['correction breaking an invariant', S(5, 2), { reason: 'correction', onHandDelta: -4, reservedDelta: 0, note: 'n', idempotencyKey: 'k' }],
    ]
    for (const [name, state, request] of cases) {
      const plan = planMovement(state, request)
      expect(plan.kind, name).toBe('conflict')
      if (plan.kind !== 'conflict') continue
      expect(plan.allocated, `${name}: allocated is the applied units`).toBe(magnitude(plan.partial))
      expect(fitsOrderConflicts(plan), name).toBe(true)
    }
  })

  it('holds for random states and requests, and a partial never exceeds what was available (seeded)', () => {
    const r = rng(2026)
    for (let i = 0; i < 4000; i++) {
      const onHand = r.int(0, 8)
      const state = S(onHand, r.int(0, onHand))
      const q = r.int(1, 10)
      const requests: MovementRequest[] = [
        { reason: 'reservation', quantity: q, idempotencyKey: 'k' },
        { reason: 'reservation_release', quantity: q, idempotencyKey: 'k' },
        { reason: 'sale', quantity: q, orderLineId: 'L', fromReservation: r.next() < 0.5, idempotencyKey: 'k' },
        { reason: 'manual_adjustment', delta: r.int(-8, 8) || 1, note: 'n', idempotencyKey: 'k' },
        { reason: 'cancellation', quantity: q, restockApproved: r.next() < 0.5, idempotencyKey: 'k' },
        { reason: 'correction', onHandDelta: r.int(-6, 6), reservedDelta: r.int(-6, 6), note: 'n', idempotencyKey: 'k' },
      ]
      const request = r.pick(requests)
      const plan = planMovement(state, request)
      const label = `seed 2026 iteration ${i} ${JSON.stringify({ state, request })}`
      if (plan.kind !== 'conflict') continue
      expect(plan.allocated, label).toBe(magnitude(plan.partial))
      expect(fitsOrderConflicts(plan), label).toBe(true)
      if (plan.partial) expect(plan.allocated, label).toBeLessThanOrEqual(state.onHand - state.reserved)
    }
  })
})

describe('A19: units on hand are not sold out', () => {
  it('a direct sale leaving on_hand 3 with all 3 reserved applies, with available 0', () => {
    const plan = applied(planMovement(S(4, 3), { reason: 'sale', quantity: 1, orderLineId: 'L', fromReservation: false, idempotencyKey: 'k' }))
    expect(plan.after).toEqual(S(3, 3))
    expect(available(plan.after.onHand, plan.after.reserved)).toBe(0)
  })
})
