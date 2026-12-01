// Money (decision #79, requirement N14): a signed integer count of MINOR units (bigint) next to an ISO 4217 currency code.
// Never a float, never an implicit currency conversion. The database stores `bigint` minor units plus `char(3)` currency, so
// every amount must fit a signed 64-bit integer; anything beyond that is reported as `overflow`, never wrapped or rounded.
//
// Wire format (JSON, SSE, jsonb payloads, exports): a plain object `{ "minor": "1234", "currency": "EUR" }` where `minor` is a
// DECIMAL STRING. A bigint must never reach JSON.stringify (it throws) and a JSON number loses precision above 2^53, so
// `moneyToJSON` / `moneyFromJSON` are the only way across a serialisation boundary.

/** Number of minor-unit decimal places per ISO 4217 currency. Extend this table to support another currency. */
export const CURRENCY_EXPONENTS = {
  EUR: 2, USD: 2, GBP: 2, SEK: 2, NOK: 2, DKK: 2, CHF: 2, PLN: 2, CZK: 2, HUF: 2,
  CAD: 2, AUD: 2, NZD: 2, RON: 2, BGN: 2, // added for marketplace sites (task M01)
  JPY: 0, KRW: 0, ISK: 0,
  KWD: 3, BHD: 3,
} as const

export type Currency = keyof typeof CURRENCY_EXPONENTS
export type Money = { readonly minor: bigint; readonly currency: Currency }
/** The JSON shape of a Money value. */
export type MoneyJson = { readonly minor: string; readonly currency: Currency }

export type MoneyErrorCode =
  | 'unknown_currency'
  | 'invalid_format'
  | 'too_many_decimals'
  | 'negative_not_allowed'
  | 'overflow'
  | 'currency_mismatch'
  | 'invalid_quantity'
  | 'invalid_ratio'
  | 'invalid_percentage'

export class MoneyError extends Error {
  readonly code: MoneyErrorCode
  constructor(code: MoneyErrorCode, message: string) {
    super(message)
    this.name = 'MoneyError'
    this.code = code
  }
}

export const INT64_MIN = -(2n ** 63n)
export const INT64_MAX = 2n ** 63n - 1n

export const isCurrency = (code: unknown): code is Currency =>
  typeof code === 'string' && Object.prototype.hasOwnProperty.call(CURRENCY_EXPONENTS, code)

export function assertCurrency(code: unknown): Currency {
  if (!isCurrency(code)) throw new MoneyError('unknown_currency', `unknown or unsupported currency ${JSON.stringify(code)}`)
  return code
}

export const currencyExponent = (currency: string): number => CURRENCY_EXPONENTS[assertCurrency(currency)]

function checked(minor: bigint, what: string): bigint {
  if (minor < INT64_MIN || minor > INT64_MAX) {
    throw new MoneyError('overflow', `${what} is outside the signed 64-bit range of the database bigint column (${minor})`)
  }
  return minor
}

/** Builds a Money from minor units. Throws `unknown_currency` or `overflow`. */
export function money(minor: bigint, currency: string): Money {
  if (typeof minor !== 'bigint') throw new MoneyError('invalid_format', 'minor units must be a bigint')
  return Object.freeze({ minor: checked(minor, 'amount'), currency: assertCurrency(currency) })
}

export const zero = (currency: string): Money => money(0n, currency)

const DECIMAL = /^(-)?(0|[1-9][0-9]*)(?:\.([0-9]+))?$/

/**
 * Strict parse of a decimal string such as "12.34". Accepted: optional "-", digits without leading zeros, optionally "." and
 * digits. Rejected: floats via exponent notation ("1e3"), thousands separators, spaces, "+", leading "." or trailing ".", more
 * decimals than the currency has (even zeros: "5.00" is not a JPY amount), "-0", and negatives unless `allowNegative` is set.
 */
export function parseMoney(text: string, currency: string, options: { allowNegative?: boolean } = {}): Money {
  const exponent = currencyExponent(currency)
  if (typeof text !== 'string') throw new MoneyError('invalid_format', 'amount must be a string')
  const match = DECIMAL.exec(text)
  if (!match) throw new MoneyError('invalid_format', `not a plain decimal amount: ${JSON.stringify(text.slice(0, 40))}`)
  const [, sign, whole, fraction = ''] = match
  if (fraction.length > exponent) {
    throw new MoneyError('too_many_decimals', `${currency} has ${exponent} decimal places, got ${fraction.length}`)
  }
  const digits = BigInt(whole! + fraction.padEnd(exponent, '0'))
  if (sign) {
    if (digits === 0n) throw new MoneyError('invalid_format', 'negative zero is not a valid amount')
    if (!options.allowNegative) throw new MoneyError('negative_not_allowed', 'a negative amount is not allowed here')
  }
  return money(sign ? -digits : digits, currency)
}

