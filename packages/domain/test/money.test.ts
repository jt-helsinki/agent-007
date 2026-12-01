import { describe, expect, it } from 'vitest'
import {
  CURRENCY_EXPONENTS, INT64_MAX, INT64_MIN, MoneyError, addMoney, allocateMoney, compareMoney, currencyExponent, divideRounded, formatMoney,
  isCurrency, money, moneyEquals, moneyFromJSON, moneyGreaterThan, moneyLessThan, moneyToJSON, multiplyMoney, negateMoney, parseMoney,
  percentOf, splitMoney, subtractMoney, sumMoney, zero, type Currency,
} from '../src/index.ts'
import { rng } from '../src/testing.ts'

const code = (fn: () => unknown) => {
  try {
    fn()
  } catch (error) {
    if (error instanceof MoneyError) return error.code
    throw error
  }
  return 'no error'
}
const currencies = Object.keys(CURRENCY_EXPONENTS) as Currency[]

describe('currency table', () => {
  it('has the required exponents', () => {
    for (const c of ['EUR', 'USD', 'GBP', 'SEK', 'NOK', 'DKK', 'CHF', 'PLN', 'CZK', 'HUF', 'CAD', 'AUD', 'NZD', 'RON', 'BGN']) expect(currencyExponent(c)).toBe(2)
    for (const c of ['JPY', 'KRW', 'ISK']) expect(currencyExponent(c)).toBe(0)
    for (const c of ['KWD', 'BHD']) expect(currencyExponent(c)).toBe(3)
  })
  it('refuses an unknown currency everywhere', () => {
    expect(isCurrency('XXX')).toBe(false)
    expect(isCurrency('eur')).toBe(false)
    expect(isCurrency('toString')).toBe(false) // not an inherited property
    expect(code(() => currencyExponent('XXX'))).toBe('unknown_currency')
    expect(code(() => money(1n, 'ABC'))).toBe('unknown_currency')
    expect(code(() => parseMoney('1', 'eur'))).toBe('unknown_currency')
    expect(code(() => moneyFromJSON({ minor: '1', currency: 'ABC' }))).toBe('unknown_currency')
  })
})

