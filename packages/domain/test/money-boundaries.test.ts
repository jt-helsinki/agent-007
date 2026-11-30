// Mutation-testing additions (task C10): exact money error codes and messages, comparison helpers, allocation ties and rounding.
import { describe, expect, it } from 'vitest'
import {
  addMoney, allocateMoney, compareMoney, divideRounded, formatMoney, isNegativeMoney, isZeroMoney, money, moneyEquals, moneyFromJSON, moneyGreaterThan, moneyLessThan,
  MoneyError, multiplyMoney, negateMoney, parseMoney, percentOf, splitMoney, subtractMoney, INT64_MAX, INT64_MIN, assertCurrency, isCurrency, sumMoney,
} from '../src/index.ts'

const eur = (minor: bigint) => money(minor, 'EUR')
const err = (fn: () => unknown): { code: string; message: string; name: string } => {
  try {
    fn()
  } catch (e) {
    expect(e).toBeInstanceOf(MoneyError)
    const { code, message, name } = e as MoneyError
    return { code, message, name }
  }
  throw new Error('expected a MoneyError')
}

describe('error messages', () => {
  it('construction and currency', () => {
    expect(err(() => money(1 as never, 'EUR'))).toEqual({ code: 'invalid_format', message: 'minor units must be a bigint', name: 'MoneyError' })
    expect(err(() => money(1n, 'XXX'))).toEqual({ code: 'unknown_currency', message: 'unknown or unsupported currency "XXX"', name: 'MoneyError' })
    expect(err(() => assertCurrency(5))).toMatchObject({ code: 'unknown_currency', message: 'unknown or unsupported currency 5' })
    expect(isCurrency('EUR')).toBe(true)
    expect(isCurrency('toString')).toBe(false)
    expect(isCurrency(5)).toBe(false)
    expect(isCurrency({ toString: () => 'EUR' })).toBe(false)
    expect(err(() => money(INT64_MAX + 1n, 'EUR'))).toMatchObject({ code: 'overflow', message: `amount is outside the signed 64-bit range of the database bigint column (${INT64_MAX + 1n})` })
    expect(err(() => money(INT64_MIN - 1n, 'EUR')).code).toBe('overflow')
    expect(money(INT64_MAX, 'EUR').minor).toBe(INT64_MAX)
    expect(money(INT64_MIN, 'EUR').minor).toBe(INT64_MIN)
    expect(Object.isFrozen(eur(1n))).toBe(true)
  })
  it('parseMoney', () => {
    expect(err(() => parseMoney(5 as never, 'EUR'))).toMatchObject({ code: 'invalid_format', message: 'amount must be a string' })
    expect(err(() => parseMoney('1e3', 'EUR'))).toMatchObject({ code: 'invalid_format', message: 'not a plain decimal amount: "1e3"' })
    expect(err(() => parseMoney('x'.repeat(100), 'EUR')).message).toBe(`not a plain decimal amount: "${'x'.repeat(40)}"`)
    expect(err(() => parseMoney('1.234', 'EUR'))).toMatchObject({ code: 'too_many_decimals', message: 'EUR has 2 decimal places, got 3' })
    expect(err(() => parseMoney('-0', 'EUR'))).toMatchObject({ code: 'invalid_format', message: 'negative zero is not a valid amount' })
    expect(err(() => parseMoney('-1', 'EUR'))).toMatchObject({ code: 'negative_not_allowed', message: 'a negative amount is not allowed here' })
    expect(parseMoney('-1.5', 'EUR', { allowNegative: true }).minor).toBe(-150n)
    expect(parseMoney('0', 'EUR').minor).toBe(0n)
  })
  it('moneyFromJSON', () => {
    expect(err(() => moneyFromJSON('x'))).toMatchObject({ code: 'invalid_format', message: 'money must be an object' })
    expect(err(() => moneyFromJSON(null)).code).toBe('invalid_format')
    expect(err(() => moneyFromJSON([])).message).toBe('money must be an object')
    for (const bad of [{ minor: '1' }, { currency: 'EUR', zeta: '1' }, { currency: 'EUR', minor: '1', zeta: 1 }, { minor: '1', currency: 'EUR', extra: 1 }, { minor: '1', cur: 'EUR' }, { amount: '1', currency: 'EUR' }, {}]) {
      expect(err(() => moneyFromJSON(bad)).message).toBe('money must have exactly the keys "minor" and "currency"')
    }
    for (const minor of [1, '1.5', '-0', '01', '', 'x']) {
      expect(err(() => moneyFromJSON({ minor, currency: 'EUR' })).message).toBe('"minor" must be a decimal integer string (a JSON number is never accepted)')
    }
    expect(moneyFromJSON({ currency: 'EUR', minor: '-5' }).minor).toBe(-5n)
    expect(err(() => moneyFromJSON({ minor: '1', currency: 'ZZZ' })).code).toBe('unknown_currency')
  })
  it('arithmetic', () => {
    expect(err(() => addMoney(eur(1n), money(1n, 'USD')))).toMatchObject({ code: 'currency_mismatch', message: 'cannot combine EUR with USD: there is no implicit conversion' })
    expect(err(() => addMoney(eur(INT64_MAX), eur(1n)))).toMatchObject({ code: 'overflow' })
    expect(err(() => subtractMoney(eur(INT64_MIN), eur(1n)))).toMatchObject({ code: 'overflow' })
    expect(err(() => negateMoney(eur(INT64_MIN)))).toMatchObject({ code: 'overflow' })
    expect(err(() => multiplyMoney(eur(INT64_MAX), 2)).message).toBe(`product is outside the signed 64-bit range of the database bigint column (${INT64_MAX * 2n})`)
    expect(err(() => addMoney(eur(INT64_MAX), eur(1n))).message).toContain('sum is outside')
    expect(err(() => subtractMoney(eur(INT64_MIN), eur(1n))).message).toContain('difference is outside')
    expect(err(() => negateMoney(eur(INT64_MIN))).message).toContain('negation is outside')
    expect(err(() => multiplyMoney(eur(1n), 1.5))).toMatchObject({ code: 'invalid_quantity', message: 'quantity must be a safe integer' })
    expect(err(() => multiplyMoney(eur(1n), '2' as never))).toMatchObject({ code: 'invalid_quantity', message: 'quantity must be an integer' })
    expect(multiplyMoney(eur(3n), 2n).minor).toBe(6n)
    expect(multiplyMoney(eur(3n), -2).minor).toBe(-6n)
    expect(sumMoney([eur(1n), eur(2n)], 'EUR').minor).toBe(3n)
    expect(sumMoney([], 'USD')).toEqual({ minor: 0n, currency: 'USD' })
    expect(subtractMoney(eur(5n), eur(7n)).minor).toBe(-2n)
  })
})

