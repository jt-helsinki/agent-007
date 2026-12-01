// Sales screen rules (task S05), pure.
import { describe, expect, it } from 'vitest'
import {
  adjustmentRefusal, conflictStatusFor, CONFLICT_RESOLUTION_KINDS, grossItemMinor, isClientKey, isValidNote, manualOrderExternalId, netItem, planRestock, previewSaleStock, summariseFigure,
  type FinanceEntryFact,
} from '../src/index.ts'

const e = (entryType: string, amountMinor: bigint, over: Partial<FinanceEntryFact> = {}): FinanceEntryFact => ({ entryType, currency: 'EUR', amountMinor, completeness: 'complete', source: 'orders.poll', ...over })

describe('summariseFigure', () => {
  it('is unknown, never zero, when nothing is recorded (unless the caller says none means zero)', () => {
    expect(summariseFigure([], 'fee', 'EUR')).toEqual({ status: 'unknown', amountMinor: null, currency: 'EUR' })
    expect(summariseFigure([], 'refund', 'EUR', { noneMeansZero: true })).toEqual({ status: 'known', amountMinor: 0n, currency: 'EUR' })
  })
  it('sums one currency only and takes the weakest completeness', () => {
    expect(summariseFigure([e('fee', -100n), e('fee', -50n), e('fee', -999n, { currency: 'USD' }), e('refund', -1n)], 'fee', 'EUR')).toEqual({ status: 'known', amountMinor: -150n, currency: 'EUR' })
    expect(summariseFigure([e('fee', -100n), e('fee', -50n, { completeness: 'estimated' })], 'fee', 'EUR').status).toBe('estimated')
    expect(summariseFigure([e('fee', -100n), e('fee', 0n, { completeness: 'incomplete' })], 'fee', 'EUR')).toEqual({ status: 'incomplete', amountMinor: -100n, currency: 'EUR' })
  })
  it('a manual complete entry supersedes an imported incomplete placeholder, not a manual one', () => {
    const placeholder = e('refund', 0n, { completeness: 'incomplete' })
    expect(summariseFigure([placeholder, e('refund', -500n, { source: 'manual' })], 'refund', 'EUR')).toEqual({ status: 'known', amountMinor: -500n, currency: 'EUR' })
    expect(summariseFigure([placeholder], 'refund', 'EUR').status).toBe('incomplete')
    expect(summariseFigure([e('refund', 0n, { completeness: 'incomplete', source: 'manual' }), e('refund', -5n, { source: 'manual' })], 'refund', 'EUR').status).toBe('incomplete')
  })
})

describe('netItem', () => {
  const known = (m: bigint) => ({ status: 'known' as const, amountMinor: m, currency: 'EUR' })
  const unknown = { status: 'unknown' as const, amountMinor: null, currency: 'EUR' }
  it('adds gross, fees, refunds and adjustments only when fees and refunds are usable', () => {
    expect(netItem(1000n, 'EUR', known(-100n), known(-200n), known(50n))).toEqual({ status: 'known', amountMinor: 750n, currency: 'EUR' })
    expect(netItem(1000n, 'EUR', unknown, known(0n), unknown)).toEqual({ status: 'unknown', amountMinor: null, currency: 'EUR' })
    expect(netItem(1000n, 'EUR', known(0n), { status: 'incomplete', amountMinor: 0n, currency: 'EUR' }, unknown).status).toBe('unknown')
    expect(netItem(1000n, 'EUR', { ...known(-1n), status: 'estimated' }, known(0n), unknown).status).toBe('estimated')
    expect(grossItemMinor(1999n, 3)).toBe(5997n)
  })
})

describe('adjustmentRefusal', () => {
  it('refuses zero and a positive fee or refund, allows signed shipping and adjustments', () => {
    expect(adjustmentRefusal('fee', 0n)).toBe('zero_amount')
    expect(adjustmentRefusal('fee', 1n)).toBe('sign_not_allowed')
    expect(adjustmentRefusal('refund', 1n)).toBe('sign_not_allowed')
    expect(adjustmentRefusal('fee', -1n)).toBeNull()
    expect(adjustmentRefusal('shipping', 5n)).toBeNull()
    expect(adjustmentRefusal('shipping', -5n)).toBeNull()
    expect(adjustmentRefusal('adjustment', 7n)).toBeNull()
  })
})

describe('planRestock', () => {
  it('bounds the quantity by sold minus restocked', () => {
    expect(planRestock(3, 1, 2)).toEqual({ ok: true, maxQuantity: 2 })
    expect(planRestock(3, 1, 3)).toEqual({ ok: false, code: 'exceeds_restockable', maxQuantity: 2 })
    expect(planRestock(3, 1, 0)).toEqual({ ok: false, code: 'exceeds_restockable', maxQuantity: 2 })
    expect(planRestock(0, 0, 1)).toEqual({ ok: false, code: 'nothing_to_restock', maxQuantity: 0 })
    expect(planRestock(2, 2, 1)).toEqual({ ok: false, code: 'nothing_to_restock', maxQuantity: 0 })
  })
})

describe('previewSaleStock', () => {
  it('uses the ledger planner: complete, partial and no stock, reserved units protected', () => {
    expect(previewSaleStock({ onHand: 2, reserved: 0 }, 1)).toMatchObject({ outcome: 'committed', allocated: 1, unfulfilled: 0, after: { onHand: 1, reserved: 0 }, becomesSold: false })
    expect(previewSaleStock({ onHand: 1, reserved: 0 }, 1)).toMatchObject({ outcome: 'committed', becomesSold: true, effects: { exhausted: true } })
    expect(previewSaleStock({ onHand: 1, reserved: 0 }, 3)).toMatchObject({ outcome: 'partial_conflict', allocated: 1, unfulfilled: 2, after: { onHand: 0 } })
    expect(previewSaleStock({ onHand: 0, reserved: 0 }, 1)).toMatchObject({ outcome: 'conflict', allocated: 0, unfulfilled: 1, becomesSold: false })
    expect(previewSaleStock({ onHand: 3, reserved: 3 }, 1)).toMatchObject({ outcome: 'conflict', allocated: 0 })
    expect(previewSaleStock({ onHand: 3, reserved: 2 }, 2)).toMatchObject({ outcome: 'partial_conflict', allocated: 1, after: { onHand: 2, reserved: 2 } })
    expect(previewSaleStock({ onHand: 1, reserved: 0 }, 0)).toEqual({ outcome: 'invalid' })
  })
})

describe('keys, notes and resolution kinds', () => {
  it('validates client keys and notes', () => {
    expect(isClientKey('550e8400-e29b-41d4-a716-446655440000')).toBe(true)
    expect(isClientKey('short')).toBe(false)
    expect(isClientKey('has space in it ok')).toBe(false)
    expect(manualOrderExternalId('abcdefgh')).toBe('manual:abcdefgh')
    expect(isValidNote('ok then')).toBe(true)
    expect(isValidNote(' padded ')).toBe(false)
    expect(isValidNote('ab')).toBe(false)
    expect(isValidNote('x'.repeat(1001))).toBe(false)
    expect(isValidNote('bad\u0000note')).toBe(false)
  })
  it('maps ignored to dismissed and the rest to resolved', () => {
    expect(CONFLICT_RESOLUTION_KINDS.map(conflictStatusFor)).toEqual(['resolved', 'resolved', 'resolved', 'dismissed'])
  })
})