describe('parseMoney and formatMoney', () => {
  const table: [string, Currency, bigint, string][] = [
    ['12.34', 'EUR', 1234n, '12.34'],
    ['12', 'EUR', 1200n, '12.00'],
    ['12.3', 'EUR', 1230n, '12.30'],
    ['0.05', 'EUR', 5n, '0.05'],
    ['0', 'EUR', 0n, '0.00'],
    ['500', 'JPY', 500n, '500'],
    ['0', 'JPY', 0n, '0'],
    ['1.234', 'KWD', 1234n, '1.234'],
    ['0.001', 'BHD', 1n, '0.001'],
    ['2', 'KWD', 2000n, '2.000'],
  ]
  for (const [text, currency, minor, formatted] of table) {
    it(`${text} ${currency}`, () => {
      expect(parseMoney(text, currency)).toEqual({ minor, currency })
      expect(formatMoney(money(minor, currency))).toBe(formatted)
      expect(parseMoney(formatted, currency).minor).toBe(minor)
    })
  }
  it('accepts negatives only when declared', () => {
    expect(code(() => parseMoney('-1.00', 'EUR'))).toBe('negative_not_allowed')
    expect(parseMoney('-1.50', 'EUR', { allowNegative: true }).minor).toBe(-150n)
    expect(formatMoney(money(-5n, 'EUR'))).toBe('-0.05')
    expect(formatMoney(money(-1234n, 'KWD'))).toBe('-1.234')
    expect(formatMoney(money(-7n, 'JPY'))).toBe('-7')
  })
  const bad: [string, string, string][] = [
    ['12.345', 'EUR', 'too_many_decimals'],
    ['12.50', 'JPY', 'too_many_decimals'],
    ['5.0', 'JPY', 'too_many_decimals'],
    ['1.2345', 'KWD', 'too_many_decimals'],
    ['1e3', 'EUR', 'invalid_format'],
    ['1E3', 'EUR', 'invalid_format'],
    ['1,000.00', 'EUR', 'invalid_format'],
    ['1 000', 'EUR', 'invalid_format'],
    ['1_000', 'EUR', 'invalid_format'],
    ['+1', 'EUR', 'invalid_format'],
    ['.5', 'EUR', 'invalid_format'],
    ['5.', 'EUR', 'invalid_format'],
    ['', 'EUR', 'invalid_format'],
    [' 1', 'EUR', 'invalid_format'],
    ['1 ', 'EUR', 'invalid_format'],
    ['007', 'EUR', 'invalid_format'],
    ['1.2.3', 'EUR', 'invalid_format'],
    ['NaN', 'EUR', 'invalid_format'],
    ['Infinity', 'EUR', 'invalid_format'],
    ['0x10', 'EUR', 'invalid_format'],
    ['-0', 'EUR', 'invalid_format'],
    ['-0.00', 'EUR', 'invalid_format'],
    ['12,50', 'EUR', 'invalid_format'],
    ['12\u00a050', 'EUR', 'invalid_format'], // no-break space
    ['1\u202f000', 'EUR', 'invalid_format'], // narrow no-break space
    ['1\u00a0000.00', 'EUR', 'invalid_format'],
    ['\uff11\uff12', 'EUR', 'invalid_format'], // fullwidth digits
    ['12\t', 'EUR', 'invalid_format'],
    ['\n12', 'EUR', 'invalid_format'],
    ['1\r\n', 'EUR', 'invalid_format'],
    ['00.5', 'EUR', 'invalid_format'], // pinned: leading zeros are refused
    ['-007', 'EUR', 'invalid_format'],
    ['00', 'JPY', 'invalid_format'],
    ['١٢', 'EUR', 'invalid_format'], // Arabic-Indic digits
    ['12\n', 'EUR', 'invalid_format'],
  ]
  for (const [text, currency, expected] of bad) {
    it(`rejects ${JSON.stringify(text)} ${currency} as ${expected}`, () => {
      expect(code(() => parseMoney(text, currency, { allowNegative: true }))).toBe(expected)
    })
  }
  it('PINNED: fewer decimals than the currency has are accepted (0.0, 12.3), none at all for JPY only as an integer', () => {
    expect(parseMoney('0.0', 'EUR').minor).toBe(0n)
    expect(parseMoney('0.5', 'EUR').minor).toBe(50n)
    expect(parseMoney('0.0', 'KWD').minor).toBe(0n)
    expect(code(() => parseMoney('0.0', 'JPY'))).toBe('too_many_decimals')
  })
  it('rejects a number', () => {
    expect(code(() => parseMoney(12.34 as unknown as string, 'EUR'))).toBe('invalid_format')
  })
  it('round trips random amounts of every currency', () => {
    const r = rng(1)
    for (let i = 0; i < 2000; i++) {
      const c = r.pick(currencies)
      const m = money(r.big(18), c)
      expect(parseMoney(formatMoney(m), c, { allowNegative: true })).toEqual(m)
    }
  })
})

describe('int64 overflow (the database column is bigint)', () => {
  it('accepts the exact bounds and reports anything beyond clearly', () => {
    expect(money(INT64_MAX, 'EUR').minor).toBe(INT64_MAX)
    expect(money(INT64_MIN, 'EUR').minor).toBe(INT64_MIN)
    expect(code(() => money(INT64_MAX + 1n, 'EUR'))).toBe('overflow')
    expect(code(() => money(INT64_MIN - 1n, 'EUR'))).toBe('overflow')
    expect(code(() => parseMoney('92233720368547758.08', 'EUR'))).toBe('overflow') // INT64_MAX + 1 minor
    expect(parseMoney('92233720368547758.07', 'EUR').minor).toBe(INT64_MAX)
    expect(code(() => moneyFromJSON({ minor: '9223372036854775808', currency: 'EUR' }))).toBe('overflow')
  })
  it('names the cause in the message', () => {
    expect(() => money(INT64_MAX + 1n, 'EUR')).toThrow(/signed 64-bit/)
  })
  it('detects overflow in arithmetic, never wraps', () => {
    const max = money(INT64_MAX, 'EUR')
    expect(code(() => addMoney(max, money(1n, 'EUR')))).toBe('overflow')
    expect(code(() => subtractMoney(money(INT64_MIN, 'EUR'), money(1n, 'EUR')))).toBe('overflow')
    expect(code(() => multiplyMoney(max, 2))).toBe('overflow')
    expect(code(() => negateMoney(money(INT64_MIN, 'EUR')))).toBe('overflow')
    expect(code(() => percentOf(max, '200', 'half_up'))).toBe('overflow')
    expect(multiplyMoney(max, 1)).toEqual(max)
  })
})