describe('comparisons', () => {
  it('compare and the derived predicates', () => {
    const [a, b] = [eur(1n), eur(2n)] as const
    expect([compareMoney(a, b), compareMoney(b, a), compareMoney(a, eur(1n))]).toEqual([-1, 1, 0])
    expect([moneyEquals(a, a), moneyEquals(a, b)]).toEqual([true, false])
    expect([moneyLessThan(a, b), moneyLessThan(b, a), moneyLessThan(a, a)]).toEqual([true, false, false])
    expect([moneyGreaterThan(b, a), moneyGreaterThan(a, b), moneyGreaterThan(a, a)]).toEqual([true, false, false])
    expect([isZeroMoney(eur(0n)), isZeroMoney(eur(1n)), isZeroMoney(eur(-1n))]).toEqual([true, false, false])
    expect([isNegativeMoney(eur(-1n)), isNegativeMoney(eur(0n)), isNegativeMoney(eur(1n))]).toEqual([true, false, false])
    expect(err(() => compareMoney(a, money(1n, 'USD'))).code).toBe('currency_mismatch')
  })
})

describe('allocateMoney and splitMoney', () => {
  const minor = (shares: { minor: bigint }[]) => shares.map((s) => s.minor)
  it('gives leftover units to the largest fractions, ties to the earlier index', () => {
    expect(minor(allocateMoney(eur(5n), [1, 1, 1]))).toEqual([2n, 2n, 1n])
    expect(minor(allocateMoney(eur(10n), [3, 3, 1]))).toEqual([4n, 4n, 2n])
    expect(minor(allocateMoney(eur(10n), [1, 1, 2]))).toEqual([3n, 2n, 5n])
    expect(minor(allocateMoney(eur(11n), [1n, 1n, 1n, 1n]))).toEqual([3n, 3n, 3n, 2n])
    expect(minor(allocateMoney(eur(-5n), [1, 1, 1]))).toEqual([-2n, -2n, -1n])
    expect(minor(allocateMoney(eur(0n), [1, 2]))).toEqual([0n, 0n])
    // More than 64 parts: the leftover units still go to the earliest of equal fractions.
    expect(minor(splitMoney(eur(1000n), 70))).toEqual([...Array.from({ length: 20 }, () => 15n), ...Array.from({ length: 50 }, () => 14n)])
    expect(minor(allocateMoney(eur(7n), [0, 1]))).toEqual([0n, 7n])
  })
  it('refuses bad ratios with a message', () => {
    expect(err(() => allocateMoney(eur(1n), []))).toMatchObject({ code: 'invalid_ratio', message: 'at least one ratio is required' })
    expect(err(() => allocateMoney(eur(1n), [1.5]))).toMatchObject({ code: 'invalid_ratio', message: 'ratios must be integers' })
    expect(err(() => allocateMoney(eur(1n), [-1, 2]))).toMatchObject({ code: 'invalid_ratio', message: 'ratios must not be negative' })
    expect(err(() => allocateMoney(eur(1n), [0, 0]))).toMatchObject({ code: 'invalid_ratio', message: 'at least one ratio must be positive' })
  })
  it('splits into equal parts and refuses bad part counts', () => {
    expect(minor(splitMoney(eur(10n), 3))).toEqual([4n, 3n, 3n])
    expect(minor(splitMoney(eur(10n), 1))).toEqual([10n])
    for (const parts of [0, -1, 1.5, Number.NaN]) expect(err(() => splitMoney(eur(10n), parts))).toMatchObject({ code: 'invalid_ratio', message: 'parts must be a positive integer' })
  })
})