/** Decimal string without the currency code: "12.34", "-0.05", JPY "500", KWD "1.234". The inverse of `parseMoney`. */
export function formatMoney(value: Money): string {
  const exponent = currencyExponent(value.currency)
  const negative = value.minor < 0n
  const digits = (negative ? -value.minor : value.minor).toString().padStart(exponent + 1, '0')
  const whole = digits.slice(0, digits.length - exponent)
  const fraction = digits.slice(digits.length - exponent)
  return `${negative ? '-' : ''}${whole}${exponent > 0 ? '.' + fraction : ''}`
}

export const moneyToJSON = (value: Money): MoneyJson => ({ minor: value.minor.toString(), currency: value.currency })

const MINOR_STRING = /^-?(0|[1-9][0-9]*)$/

/** Strict inverse of `moneyToJSON`: exactly the keys `minor` (decimal string) and `currency`; numbers and extra keys are refused. */
export function moneyFromJSON(input: unknown): Money {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) throw new MoneyError('invalid_format', 'money must be an object')
  const keys = Object.keys(input).sort()
  if (keys.length !== 2 || keys[0] !== 'currency' || keys[1] !== 'minor') {
    throw new MoneyError('invalid_format', 'money must have exactly the keys "minor" and "currency"')
  }
  const { minor, currency } = input as { minor: unknown; currency: unknown }
  if (typeof minor !== 'string' || !MINOR_STRING.test(minor) || minor === '-0') {
    throw new MoneyError('invalid_format', '"minor" must be a decimal integer string (a JSON number is never accepted)')
  }
  return money(BigInt(minor), assertCurrency(currency) as string)
}

function sameCurrency(a: Money, b: Money): void {
  if (a.currency !== b.currency) {
    throw new MoneyError('currency_mismatch', `cannot combine ${a.currency} with ${b.currency}: there is no implicit conversion`)
  }
}

export function addMoney(a: Money, b: Money): Money {
  sameCurrency(a, b)
  return money(checked(a.minor + b.minor, 'sum'), a.currency)
}

export function subtractMoney(a: Money, b: Money): Money {
  sameCurrency(a, b)
  return money(checked(a.minor - b.minor, 'difference'), a.currency)
}

export const negateMoney = (a: Money): Money => money(checked(-a.minor, 'negation'), a.currency)

/** Sum of amounts; the currency is explicit so that an empty list is a typed zero, not a guess. */
export function sumMoney(values: readonly Money[], currency: string): Money {
  return values.reduce((total, v) => addMoney(total, v), zero(currency))
}

/** Multiplies by an integer quantity (a safe-integer number or a bigint; negative allowed). */
export function multiplyMoney(a: Money, quantity: number | bigint): Money {
  if (typeof quantity === 'number' && !Number.isSafeInteger(quantity)) {
    throw new MoneyError('invalid_quantity', 'quantity must be a safe integer')
  }
  if (typeof quantity !== 'number' && typeof quantity !== 'bigint') throw new MoneyError('invalid_quantity', 'quantity must be an integer')
  return money(checked(a.minor * BigInt(quantity), 'product'), a.currency)
}

export function compareMoney(a: Money, b: Money): -1 | 0 | 1 {
  sameCurrency(a, b)
  return a.minor < b.minor ? -1 : a.minor > b.minor ? 1 : 0
}
export const moneyEquals = (a: Money, b: Money): boolean => compareMoney(a, b) === 0
export const moneyLessThan = (a: Money, b: Money): boolean => compareMoney(a, b) < 0
export const moneyGreaterThan = (a: Money, b: Money): boolean => compareMoney(a, b) > 0
export const isZeroMoney = (a: Money): boolean => a.minor === 0n
export const isNegativeMoney = (a: Money): boolean => a.minor < 0n

/**
 * Splits into shares proportional to integer `ratios` (non-negative; at least one positive). The shares ALWAYS sum to the
 * original: each gets the floor of its exact share, then the leftover minor units go one each to the largest fractional parts
 * (ties to the earlier index). Deterministic. Negative amounts are split on the absolute value and negated.
 */