describe('int64 boundaries through every layer', () => {
  const edges: [Currency, bigint, string][] = [
    ['EUR', INT64_MAX, '92233720368547758.07'],
    ['EUR', INT64_MIN, '-92233720368547758.08'],
    ['JPY', INT64_MAX, '9223372036854775807'],
    ['JPY', INT64_MIN, '-9223372036854775808'],
    ['KWD', INT64_MAX, '9223372036854775.807'],
    ['KWD', INT64_MIN, '-9223372036854775.808'],
  ]
  for (const [currency, minor, text] of edges) {
    it(`${currency} ${minor}`, () => {
      const m = money(minor, currency)
      expect(formatMoney(m)).toBe(text)
      expect(parseMoney(text, currency, { allowNegative: true })).toEqual(m)
      expect(moneyFromJSON(JSON.parse(JSON.stringify(moneyToJSON(m))))).toEqual(m)
      expect(moneyToJSON(m).minor).toBe(minor.toString())
    })
  }
  it('parse overflows by exactly one minor unit in either direction', () => {
    expect(code(() => parseMoney('92233720368547758.08', 'EUR'))).toBe('overflow')
    expect(code(() => parseMoney('-92233720368547758.09', 'EUR', { allowNegative: true }))).toBe('overflow')
    expect(code(() => parseMoney('9223372036854775808', 'JPY'))).toBe('overflow')
    expect(code(() => parseMoney('-9223372036854775809', 'JPY', { allowNegative: true }))).toBe('overflow')
    expect(code(() => parseMoney('9223372036854775.808', 'KWD'))).toBe('overflow')
    expect(code(() => moneyFromJSON({ minor: '-9223372036854775809', currency: 'JPY' }))).toBe('overflow')
  })
})

describe('JSON wire format', () => {
  it('writes minor as a decimal string and never lets a bigint reach JSON.stringify', () => {
    const wire = moneyToJSON(money(123456789012345678n, 'EUR'))
    expect(wire).toEqual({ minor: '123456789012345678', currency: 'EUR' })
    expect(JSON.stringify(wire)).toBe('{"minor":"123456789012345678","currency":"EUR"}')
    expect(() => JSON.stringify(money(1n, 'EUR'))).toThrow(TypeError) // the raw value does NOT serialise: that is why the wire form exists
  })
  it('round trips random values through a real JSON string', () => {
    const r = rng(2)
    for (let i = 0; i < 1000; i++) {
      const m = money(r.big(18), r.pick(currencies))
      expect(moneyFromJSON(JSON.parse(JSON.stringify(moneyToJSON(m))))).toEqual(m)
    }
    for (const edge of [INT64_MAX, INT64_MIN, 0n, 1n, -1n]) {
      const m = money(edge, 'KWD')
      expect(moneyFromJSON(JSON.parse(JSON.stringify(moneyToJSON(m))))).toEqual(m)
    }
  })
  it('refuses numbers, extra keys, missing keys and malformed strings', () => {
    for (const input of [
      { minor: 5, currency: 'EUR' },
      { minor: '5', currency: 'EUR', extra: 1 },
      { minor: '5' },
      { currency: 'EUR' },
      { minor: '05', currency: 'EUR' },
      { minor: '5.0', currency: 'EUR' },
      { minor: '1e3', currency: 'EUR' },
      { minor: '', currency: 'EUR' },
      { minor: '-0', currency: 'EUR' },
      { minor: ' 5', currency: 'EUR' },
      null, 'EUR 5', [], 5,
    ]) {
      expect(code(() => moneyFromJSON(input)), JSON.stringify(input)).toBe('invalid_format')
    }
  })
})

