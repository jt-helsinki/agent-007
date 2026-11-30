// Mutation-testing additions (task C10): inventory validation messages, int32 boundaries, restock/ledger helpers and replay matching.
import { describe, expect, it } from 'vitest'
import {
  INT32_MAX, available, isPartiallyAllocatable, ledgerMatchesState, movementMatchesRequest, planMovement, requestedDeltas, type InventoryState, type MovementRequest,
} from '../src/index.ts'

const S = (onHand: number, reserved = 0): InventoryState => ({ onHand, reserved })
const K = 'key-1'
const invalid = (state: InventoryState, request: unknown) => planMovement(state, request as MovementRequest)

describe('invalid requests: code and message', () => {
  it('names an impossible state and a missing key', () => {
    expect(planMovement(S(1, 2), { reason: 'initial_stock', quantity: 1, idempotencyKey: K })).toEqual({
      kind: 'invalid', code: 'invalid_state', message: 'impossible inventory state on_hand=1 reserved=2',
    })
    expect(() => available(1, 2)).toThrow('invalid inventory state on_hand=1 reserved=2')
    expect(planMovement(S(1), { reason: 'initial_stock', quantity: 1, idempotencyKey: ' ' })).toEqual({
      kind: 'invalid', code: 'missing_key', message: 'every movement needs an idempotency key',
    })
  })
  it('every quantity-based reason refuses 0, negatives, fractions and NaN, and values above int32', () => {
    const requests: ((q: number) => MovementRequest)[] = [
      (quantity) => ({ reason: 'initial_stock', quantity, idempotencyKey: K }),
      (quantity) => ({ reason: 'cancellation', quantity, restockApproved: true, idempotencyKey: K }),
      (quantity) => ({ reason: 'return_restock', quantity, restockApproved: true, idempotencyKey: K }),
      (quantity) => ({ reason: 'reservation', quantity, idempotencyKey: K }),
      (quantity) => ({ reason: 'reservation_release', quantity, idempotencyKey: K }),
      (quantity) => ({ reason: 'sale', quantity, orderLineId: 'L1', fromReservation: false, idempotencyKey: K }),
      (quantity) => ({ reason: 'sale', quantity, orderLineId: 'L1', fromReservation: true, idempotencyKey: K }),
    ]
    for (const make of requests) {
      for (const q of [0, -1, 1.5, Number.NaN]) {
        expect(planMovement(S(5, 5), make(q))).toEqual({ kind: 'invalid', code: 'invalid_quantity', message: 'quantity must be a positive integer' })
      }
      expect(planMovement(S(5, 5), make(INT32_MAX + 1))).toEqual({
        kind: 'invalid', code: 'quantity_out_of_range', message: 'quantity exceeds the integer range of the column',
      })
    }
  })
  it('a string quantity is not a number', () => {
    expect(invalid(S(0), { reason: 'initial_stock', quantity: '3', idempotencyKey: K })).toMatchObject({ kind: 'invalid', code: 'invalid_quantity' })
  })
  it('a sale needs an order line (after the quantity is checked)', () => {
    expect(invalid(S(5), { reason: 'sale', quantity: 1, fromReservation: false, idempotencyKey: K })).toEqual({
      kind: 'invalid', code: 'missing_order_line', message: 'a sale movement needs its source order line',
    })
    expect(invalid(S(5), { reason: 'sale', quantity: 0, orderLineId: ' ', fromReservation: false, idempotencyKey: K })).toMatchObject({ code: 'invalid_quantity' })
  })
  it('a manual adjustment needs a note and a non-zero integer delta within int32', () => {
    expect(invalid(S(5), { reason: 'manual_adjustment', delta: 1, note: ' ', idempotencyKey: K })).toEqual({
      kind: 'invalid', code: 'missing_note', message: 'a manual adjustment needs a reason note',
    })
    for (const delta of [0, 1.5, Number.NaN, '2']) {
      expect(invalid(S(5), { reason: 'manual_adjustment', delta, note: 'n', idempotencyKey: K })).toEqual({
        kind: 'invalid', code: 'invalid_quantity', message: 'delta must be a non-zero integer',
      })
    }
    for (const delta of [INT32_MAX + 1, -(INT32_MAX + 1)]) {
      expect(invalid(S(5), { reason: 'manual_adjustment', delta, note: 'n', idempotencyKey: K })).toEqual({
        kind: 'invalid', code: 'quantity_out_of_range', message: 'delta exceeds the integer range of the column',
      })
    }
  })
  it('a correction needs a note, integer deltas with one non-zero, within int32', () => {
    const base = { reason: 'correction', note: 'n', idempotencyKey: K }
    expect(invalid(S(5), { ...base, note: '', onHandDelta: 1, reservedDelta: 0 })).toEqual({ kind: 'invalid', code: 'missing_note', message: 'a correction needs a reason note' })
    const message = 'a correction needs integer deltas and at least one must be non-zero'
    for (const [onHandDelta, reservedDelta] of [[0, 0], [1.5, 0], [0, 1.5], [Number.NaN, 1], [1, Number.NaN], ['1', 0], [0, '1']]) {
      expect(invalid(S(5), { ...base, onHandDelta, reservedDelta })).toEqual({ kind: 'invalid', code: 'invalid_quantity', message })
    }
    for (const [onHandDelta, reservedDelta] of [[INT32_MAX + 1, 0], [-(INT32_MAX + 1), 0], [0, INT32_MAX + 1], [0, -(INT32_MAX + 1)]]) {
      expect(invalid(S(INT32_MAX, 5), { ...base, onHandDelta, reservedDelta })).toEqual({
        kind: 'invalid', code: 'quantity_out_of_range', message: 'delta exceeds the integer range of the column',
      })
    }
    // Both deltas exactly at the limit are fine.
    expect(invalid(S(0), { ...base, onHandDelta: INT32_MAX, reservedDelta: INT32_MAX })).toMatchObject({ kind: 'applied', after: S(INT32_MAX, INT32_MAX) })
    expect(invalid(S(INT32_MAX, INT32_MAX), { ...base, onHandDelta: -INT32_MAX, reservedDelta: -INT32_MAX })).toMatchObject({ kind: 'applied', after: S(0, 0) })
    expect(invalid(S(0), { ...base, onHandDelta: 0, reservedDelta: 0 })).toMatchObject({ code: 'invalid_quantity' })
    expect(invalid(S(3), { ...base, onHandDelta: 0, reservedDelta: 2 })).toMatchObject({ kind: 'applied', after: S(3, 2) })
    expect(invalid(S(3), { ...base, onHandDelta: 2, reservedDelta: 0 })).toMatchObject({ kind: 'applied', after: S(5, 0) })
  })
  it('an unknown reason is invalid and says which', () => {
    expect(invalid(S(1), { reason: 'bogus', idempotencyKey: K })).toEqual({ kind: 'invalid', code: 'invalid_quantity', message: 'unknown movement reason "bogus"' })
  })
})

