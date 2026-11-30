// Inventory rules (docs/architecture.md section 6, requirements R16 to R20, N05). Pure and deterministic: no I/O, no clock, no
// randomness. The database layer (packages/db `applyInventoryMovement`) locks the product row, calls `planMovement` and writes
// the result; the same plan on the same state always gives the same answer.
//
// State: `on_hand` (physical units we hold, including reserved ones) and `reserved` (units promised to pending orders).
// available = on_hand - reserved. Invariants: 0 <= reserved <= on_hand, both integers within int32 (the column type).
// The ledger sum invariant: starting from zero, the sum of every movement's deltas equals the current state.
//
// Movements by reason (deltas):
//   initial_stock        on_hand +q
//   manual_adjustment    on_hand +/-delta                (reason note required; may not cut into reserved units)
//   reservation          reserved +q                     (only what is available is reserved; the rest is a shortfall)
//   reservation_release  reserved -q
//   sale                 from a reservation: on_hand -q, reserved -q   (the conversion; applied once per order line)
//                        direct:             on_hand -q               (only what is available; the rest is a shortfall)
//   cancellation         on_hand +q   only with explicit restock approval (R20); otherwise a typed conflict
//   return_restock       on_hand +q   only with explicit restock approval (R20)
//   correction           on_hand and reserved by explicit signed deltas (reason note required)

export const INT32_MAX = 2_147_483_647

export type InventoryState = { readonly onHand: number; readonly reserved: number }

type Common = { readonly idempotencyKey: string; readonly note?: string; readonly orderLineId?: string }

export type MovementRequest =
  | (Common & { readonly reason: 'initial_stock'; readonly quantity: number })
  | (Common & { readonly reason: 'manual_adjustment'; readonly delta: number; readonly note: string })
  | (Common & { readonly reason: 'reservation'; readonly quantity: number })
  | (Common & { readonly reason: 'reservation_release'; readonly quantity: number })
  | (Common & { readonly reason: 'sale'; readonly quantity: number; readonly orderLineId: string; readonly fromReservation: boolean })
  | (Common & { readonly reason: 'cancellation'; readonly quantity: number; readonly restockApproved: boolean })
  | (Common & { readonly reason: 'return_restock'; readonly quantity: number; readonly restockApproved: boolean })
  | (Common & { readonly reason: 'correction'; readonly onHandDelta: number; readonly reservedDelta: number; readonly note: string })

export type MovementReasonOf = MovementRequest['reason']

export type AppliedMovement = {
  readonly kind: 'applied'
  readonly reason: MovementReasonOf
  readonly onHandDelta: number
  readonly reservedDelta: number
  readonly idempotencyKey: string
  readonly note: string | null
  readonly orderLineId: string | null
  readonly before: InventoryState
  readonly after: InventoryState
}

export type ConflictCode = 'insufficient_stock' | 'insufficient_reservation' | 'restock_not_approved' | 'invariant_violation'

/**
 * The request could not be fully honoured. `allocated` is ALWAYS the number of units actually applied: the size of `partial`'s
 * delta, 0 when `partial` is null. Only a sale or reservation can be honoured in part (`partial` is then the movement for the
 * units that were available); everything else is all or nothing with `allocated` 0. `available` is the pool the check ran against
 * (on_hand - reserved for stock checks, the reserved units for `insufficient_reservation`) and is informational.
 * `shortfall` = requested - allocated is the quantity the caller keeps as an `order_conflicts` row (`requested_quantity`,
 * `allocated_quantity`, `unfulfilled_quantity`; allocated + unfulfilled = requested). Stock is never negative and never
 * over-reserved in any outcome.
 */
export type MovementConflict = {
  readonly kind: 'conflict'
  readonly code: ConflictCode
  readonly reason: MovementReasonOf
  readonly requested: number
  readonly allocated: number
  readonly available: number
  readonly shortfall: number
  readonly partial: AppliedMovement | null
}