describe('arithmetic', () => {
  it('adds and subtracts exactly (the classic 0.1 + 0.2)', () => {
    expect(addMoney(parseMoney('0.10', 'EUR'), parseMoney('0.20', 'EUR'))).toEqual(parseMoney('0.30', 'EUR'))
    expect(subtractMoney(parseMoney('1.00', 'EUR'), parseMoney('0.01', 'EUR')).minor).toBe(99n)
  })
  it('refuses mixed currencies everywhere: no implicit conversion', () => {
    const eur = money(100n, 'EUR')
    const usd = money(100n, 'USD')
    expect(code(() => addMoney(eur, usd))).toBe('currency_mismatch')
    expect(code(() => subtractMoney(eur, usd))).toBe('currency_mismatch')
    expect(code(() => compareMoney(eur, usd))).toBe('currency_mismatch')
    expect(code(() => moneyEquals(eur, usd))).toBe('currency_mismatch')
    expect(code(() => sumMoney([eur, usd], 'EUR'))).toBe('currency_mismatch')
    expect(code(() => sumMoney([eur], 'USD'))).toBe('currency_mismatch')
  })
  it('sums, including the empty sum', () => {
    expect(sumMoney([], 'JPY')).toEqual(zero('JPY'))
    expect(sumMoney([money(1n, 'EUR'), money(-3n, 'EUR'), money(10n, 'EUR')], 'EUR').minor).toBe(8n)
  })
  it('multiplies by integer quantities only', () => {
    expect(multiplyMoney(parseMoney('12.34', 'EUR'), 3).minor).toBe(3702n)
    expect(multiplyMoney(parseMoney('1.234', 'KWD'), 1000n).minor).toBe(1234000n)
    expect(multiplyMoney(money(5n, 'EUR'), -2).minor).toBe(-10n)
    expect(multiplyMoney(money(5n, 'EUR'), 0).minor).toBe(0n)
    for (const q of [1.5, NaN, Infinity, 2 ** 53]) expect(code(() => multiplyMoney(money(1n, 'EUR'), q))).toBe('invalid_quantity')
  })
  it('compares', () => {
    expect(compareMoney(money(1n, 'EUR'), money(2n, 'EUR'))).toBe(-1)
    expect(compareMoney(money(2n, 'EUR'), money(2n, 'EUR'))).toBe(0)
    expect(compareMoney(money(3n, 'EUR'), money(2n, 'EUR'))).toBe(1)
    expect(moneyLessThan(money(-1n, 'EUR'), money(0n, 'EUR'))).toBe(true)
    expect(moneyGreaterThan(money(-1n, 'EUR'), money(0n, 'EUR'))).toBe(false)
  })
  it('add then subtract is the identity (property)', () => {
    const r = rng(3)
    for (let i = 0; i < 2000; i++) {
      const c = r.pick(currencies)
      const a = money(r.big(17), c)
      const b = money(r.big(17), c)
      expect(subtractMoney(addMoney(a, b), b)).toEqual(a)
      expect(addMoney(a, b)).toEqual(addMoney(b, a))
    }
  })
})