describe('on_hand never leaves int32', () => {
  const message = 'on_hand would exceed the integer range of the column'
  it('stock additions stop exactly above INT32_MAX', () => {
    expect(planMovement(S(INT32_MAX - 1), { reason: 'initial_stock', quantity: 1, idempotencyKey: K })).toMatchObject({ kind: 'applied', after: S(INT32_MAX) })
    expect(planMovement(S(INT32_MAX), { reason: 'initial_stock', quantity: 1, idempotencyKey: K })).toEqual({ kind: 'invalid', code: 'quantity_out_of_range', message })
    expect(planMovement(S(INT32_MAX), { reason: 'return_restock', quantity: 1, restockApproved: true, idempotencyKey: K })).toMatchObject({ code: 'quantity_out_of_range' })
    expect(planMovement(S(0), { reason: 'initial_stock', quantity: INT32_MAX, idempotencyKey: K })).toMatchObject({ kind: 'applied', after: S(INT32_MAX) })
  })
  it('manual adjustments at the limit', () => {
    expect(planMovement(S(0), { reason: 'manual_adjustment', delta: INT32_MAX, note: 'n', idempotencyKey: K })).toMatchObject({ kind: 'applied', after: S(INT32_MAX) })
    expect(planMovement(S(INT32_MAX), { reason: 'manual_adjustment', delta: -INT32_MAX, note: 'n', idempotencyKey: K })).toMatchObject({ kind: 'applied', after: S(0) })
    expect(planMovement(S(INT32_MAX), { reason: 'manual_adjustment', delta: 1, note: 'n', idempotencyKey: K })).toEqual({ kind: 'invalid', code: 'quantity_out_of_range', message })
  })
  it('corrections that overflow on_hand', () => {
    const base = { reason: 'correction', note: 'n', idempotencyKey: K, reservedDelta: 0 } as const
    expect(planMovement(S(INT32_MAX - 1), { ...base, onHandDelta: 1 })).toMatchObject({ kind: 'applied', after: S(INT32_MAX) })
    expect(planMovement(S(INT32_MAX - 1), { ...base, onHandDelta: 2 })).toEqual({ kind: 'invalid', code: 'quantity_out_of_range', message })
  })
})