export type InvalidCode = 'invalid_state' | 'invalid_quantity' | 'quantity_out_of_range' | 'missing_note' | 'missing_key' | 'missing_order_line'
export type MovementInvalid = { readonly kind: 'invalid'; readonly code: InvalidCode; readonly message: string }

export type MovementPlan = AppliedMovement | MovementConflict | MovementInvalid

const BLANK = /^[\s ]*$/
const isBlank = (s: unknown): boolean => typeof s !== 'string' || BLANK.test(s)
// Stryker disable next-line ConditionalExpression: Number.isSafeInteger is already false for every non-number
const isInt = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n)

export function isValidState(s: InventoryState): boolean {
  return isInt(s.onHand) && isInt(s.reserved) && s.reserved >= 0 && s.onHand >= s.reserved && s.onHand <= INT32_MAX
}

/** Units that can still be promised or sold: on_hand - reserved. Throws on an impossible state (a bug, not user input). */
export function available(onHand: number, reserved: number): number {
  if (!isValidState({ onHand, reserved })) throw new RangeError(`invalid inventory state on_hand=${onHand} reserved=${reserved}`)
  return onHand - reserved
}

const invalid = (code: InvalidCode, message: string): MovementInvalid => ({ kind: 'invalid', code, message })

function apply(state: InventoryState, request: MovementRequest, onHandDelta: number, reservedDelta: number): AppliedMovement | MovementInvalid {
  const after = { onHand: state.onHand + onHandDelta, reserved: state.reserved + reservedDelta }
  if (after.onHand > INT32_MAX) return invalid('quantity_out_of_range', 'on_hand would exceed the integer range of the column')
  // Stryker disable next-line ConditionalExpression,StringLiteral,CallExpression: defensive guard: every branch of planMovement checks its own bounds first, so it cannot fire
  if (!isValidState(after)) throw new Error('planMovement produced an impossible state; this is a bug') // guarded by every branch
  return {
    kind: 'applied',
    reason: request.reason,
    onHandDelta,
    reservedDelta,
    idempotencyKey: request.idempotencyKey,
    note: request.note ?? null,
    orderLineId: request.orderLineId ?? null,
    before: { onHand: state.onHand, reserved: state.reserved },
    after,
  }
}

function conflict(
  request: MovementRequest, code: ConflictCode, requested: number, available: number, partial: AppliedMovement | MovementInvalid | null,
): MovementConflict | MovementInvalid {
  // Stryker disable next-line ConditionalExpression,StringLiteral: partial comes from apply() with a reserved-only or on_hand-reducing delta, which can never exceed int32
  if (partial?.kind === 'invalid') return partial
  const allocated = partial ? Math.max(Math.abs(partial.onHandDelta), Math.abs(partial.reservedDelta)) : 0
  return { kind: 'conflict', code, reason: request.reason, requested, allocated, available, shortfall: requested - allocated, partial }
}

/**
 * Plans one stock movement against `state`. Returns an applied movement (signed deltas, reason, idempotency key, state before and
 * after), a typed conflict, or an invalid-request error; it never throws for bad input and never returns a plan that breaks an
 * invariant. Replays are the caller's job: the SAME idempotency key must be looked up in the ledger BEFORE planning, because a
 * replay must return the stored result, not plan against the already-changed state.
 */