describe('allocation and split', () => {
  it('distributes the remainder to the first shares', () => {
    expect(splitMoney(money(100n, 'EUR'), 3).map((m) => m.minor)).toEqual([34n, 33n, 33n])
    expect(splitMoney(money(1n, 'EUR'), 3).map((m) => m.minor)).toEqual([1n, 0n, 0n])
    expect(splitMoney(money(-100n, 'EUR'), 3).map((m) => m.minor)).toEqual([-34n, -33n, -33n])
    expect(splitMoney(money(0n, 'JPY'), 4).map((m) => m.minor)).toEqual([0n, 0n, 0n, 0n])
  })
  it('allocates by ratio with largest remainders (ties to the earlier share)', () => {
    expect(allocateMoney(money(100n, 'EUR'), [1, 1, 1]).map((m) => m.minor)).toEqual([34n, 33n, 33n])
    expect(allocateMoney(money(5n, 'EUR'), [3, 7]).map((m) => m.minor)).toEqual([2n, 3n]) // exact shares 1.5 and 3.5 have EQUAL remainders: the tie goes to the earlier index
    expect(allocateMoney(money(10n, 'EUR'), [0, 1]).map((m) => m.minor)).toEqual([0n, 10n])
    expect(allocateMoney(money(1000n, 'KWD'), [70n, 30n]).map((m) => m.minor)).toEqual([700n, 300n])
  })
  it('refuses bad ratios', () => {
    expect(code(() => allocateMoney(money(1n, 'EUR'), []))).toBe('invalid_ratio')
    expect(code(() => allocateMoney(money(1n, 'EUR'), [0, 0]))).toBe('invalid_ratio')
    expect(code(() => allocateMoney(money(1n, 'EUR'), [-1, 2]))).toBe('invalid_ratio')
    expect(code(() => allocateMoney(money(1n, 'EUR'), [1.5]))).toBe('invalid_ratio')
    expect(code(() => splitMoney(money(1n, 'EUR'), 0))).toBe('invalid_ratio')
  })
  it('always sums to the original and keeps the currency (property, including int64 extremes)', () => {
    const r = rng(4)
    for (let i = 0; i < 3000; i++) {
      const c = r.pick(currencies)
      const m = money(i % 50 === 0 ? (i % 100 === 0 ? INT64_MAX : INT64_MIN) : r.big(18), c)
      const parts = r.int(1, 12)
      const shares = i % 2 === 0 ? splitMoney(m, parts) : allocateMoney(m, Array.from({ length: parts }, () => r.int(0, 9) + (i % 7 === 0 ? 0 : 1)).map((x, k) => (k === 0 ? x + 1 : x)))
      expect(shares.reduce((t, s) => t + s.minor, 0n), `iteration ${i}`).toBe(m.minor)
      for (const s of shares) {
        expect(s.currency).toBe(c)
        // no share differs from its exact proportion by a whole minor unit or more, and signs never flip
        if (m.minor >= 0n) expect(s.minor >= 0n).toBe(true)
        else expect(s.minor <= 0n).toBe(true)
      }
    }
  })
  it('equal split shares differ by at most one minor unit', () => {
    const r = rng(5)
    for (let i = 0; i < 500; i++) {
      const shares = splitMoney(money(r.big(15), 'EUR'), r.int(1, 20)).map((s) => s.minor)
      const spread = shares.reduce((a, b) => (a > b ? a : b)) - shares.reduce((a, b) => (a < b ? a : b))
      expect(spread <= 1n).toBe(true)
    }
  })
})