describe('divideRounded', () => {
  it.each<[bigint, bigint, 'half_even' | 'half_up', bigint]>([
    [5n, 2n, 'half_up', 3n], [-5n, 2n, 'half_up', -3n], [4n, 2n, 'half_up', 2n], [1n, 2n, 'half_up', 1n], [-1n, 2n, 'half_up', -1n],
    [5n, 2n, 'half_even', 2n], [7n, 2n, 'half_even', 4n], [-5n, 2n, 'half_even', -2n], [-7n, 2n, 'half_even', -4n], [1n, 2n, 'half_even', 0n], [3n, 2n, 'half_even', 2n],
    [-3n, 2n, 'half_even', -2n], [1n, 3n, 'half_even', 0n], [2n, 3n, 'half_even', 1n], [-1n, 3n, 'half_up', 0n], [-2n, 3n, 'half_up', -1n], [0n, 3n, 'half_up', 0n],
    [6n, 3n, 'half_even', 2n], [-6n, 3n, 'half_even', -2n],
  ])('%s / %s %s = %s', (n, d, mode, expected) => expect(divideRounded(n, d, mode)).toBe(expected))
  it('refuses a bad divisor and mode', () => {
    expect(err(() => divideRounded(1n, 0n, 'half_up'))).toMatchObject({ code: 'invalid_percentage', message: 'divisor must be positive' })
    expect(err(() => divideRounded(1n, -1n, 'half_up')).code).toBe('invalid_percentage')
    expect(err(() => divideRounded(1n, 1n, 'up' as never))).toMatchObject({ code: 'invalid_percentage', message: 'unknown rounding mode up' })
  })
})

describe('percentOf', () => {
  it('computes a percentage of an amount, signed, with the stated rounding', () => {
    expect(percentOf(eur(1000n), '12.5', 'half_even').minor).toBe(125n)
    expect(percentOf(eur(1000n), '-10', 'half_even').minor).toBe(-100n)
    expect(percentOf(eur(-1000n), '10', 'half_even').minor).toBe(-100n)
    expect(percentOf(eur(1050n), '0.5', 'half_up').minor).toBe(5n) // 5.25 -> 5
    expect(percentOf(eur(1100n), '0.5', 'half_up').minor).toBe(6n) // 5.5 -> 6
    expect(percentOf(eur(1100n), '0.5', 'half_even').minor).toBe(6n) // 5.5 -> 6
    expect(percentOf(eur(1000n), '0.000001', 'half_up').minor).toBe(0n)
    expect(percentOf(eur(100n), '100', 'half_up').minor).toBe(100n)
  })
  it('refuses a malformed percentage', () => {
    for (const bad of ['1e2', '1.1234567', '+1', '.5', '', '01', 5 as never]) {
      expect(err(() => percentOf(eur(1n), bad, 'half_up'))).toMatchObject({
        code: 'invalid_percentage', message: 'percent must be a decimal string with at most 6 decimals, for example "12.5"',
      })
    }
    expect(err(() => percentOf(eur(INT64_MAX), '200', 'half_up')).message).toContain('percentage is outside')
  })
})

describe('formatMoney', () => {
  it('pads small and negative amounts', () => {
    expect(formatMoney(eur(5n))).toBe('0.05')
    expect(formatMoney(eur(-5n))).toBe('-0.05')
    expect(formatMoney(money(500n, 'JPY'))).toBe('500')
  })
})