export function allocateMoney(a: Money, ratios: readonly (number | bigint)[]): Money[] {
  if (ratios.length === 0) throw new MoneyError('invalid_ratio', 'at least one ratio is required')
  const weights = ratios.map((r) => {
    if (typeof r === 'number' && !Number.isSafeInteger(r)) throw new MoneyError('invalid_ratio', 'ratios must be integers')
    const w = BigInt(r)
    if (w < 0n) throw new MoneyError('invalid_ratio', 'ratios must not be negative')
    return w
  })
  const total = weights.reduce((x, y) => x + y, 0n)
  if (total === 0n) throw new MoneyError('invalid_ratio', 'at least one ratio must be positive')
  // Stryker disable next-line EqualityOperator: zero gives zero shares whichever way its sign is treated
  const negative = a.minor < 0n
  const abs = negative ? -a.minor : a.minor
  const shares = weights.map((w) => (abs * w) / total)
  const fractions = weights.map((w, index) => ({ index, rest: (abs * w) % total }))
  let leftover = abs - shares.reduce((x, y) => x + y, 0n)
  fractions.sort((x, y) => (x.rest === y.rest ? x.index - y.index : x.rest > y.rest ? -1 : 1))
  for (const { index } of fractions) {
    if (leftover === 0n) break
    shares[index]! += 1n
    leftover -= 1n
  }
  return shares.map((s) => money(negative ? -s : s, a.currency))
}

/** Splits into `parts` equal shares; the remainder goes one minor unit at a time to the first shares. Sums to the original. */
export function splitMoney(a: Money, parts: number): Money[] {
  if (!Number.isSafeInteger(parts) || parts < 1) throw new MoneyError('invalid_ratio', 'parts must be a positive integer')
  return allocateMoney(a, Array.from({ length: parts }, () => 1))
}

export type RoundingMode = 'half_even' | 'half_up'

/**
 * Integer division n / d (d > 0) rounded to the nearest integer; exact halves follow the mode. `half_up` rounds halves AWAY
 * from zero (so -2.5 becomes -3), `half_even` rounds halves to the even neighbour (banker's rounding: 2.5 becomes 2, 3.5 becomes 4).
 */
export function divideRounded(n: bigint, d: bigint, mode: RoundingMode): bigint {
  if (d <= 0n) throw new MoneyError('invalid_percentage', 'divisor must be positive')
  if (mode !== 'half_even' && mode !== 'half_up') throw new MoneyError('invalid_percentage', `unknown rounding mode ${String(mode)}`)
  const quotient = n / d // truncates toward zero
  const rest = n % d
  // Stryker disable next-line ConditionalExpression: an exact division also falls through to doubled < d and returns the quotient
  if (rest === 0n) return quotient
  // Stryker disable next-line EqualityOperator: rest is non-zero here, so rest <= 0n is rest < 0n
  const doubled = (rest < 0n ? -rest : rest) * 2n
  // Stryker disable next-line EqualityOperator: n is non-zero here (rest != 0), so n <= 0n is n < 0n
  const away = n < 0n ? -1n : 1n
  if (doubled > d) return quotient + away
  if (doubled < d) return quotient
  if (mode === 'half_up') return quotient + away
  // Stryker disable next-line ConditionalExpression,EqualityOperator: only the parity of the quotient is used and -q has the same parity as q
  return (quotient < 0n ? -quotient : quotient) % 2n === 0n ? quotient : quotient + away
}

const PERCENT = /^(-)?(0|[1-9][0-9]*)(?:\.([0-9]{1,6}))?$/

/**
 * `percent` of an amount, for example `percentOf(price, '12.5', 'half_even')` for a 12.5 percent fee. The percentage is a decimal
 * STRING (up to 6 decimals, never a float) and the rounding mode is a required argument with no default: rounding is a business
 * decision, so every caller states it.
 */
export function percentOf(a: Money, percent: string, mode: RoundingMode): Money {
  const match = typeof percent === 'string' ? PERCENT.exec(percent) : null
  if (!match) throw new MoneyError('invalid_percentage', 'percent must be a decimal string with at most 6 decimals, for example "12.5"')
  const [, sign, whole, fraction = ''] = match
  // Stryker disable next-line ArithmeticOperator: dividing by 1n or -1n gives the same result as multiplying by it
  const scaled = BigInt(whole! + fraction) * (sign ? -1n : 1n)
  const divisor = 100n * 10n ** BigInt(fraction.length)
  return money(checked(divideRounded(a.minor * scaled, divisor, mode), 'percentage'), a.currency)
}