export function planMovement(state: InventoryState, request: MovementRequest): MovementPlan {
  if (!isValidState(state)) return invalid('invalid_state', `impossible inventory state on_hand=${state.onHand} reserved=${state.reserved}`)
  if (isBlank(request.idempotencyKey)) return invalid('missing_key', 'every movement needs an idempotency key')
  const room = available(state.onHand, state.reserved)
  const quantity = (q: unknown): MovementInvalid | null => {
    if (!isInt(q) || q < 1) return invalid('invalid_quantity', 'quantity must be a positive integer')
    if (q > INT32_MAX) return invalid('quantity_out_of_range', 'quantity exceeds the integer range of the column')
    return null
  }

  switch (request.reason) {
    case 'initial_stock':
    case 'cancellation':
    case 'return_restock': {
      const bad = quantity(request.quantity)
      if (bad) return bad
      if (request.reason !== 'initial_stock' && request.restockApproved !== true) {
        // R20: stock restoration is explicit. Without approval nothing changes and the caller keeps the reason visible.
        return conflict(request, 'restock_not_approved', request.quantity, room, null)
      }
      return apply(state, request, request.quantity, 0)
    }
    case 'manual_adjustment': {
      if (isBlank(request.note)) return invalid('missing_note', 'a manual adjustment needs a reason note')
      if (!isInt(request.delta) || request.delta === 0) return invalid('invalid_quantity', 'delta must be a non-zero integer')
      if (Math.abs(request.delta) > INT32_MAX) return invalid('quantity_out_of_range', 'delta exceeds the integer range of the column')
      // Stryker disable next-line ConditionalExpression,EqualityOperator: the first test is redundant: a non-negative delta never satisfies -delta > room, and zero was refused earlier
      if (request.delta < 0 && -request.delta > room) {
        return conflict(request, 'insufficient_stock', -request.delta, room, null) // would cut into reserved units or go negative
      }
      return apply(state, request, request.delta, 0)
    }
    case 'reservation': {
      const bad = quantity(request.quantity)
      if (bad) return bad
      if (request.quantity <= room) return apply(state, request, 0, request.quantity)
      return conflict(request, 'insufficient_stock', request.quantity, room, room > 0 ? apply(state, request, 0, room) : null)
    }
    case 'reservation_release': {
      const bad = quantity(request.quantity)
      if (bad) return bad
      if (request.quantity > state.reserved) return conflict(request, 'insufficient_reservation', request.quantity, state.reserved, null)
      return apply(state, request, 0, -request.quantity)
    }
    case 'sale': {
      const bad = quantity(request.quantity)
      if (bad) return bad
      if (isBlank(request.orderLineId)) return invalid('missing_order_line', 'a sale movement needs its source order line')
      if (request.fromReservation) {
        // Reservation to sale conversion: consumes exactly the reserved units. Applied once per (order line, transition) by key.
        if (request.quantity > state.reserved) return conflict(request, 'insufficient_reservation', request.quantity, state.reserved, null)
        return apply(state, request, -request.quantity, -request.quantity)
      }
      if (request.quantity <= room) return apply(state, request, -request.quantity, 0)
      return conflict(request, 'insufficient_stock', request.quantity, room, room > 0 ? apply(state, request, -room, 0) : null)
    }
    case 'correction': {
      if (isBlank(request.note)) return invalid('missing_note', 'a correction needs a reason note')
      if (!isInt(request.onHandDelta) || !isInt(request.reservedDelta) || (request.onHandDelta === 0 && request.reservedDelta === 0)) {
        return invalid('invalid_quantity', 'a correction needs integer deltas and at least one must be non-zero')
      }
      if (Math.abs(request.onHandDelta) > INT32_MAX || Math.abs(request.reservedDelta) > INT32_MAX) {
        return invalid('quantity_out_of_range', 'delta exceeds the integer range of the column')
      }
      const after = { onHand: state.onHand + request.onHandDelta, reserved: state.reserved + request.reservedDelta }
      if (after.onHand > INT32_MAX) return invalid('quantity_out_of_range', 'on_hand would exceed the integer range of the column')
      if (!isValidState(after)) {
        return conflict(request, 'invariant_violation', Math.abs(request.onHandDelta) + Math.abs(request.reservedDelta), room, null)
      }
      return apply(state, request, request.onHandDelta, request.reservedDelta)
    }
    default: {
      const unreachable: never = request
      return invalid('invalid_quantity', `unknown movement reason ${JSON.stringify((unreachable as { reason?: unknown }).reason)}`)
    }
  }
}