describe('applied movements carry the note and order line', () => {
  it('keeps a given note and order line, otherwise null', () => {
    expect(planMovement(S(5), { reason: 'sale', quantity: 1, orderLineId: 'L1', fromReservation: false, note: 'why', idempotencyKey: K })).toMatchObject({
      note: 'why', orderLineId: 'L1', before: S(5), after: S(4),
    })
    expect(planMovement(S(5), { reason: 'initial_stock', quantity: 1, idempotencyKey: K })).toMatchObject({ note: null, orderLineId: null })
  })
})

describe('manual adjustment cannot cut into reserved units', () => {
  it('a negative delta up to the available units is applied, one more is a conflict', () => {
    expect(planMovement(S(5, 2), { reason: 'manual_adjustment', delta: -3, note: 'n', idempotencyKey: K })).toMatchObject({ kind: 'applied', after: S(2, 2) })
    expect(planMovement(S(5, 2), { reason: 'manual_adjustment', delta: -4, note: 'n', idempotencyKey: K })).toMatchObject({
      kind: 'conflict', code: 'insufficient_stock', requested: 4, allocated: 0, available: 3, shortfall: 4, partial: null,
    })
    expect(planMovement(S(5, 5), { reason: 'manual_adjustment', delta: 3, note: 'n', idempotencyKey: K })).toMatchObject({ kind: 'applied', after: S(8, 5) })
  })
})

describe('correction that breaks an invariant', () => {
  it('is an invariant_violation conflict carrying the size of the request', () => {
    expect(planMovement(S(3, 1), { reason: 'correction', onHandDelta: -3, reservedDelta: 0, note: 'n', idempotencyKey: K })).toMatchObject({
      kind: 'conflict', code: 'invariant_violation', requested: 3, allocated: 0, available: 2, shortfall: 3, partial: null,
    })
  })
})

describe('requestedDeltas', () => {
  it.each<[MovementRequest, { onHandDelta: number; reservedDelta: number }]>([
    [{ reason: 'initial_stock', quantity: 4, idempotencyKey: K }, { onHandDelta: 4, reservedDelta: 0 }],
    [{ reason: 'cancellation', quantity: 4, restockApproved: false, idempotencyKey: K }, { onHandDelta: 4, reservedDelta: 0 }],
    [{ reason: 'return_restock', quantity: 4, restockApproved: true, idempotencyKey: K }, { onHandDelta: 4, reservedDelta: 0 }],
    [{ reason: 'manual_adjustment', delta: -2, note: 'n', idempotencyKey: K }, { onHandDelta: -2, reservedDelta: 0 }],
    [{ reason: 'reservation', quantity: 4, idempotencyKey: K }, { onHandDelta: 0, reservedDelta: 4 }],
    [{ reason: 'reservation_release', quantity: 4, idempotencyKey: K }, { onHandDelta: 0, reservedDelta: -4 }],
    [{ reason: 'sale', quantity: 4, orderLineId: 'L', fromReservation: true, idempotencyKey: K }, { onHandDelta: -4, reservedDelta: -4 }],
    [{ reason: 'sale', quantity: 4, orderLineId: 'L', fromReservation: false, idempotencyKey: K }, { onHandDelta: -4, reservedDelta: 0 }],
    [{ reason: 'correction', onHandDelta: -1, reservedDelta: 2, note: 'n', idempotencyKey: K }, { onHandDelta: -1, reservedDelta: 2 }],
  ])('%j', (request, expected) => expect(requestedDeltas(request)).toEqual(expected))
})

describe('isPartiallyAllocatable', () => {
  it('is true only for a reservation and a direct sale', () => {
    expect(isPartiallyAllocatable({ reason: 'reservation', quantity: 1, idempotencyKey: K })).toBe(true)
    expect(isPartiallyAllocatable({ reason: 'sale', quantity: 1, orderLineId: 'L', fromReservation: false, idempotencyKey: K })).toBe(true)
    expect(isPartiallyAllocatable({ reason: 'sale', quantity: 1, orderLineId: 'L', fromReservation: true, idempotencyKey: K })).toBe(false)
    expect(isPartiallyAllocatable({ reason: 'initial_stock', quantity: 1, idempotencyKey: K })).toBe(false)
    expect(isPartiallyAllocatable({ reason: 'reservation_release', quantity: 1, idempotencyKey: K })).toBe(false)
  })
})