describe('percentOf and rounding', () => {
  it('half_up rounds halves away from zero, half_even to the even neighbour', () => {
    // 2.5, 3.5, 0.5, 1.5 and the negatives, as n/2
    const cases: [bigint, bigint, bigint][] = [
      [5n, 3n, 2n], [7n, 4n, 4n], [1n, 1n, 0n], [3n, 2n, 2n], [-5n, -3n, -2n], [-7n, -4n, -4n], [-1n, -1n, 0n], [-3n, -2n, -2n],
    ]
    for (const [n, halfUp, halfEven] of cases) {
      expect(divideRounded(n, 2n, 'half_up'), `${n}/2 half_up`).toBe(halfUp)
      expect(divideRounded(n, 2n, 'half_even'), `${n}/2 half_even`).toBe(halfEven)
    }
  })
  it('rounds non-halves to the nearest in both modes', () => {
    for (const mode of ['half_up', 'half_even'] as const) {
      expect(divideRounded(10n, 3n, mode)).toBe(3n)
      expect(divideRounded(11n, 3n, mode)).toBe(4n)
      expect(divideRounded(-10n, 3n, mode)).toBe(-3n)
      expect(divideRounded(-11n, 3n, mode)).toBe(-4n)
      expect(divideRounded(9n, 3n, mode)).toBe(3n)
    }
  })
  it('computes percentages of money', () => {
    expect(percentOf(parseMoney('100.00', 'EUR'), '12.5', 'half_even').minor).toBe(1250n)
    expect(percentOf(parseMoney('0.10', 'EUR'), '5', 'half_even').minor).toBe(0n) // 0.5 minor: even neighbour is 0
    expect(percentOf(parseMoney('0.10', 'EUR'), '5', 'half_up').minor).toBe(1n)
    expect(percentOf(parseMoney('0.30', 'EUR'), '5', 'half_even').minor).toBe(2n) // 1.5 minor: even neighbour is 2
    expect(percentOf(parseMoney('0.30', 'EUR'), '5', 'half_up').minor).toBe(2n)
    expect(percentOf(parseMoney('0.50', 'EUR'), '5', 'half_even').minor).toBe(2n) // 2.5 minor
    expect(percentOf(parseMoney('0.50', 'EUR'), '5', 'half_up').minor).toBe(3n)
    expect(percentOf(parseMoney('1000', 'JPY'), '2.9', 'half_up').minor).toBe(29n)
    expect(percentOf(parseMoney('1.000', 'KWD'), '0.0001', 'half_up').minor).toBe(0n)
    expect(percentOf(money(-250n, 'EUR'), '10', 'half_up').minor).toBe(-25n)
    expect(percentOf(money(-5n, 'EUR'), '50', 'half_up').minor).toBe(-3n) // -2.5 away from zero
    expect(percentOf(money(-5n, 'EUR'), '50', 'half_even').minor).toBe(-2n)
    expect(percentOf(money(7n, 'EUR'), '0', 'half_up').minor).toBe(0n)
  })
  it('requires a decimal string and an explicit known mode', () => {
    for (const bad of ['', '1e2', '-', '.5', '5.', '12.1234567', ' 5', 5 as unknown as string]) {
      expect(code(() => percentOf(money(1n, 'EUR'), bad, 'half_up')), String(bad)).toBe('invalid_percentage')
    }
    expect(code(() => percentOf(money(1n, 'EUR'), '5', undefined as never))).toBe('invalid_percentage')
    expect(code(() => percentOf(money(1n, 'EUR'), '5', 'up' as never))).toBe('invalid_percentage')
    expect(code(() => divideRounded(1n, 0n, 'half_up'))).toBe('invalid_percentage')
  })
  it('stays within half a minor unit of the exact value (property)', () => {
    const r = rng(6)
    for (let i = 0; i < 2000; i++) {
      const m = money(BigInt(r.int(-1_000_000, 1_000_000)), 'EUR')
      const pct = r.int(0, 100000)
      const text = `${Math.floor(pct / 1000)}.${String(pct % 1000).padStart(3, '0')}`
      for (const mode of ['half_up', 'half_even'] as const) {
        const result = percentOf(m, text, mode).minor
        const exact2 = m.minor * BigInt(pct) // exact value * 100000 (percent has 3 decimals, plus the 100 divisor)
        const diff = (result * 100000n - exact2) * 2n
        expect(diff <= 100000n && diff >= -100000n, `${m.minor} ${text} ${mode}`).toBe(true)
      }
    }
  })
})