/** The ledger-sum invariant: the state a ledger implies, from the movements' deltas alone (starting from zero). */
export function ledgerSum(movements: readonly { readonly onHandDelta: number; readonly reservedDelta: number }[]): { onHand: number; reserved: number } {
  let onHand = 0
  let reserved = 0
  for (const m of movements) {
    onHand += m.onHandDelta
    reserved += m.reservedDelta
  }
  return { onHand, reserved }
}

export const ledgerMatchesState = (state: InventoryState, movements: readonly { readonly onHandDelta: number; readonly reservedDelta: number }[]): boolean => {
  const sum = ledgerSum(movements)
  return sum.onHand === state.onHand && sum.reserved === state.reserved
}

/** The deltas a request asks for IF fully honoured (a conflict may honour only part of a sale or reservation). */
export function requestedDeltas(request: MovementRequest): { readonly onHandDelta: number; readonly reservedDelta: number } {
  switch (request.reason) {
    case 'initial_stock':
    case 'cancellation':
    case 'return_restock':
      return { onHandDelta: request.quantity, reservedDelta: 0 }
    case 'manual_adjustment':
      return { onHandDelta: request.delta, reservedDelta: 0 }
    case 'reservation':
      return { onHandDelta: 0, reservedDelta: request.quantity }
    case 'reservation_release':
      return { onHandDelta: 0, reservedDelta: -request.quantity }
    case 'sale':
      return request.fromReservation ? { onHandDelta: -request.quantity, reservedDelta: -request.quantity } : { onHandDelta: -request.quantity, reservedDelta: 0 }
    case 'correction':
      return { onHandDelta: request.onHandDelta, reservedDelta: request.reservedDelta }
  }
}

/** Only these may be honoured in part (allocate what is available, keep the shortfall). Everything else is all or nothing. */
export const isPartiallyAllocatable = (request: MovementRequest): boolean =>
  request.reason === 'reservation' || (request.reason === 'sale' && !request.fromReservation)

/**
 * Is `stored` (a ledger row found by idempotency key) what `request` would have produced? Used on replay to tell a genuine retry
 * from a client that reused a key for a different request. Must match: the reason, the order line (both absent counts as equal),
 * the incoming event when the caller passes one, and the deltas. All-or-nothing reasons must match exactly. A partially
 * allocatable request (reservation, direct sale) may have been honoured in part, so a stored row with FEWER units in the same
 * direction matches: asking again for the same or a LARGER quantity is treated as a replay. That is deliberate and means the line
 * quantity must be immutable per key (S02 owns that: the key is per order line and transition, and a line's quantity does not
 * change). Asking for a SMALLER quantity than stored, or a different reason, line, event, product or direction, is key reuse.
 */
export function movementMatchesRequest(
  request: MovementRequest,
  stored: {
    readonly reason: string
    readonly onHandDelta: number
    readonly reservedDelta: number
    readonly orderLineId?: string | null
    readonly incomingEventId?: string | null
  },
  context: { readonly incomingEventId?: string } = {},
): boolean {
  if (stored.reason !== request.reason) return false
  if ((request.orderLineId ?? null) !== (stored.orderLineId ?? null)) return false
  if (context.incomingEventId !== undefined && context.incomingEventId !== (stored.incomingEventId ?? null)) return false
  const want = requestedDeltas(request)
  if (!isPartiallyAllocatable(request)) return stored.onHandDelta === want.onHandDelta && stored.reservedDelta === want.reservedDelta
  // Stryker disable next-line ConditionalExpression: for asked === 0 the sign test also demands got === 0, so the special case gives the same answer
  const within = (got: number, asked: number) => (asked === 0 ? got === 0 : Math.sign(got) === Math.sign(asked) && Math.abs(got) <= Math.abs(asked))
  return within(stored.onHandDelta, want.onHandDelta) && within(stored.reservedDelta, want.reservedDelta)
}