describe('ledgerMatchesState', () => {
  const ledger = [{ onHandDelta: 5, reservedDelta: 2 }, { onHandDelta: -1, reservedDelta: 0 }]
  it('needs BOTH counters to match', () => {
    expect(ledgerMatchesState(S(4, 2), ledger)).toBe(true)
    expect(ledgerMatchesState(S(4, 1), ledger)).toBe(false)
    expect(ledgerMatchesState(S(5, 2), ledger)).toBe(false)
    expect(ledgerMatchesState(S(0, 0), [])).toBe(true)
  })
})

describe('movementMatchesRequest', () => {
  const reservation: MovementRequest = { reason: 'reservation', quantity: 5, idempotencyKey: K }
  const directSale: MovementRequest = { reason: 'sale', quantity: 5, orderLineId: 'L', fromReservation: false, idempotencyKey: K }
  const stored = (over: Record<string, unknown>) => ({ reason: 'reservation', onHandDelta: 0, reservedDelta: 5, orderLineId: null, ...over })
  it('all-or-nothing reasons need both deltas to match exactly', () => {
    const request: MovementRequest = { reason: 'correction', onHandDelta: 2, reservedDelta: 1, note: 'n', idempotencyKey: K }
    const row = (onHandDelta: number, reservedDelta: number) => ({ reason: 'correction', onHandDelta, reservedDelta })
    expect(movementMatchesRequest(request, row(2, 1))).toBe(true)
    expect(movementMatchesRequest(request, row(2, 0))).toBe(false)
    expect(movementMatchesRequest(request, row(0, 1))).toBe(false)
    const release: MovementRequest = { reason: 'reservation_release', quantity: 2, idempotencyKey: K }
    expect(movementMatchesRequest(release, { reason: 'reservation_release', onHandDelta: 0, reservedDelta: -2 })).toBe(true)
    expect(movementMatchesRequest(release, { reason: 'reservation_release', onHandDelta: 0, reservedDelta: -1 })).toBe(false)
  })
  it('a reservation honoured in part matches the same or a larger request only', () => {
    expect(movementMatchesRequest(reservation, stored({}))).toBe(true)
    expect(movementMatchesRequest(reservation, stored({ reservedDelta: 3 }))).toBe(true)
    expect(movementMatchesRequest(reservation, stored({ reservedDelta: 6 }))).toBe(false)
    expect(movementMatchesRequest(reservation, stored({ reservedDelta: -3 }))).toBe(false)
    expect(movementMatchesRequest(reservation, stored({ reservedDelta: 0 }))).toBe(false)
    expect(movementMatchesRequest(reservation, stored({ onHandDelta: 1 }))).toBe(false)
    expect(movementMatchesRequest(reservation, stored({ reason: 'sale' }))).toBe(false)
  })
  it('a direct sale honoured in part matches the same direction only', () => {
    const sale = (onHandDelta: number, reservedDelta = 0) => ({ reason: 'sale', onHandDelta, reservedDelta, orderLineId: 'L' })
    expect(movementMatchesRequest(directSale, sale(-5))).toBe(true)
    expect(movementMatchesRequest(directSale, sale(-2))).toBe(true)
    expect(movementMatchesRequest(directSale, sale(-6))).toBe(false)
    expect(movementMatchesRequest(directSale, sale(2))).toBe(false)
    expect(movementMatchesRequest(directSale, sale(-2, -2))).toBe(false)
    expect(movementMatchesRequest(directSale, { ...sale(-5), orderLineId: 'other' })).toBe(false)
  })
  it('compares the order line (absent equals absent) and the incoming event when given', () => {
    expect(movementMatchesRequest(reservation, stored({ orderLineId: 'L' }))).toBe(false)
    expect(movementMatchesRequest(reservation, stored({ incomingEventId: 'e1' }), { incomingEventId: 'e1' })).toBe(true)
    expect(movementMatchesRequest(reservation, stored({ incomingEventId: 'e1' }), { incomingEventId: 'e2' })).toBe(false)
    expect(movementMatchesRequest(reservation, stored({}), { incomingEventId: 'e2' })).toBe(false)
    expect(movementMatchesRequest(reservation, stored({ incomingEventId: 'e1' }))).toBe(true)
  })
})