// ---- allocation against an independent rational oracle ----
describe('allocateMoney against exact rational arithmetic', () => {
  it('every share is the floor or the ceiling of its exact proportion, zero weights get zero, shares are monotone in the weight (seeded)', () => {
    const r = rng(77)
    for (let i = 0; i < 3000; i++) {
      const label = `seed 77 iteration ${i}`
      const c = r.pick(currencies)
      const amount = r.big(i % 10 === 0 ? 18 : 6)
      const weights: bigint[] = Array.from({ length: r.int(1, 8) }, () => (r.next() < 0.25 ? 0n : BigInt(r.int(1, 1000))))
      if (!weights.some((w) => w > 0n)) weights[0] = 1n
      const m = money(amount, c)
      const shares = allocateMoney(m, weights)
      const total = weights.reduce((a, b) => a + b, 0n)
      const abs = amount < 0n ? -amount : amount
      let sum = 0n
      shares.forEach((share, k) => {
        const exactNumerator = abs * weights[k]! // exact share = exactNumerator / total
        const floor = exactNumerator / total
        const ceil = exactNumerator % total === 0n ? floor : floor + 1n
        const got = share.minor < 0n ? -share.minor : share.minor
        expect(got >= floor && got <= ceil, `${label} share ${k}`).toBe(true)
        if (weights[k] === 0n) expect(share.minor, `${label} zero weight ${k}`).toBe(0n)
        sum += share.minor
        for (let j = 0; j < shares.length; j++) {
          const other = shares[j]!.minor < 0n ? -shares[j]!.minor : shares[j]!.minor
          if (weights[k]! > weights[j]!) expect(got >= other, `${label} monotone ${k} vs ${j}`).toBe(true)
          if (weights[k] === weights[j] && k < j) expect(got >= other, `${label} ties go to the earlier index ${k} vs ${j}`).toBe(true)
        }
      })
      expect(sum, label).toBe(amount)
    }
  })
})

describe('percentOf: negative and large percentages, and ties', () => {
  it('handles negative and above-100 percentages', () => {
    expect(percentOf(money(1000n, 'EUR'), '-10', 'half_up').minor).toBe(-100n)
    expect(percentOf(money(-1000n, 'EUR'), '-10', 'half_up').minor).toBe(100n)
    expect(percentOf(money(1000n, 'EUR'), '150', 'half_even').minor).toBe(1500n)
    expect(percentOf(money(1000n, 'EUR'), '1000.5', 'half_even').minor).toBe(10005n)
    expect(percentOf(money(1n, 'JPY'), '250', 'half_up').minor).toBe(3n) // 2.5 away from zero
    expect(percentOf(money(1n, 'JPY'), '250', 'half_even').minor).toBe(2n)
    expect(percentOf(money(1n, 'JPY'), '-250', 'half_up').minor).toBe(-3n)
    expect(percentOf(money(1n, 'JPY'), '-250', 'half_even').minor).toBe(-2n)
  })
  it('at an exact tie half_even gives an even result and half_up the larger absolute value (seeded)', () => {
    const r = rng(88)
    for (let i = 0; i < 3000; i++) {
      // m * pct / 100 is an exact tie when m is odd and pct is 50 modulo 100 (pct a whole number)
      const odd = BigInt(r.int(0, 500000)) * 2n + 1n
      const m = money(r.next() < 0.5 ? odd : -odd, 'EUR')
      const pct = String(50 + 100 * r.int(-3, 6))
      const label = `seed 88 iteration ${i} minor ${m.minor} percent ${pct}`
      const even = percentOf(m, pct, 'half_even').minor
      const up = percentOf(m, pct, 'half_up').minor
      expect(even % 2n === 0n, `${label} even`).toBe(true)
      const exactTwice = m.minor * BigInt(pct) // 100 x the exact result, an odd multiple of 50
      const lower = exactTwice % 100n < 0n ? exactTwice / 100n - 1n : exactTwice / 100n // floor division
      const abs = (x: bigint) => (x < 0n ? -x : x)
      // the two neighbours of the tie are lower and lower+1; half_up picks the one with the larger absolute value
      const larger = abs(lower) > abs(lower + 1n) ? lower : lower + 1n
      expect(up, `${label} half_up`).toBe(larger)
      expect(abs(even - up) <= 1n, label).toBe(true)
    }
  })
})
