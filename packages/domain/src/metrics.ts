// Metric catalog (task RPT01, requirements R24 to R26, N14; architecture section 10; decisions #17 and #79). Pure and deterministic: no I/O,
// no clock. This file is the CONTRACT between the SQL in `packages/db/src/reporting.ts` and everything that shows or exports a number
// (RPT02 screens, RPT03 files, RPT04 schedules): what each metric means, which version of the definition produced a number, which
// date, currency and completeness semantics apply, and how a figure is folded when some of its inputs are missing.
//
// Rules every metric obeys:
//  - Money is exact: bigint minor units (decision #79). No float anywhere; ratios are decimal STRINGS rounded half-even.
//  - Currencies are NEVER added together. Every money metric is reported once per currency (the original amounts are retained). A
//    mixed-currency total needs explicit dated rates, which RPT01 does not have, so it does not exist.
//  - A missing figure is UNKNOWN, never zero (the vocabulary of `sales-ops.ts`: known / estimated / incomplete / unknown). A total over
//    several orders whose figures are only partly recorded is `incomplete`: the amount is what IS recorded, and the counts say how many
//    orders or lines are missing.
//  - Taxes are pass-through and excluded. These are management figures, not tax accounting.
//  - Every result carries the metric id, the metric VERSION that computed it and an as-of instant. A definition change bumps the version
//    here AND in the SQL (`REPORT_IMPLEMENTATIONS` in packages/db); a test fails if they differ.
import type { FigureStatus } from './sales-ops.ts'
import { divideRounded, isCurrency } from './money.ts'

/** Decision #17: the defaults when the workspace has not configured a currency or a time zone. */
export const REPORT_DEFAULT_CURRENCY = 'EUR'
export const REPORT_DEFAULT_TIMEZONE = 'Europe/Helsinki'

export const METRIC_IDS = [
  'sales.revenue',
  'sales.contribution',
  'finance.fees_refunds',
  'inventory.valuation',
  'inventory.age',
  'inventory.sell_through',
  'listings.coverage',
  'operations.automation',
] as const
export type MetricId = (typeof METRIC_IDS)[number]

/** `interval`: events inside the selected dates (date basis and time zone apply). `snapshot`: the state at the as-of instant; the dates do not apply. */
export type MetricTimeKind = 'interval' | 'snapshot'
/** `per_currency`: one row per ISO currency, never summed across. `none`: counts and ratios, no money. */
export type MetricCurrencyBasis = 'per_currency' | 'none'
export type MetricUnit = 'money' | 'count' | 'ratio' | 'micros'

export type MetricDefinition = {
  readonly id: MetricId
  /** Bumped on ANY change of meaning, inputs, filters or rounding. Stamped on every result. */
  readonly version: number
  readonly title: string
  /** The definition in plain words: this is what a report footnote shows. */
  readonly definition: string
  readonly unit: MetricUnit
  readonly time: MetricTimeKind
  readonly currencyBasis: MetricCurrencyBasis
  /** Tables the SQL reads. */
  readonly inputs: readonly string[]
  /** When a result is `incomplete` or `unknown`. */
  readonly completeness: string
  /** What is deliberately NOT in the number. */
  readonly excludes: readonly string[]
  /** Which scope fields the metric honours (the others are ignored, and the result's `scope` says so). */
  readonly filters: readonly ReportFilter[]
}

export type ReportFilter = 'dates' | 'dateBasis' | 'accountIds' | 'currency' | 'category' | 'groupBy'

export const SALES_STATES_NOTE = 'orders with payment state paid, partially_refunded or refunded and a cancellation state other than cancelled'

export const METRIC_CATALOG: readonly MetricDefinition[] = [
  {
    id: 'sales.revenue', version: 1, title: 'Sales and net item revenue', unit: 'money', time: 'interval', currencyBasis: 'per_currency',
    definition: `Gross item revenue = unit price times quantity of every order line of ${SALES_STATES_NOTE}, before refunds. Refunds = the recorded refund entries (negative). Net item revenue = gross plus refunds. Orders, lines and units are counted.`,
    inputs: ['customer_orders', 'order_lines', 'financial_entries', 'marketplace_accounts'],
    completeness: 'The refund figure of a refunded or partially refunded order is unknown until a refund amount is recorded; an order that was never refunded has a known refund of zero. Net is incomplete while any refund is missing.',
    excludes: ['tax', 'shipping', 'cancelled orders', 'unpaid or failed orders', 'discounts (the unit price is what was charged)'],
    filters: ['dates', 'dateBasis', 'accountIds', 'currency', 'groupBy'],
  },
  {
    id: 'sales.contribution', version: 1, title: 'Contribution profit', unit: 'money', time: 'interval', currencyBasis: 'per_currency',
    definition: 'Contribution = net item revenue + shipping (collected positive, expense negative) + fees (negative) + other recorded adjustments - cost of goods sold. Cost of goods sold = the cost recorded ON THE ORDER LINE at the time of the sale (never the current product cost) times quantity.',
    inputs: ['customer_orders', 'order_lines', 'financial_entries', 'marketplace_accounts'],
    completeness: 'Incomplete when any order lacks a recorded fee, shipping or refund figure, or any line lacks a cost recorded at sale (or recorded in another currency than the line). Missing is never zero: the amount is only what is recorded and the component counts say what is missing.',
    excludes: ['tax', 'cancelled orders', 'unpaid or failed orders', 'costs in a currency other than the sale (no rates)', 'overheads and anything not recorded against an order'],
    filters: ['dates', 'dateBasis', 'accountIds', 'currency', 'groupBy'],
  },
  {
    id: 'finance.fees_refunds', version: 1, title: 'Fees and refunds', unit: 'money', time: 'interval', currencyBasis: 'per_currency',
    definition: 'Recorded fees and refunds of the selected orders next to their gross revenue, with the fee rate and refund rate (decimal ratios, 4 places, half-even) of gross. A rate is only given when its figure is known or estimated for every order.',
    inputs: ['customer_orders', 'order_lines', 'financial_entries', 'marketplace_accounts'],
    completeness: 'A fee is unknown for an order without a fee entry. Refunds as for sales.revenue. A rate is null (not zero) while its figure is incomplete or unknown, or gross is zero.',
    excludes: ['tax', 'cancelled orders', 'unpaid or failed orders'],
    filters: ['dates', 'dateBasis', 'accountIds', 'currency', 'groupBy'],
  },
  {
    id: 'inventory.valuation', version: 1, title: 'Inventory valuation', unit: 'money', time: 'snapshot', currencyBasis: 'per_currency',
    definition: 'Units on hand times the recorded unit cost of every non-archived product that has stock (reserved units are still owned and are counted, and shown separately). Valued at the CURRENT product cost, as of the report instant: the ledger knows past quantities but not past costs, so a past valuation is not offered.',
    inputs: ['products'],
    completeness: 'A product with stock and no recorded cost is counted in unknownCost (products and units), never valued at zero; the value is then incomplete.',
    excludes: ['archived products', 'products with no stock', 'sold units'],
    filters: ['currency', 'category'],
  },
  {
    id: 'inventory.age', version: 1, title: 'Inventory age', unit: 'count', time: 'snapshot', currencyBasis: 'per_currency',
    definition: 'Units, products and valuation of stock on hand grouped by age. The age is the number of calendar days (in the report time zone) between the date the product record was created and the as-of date; the purchase date is not recorded. Buckets: 0-30, 31-90, 91-180, 181-365, 366+ days.',
    inputs: ['products'],
    completeness: 'As for inventory.valuation (unit cost missing is counted, not zero).',
    excludes: ['archived products', 'products with no stock'],
    filters: ['currency', 'category'],
  },
  {
    id: 'inventory.sell_through', version: 1, title: 'Sell-through', unit: 'ratio', time: 'interval', currencyBasis: 'none',
    definition: 'Net units sold / (opening on-hand units + additions) for the interval, from the immutable inventory ledger. Units sold = on-hand decrease by sales. Reversals (cancellation and return restocks) reduce units sold. Additions = initial stock + positive manual adjustments and corrections. Negative adjustments and corrections (write-offs) are neither sold nor additions; they are reported separately and do not change the denominator.',
    inputs: ['inventory_movements', 'products'],
    completeness: 'The ratio is null (not zero) when opening plus additions is zero.',
    excludes: ['reservations (they do not change on-hand)'],
    filters: ['dates', 'category'],
  },
  {
    id: 'listings.coverage', version: 1, title: 'Listing coverage', unit: 'ratio', time: 'snapshot', currencyBasis: 'none',
    definition: 'Of the non-archived products with stock on hand that are not sold, how many have a listing that is observed active on each enabled marketplace account, how many are wanted active but not yet observed so, and how many have none. Coverage = live / eligible (decimal, 4 places, half-even).',
    inputs: ['products', 'listings', 'marketplace_accounts'],
    completeness: 'Observed state comes from the last observation, not a live call; a listing whose observed state is unknown counts as not live. The ratio is null when no product is eligible.',
    excludes: ['the manual pseudo account', 'disabled accounts', 'archived and sold products'],
    filters: ['accountIds', 'category'],
  },
  {
    id: 'operations.automation', version: 1, title: 'Automation and AI cost', unit: 'micros', time: 'interval', currencyBasis: 'per_currency',
    definition: 'Background jobs created in the interval by status, and AI generations created in the interval by status with their recorded cost in millionths of the currency, per currency.',
    inputs: ['job_records', 'ai_generations'],
    completeness: 'A generation without a recorded cost is counted in unknownCost, never costed at zero; the AI cost is then incomplete.',
    excludes: ['provider-side charges that were not recorded'],
    filters: ['dates'],
  },
]

const BY_ID = new Map(METRIC_CATALOG.map((m) => [m.id, m]))
export function metricDefinition(id: MetricId): MetricDefinition {
  const found = BY_ID.get(id)
  if (!found) throw new Error(`unknown metric ${String(id)}`)
  return found
}
export const isMetricId = (value: unknown): value is MetricId => typeof value === 'string' && BY_ID.has(value as MetricId)

// ---------------------------------------------------------------------------------------------------------------------------------
// Scope: the filters, time zone and date basis of a report. Validated here, applied in SQL.

export const REPORT_DATE_BASES = ['ordered', 'paid'] as const
export type ReportDateBasis = (typeof REPORT_DATE_BASES)[number]
export const REPORT_GROUPS = ['none', 'account', 'month'] as const
export type ReportGroup = (typeof REPORT_GROUPS)[number]
export const MAX_REPORT_DAYS = 3660

export type ReportScope = {
  readonly timezone: string
  /** First and last LOCAL calendar date (inclusive), `YYYY-MM-DD`, in `timezone`. */
  readonly from: string
  readonly to: string
  readonly dateBasis: ReportDateBasis
  /** Restrict to one currency; absent = every currency, each reported separately. */
  readonly currency: string | null
  readonly accountIds: readonly string[] | null
  readonly category: string | null
  readonly groupBy: ReportGroup
}

export type ScopeInput = {
  readonly timezone?: string | null
  readonly from: string
  readonly to: string
  readonly dateBasis?: string
  readonly currency?: string | null
  readonly accountIds?: readonly string[] | null
  readonly category?: string | null
  readonly groupBy?: string
}

export type ScopeRefusal =
  | 'invalid_timezone' | 'invalid_date' | 'range_reversed' | 'range_too_long' | 'invalid_date_basis' | 'invalid_currency' | 'invalid_account' | 'invalid_group' | 'invalid_category'

const LOCAL_DATE = /^(\d{4})-(\d{2})-(\d{2})$/
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

/** A real calendar date (rejects 2026-02-30), as a UTC day number for range arithmetic; null when invalid. */
export function localDateNumber(text: string): number | null {
  const m = LOCAL_DATE.exec(text)
  if (!m) return null
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])]
  const t = Date.UTC(y, mo - 1, d)
  const back = new Date(t)
  if (back.getUTCFullYear() !== y || back.getUTCMonth() !== mo - 1 || back.getUTCDate() !== d) return null
  return Math.floor(t / 86_400_000)
}

export function isValidTimeZone(zone: unknown): zone is string {
  if (typeof zone !== 'string' || zone.length === 0 || zone.length > 64 || !/^[A-Za-z0-9_+\-/]+$/.test(zone)) return false
  try {
    new Intl.DateTimeFormat('en-GB', { timeZone: zone })
    return true
  } catch {
    return false
  }
}

/**
 * Validates and normalises a scope. `defaults` are the workspace configuration (decision #17: EUR and Europe/Helsinki unless the
 * workspace says otherwise). Returns a refusal code instead of throwing: callers map it to their own error.
 */
export function resolveScope(input: ScopeInput, defaults: { readonly timezone?: string | null } = {}): { readonly ok: true; readonly scope: ReportScope } | { readonly ok: false; readonly code: ScopeRefusal } {
  const timezone = input.timezone ?? defaults.timezone ?? REPORT_DEFAULT_TIMEZONE
  if (!isValidTimeZone(timezone)) return { ok: false, code: 'invalid_timezone' }
  const a = localDateNumber(input.from)
  const b = localDateNumber(input.to)
  if (a === null || b === null) return { ok: false, code: 'invalid_date' }
  if (b < a) return { ok: false, code: 'range_reversed' }
  if (b - a + 1 > MAX_REPORT_DAYS) return { ok: false, code: 'range_too_long' }
  const dateBasis = input.dateBasis ?? 'ordered'
  if (!(REPORT_DATE_BASES as readonly string[]).includes(dateBasis)) return { ok: false, code: 'invalid_date_basis' }
  const currency = input.currency ?? null
  if (currency !== null && !isCurrency(currency)) return { ok: false, code: 'invalid_currency' }
  const accountIds = input.accountIds && input.accountIds.length > 0 ? [...new Set(input.accountIds)].sort() : null
  if (accountIds && (accountIds.length > 100 || accountIds.some((id) => !UUID.test(id)))) return { ok: false, code: 'invalid_account' }
  const groupBy = input.groupBy ?? 'none'
  if (!(REPORT_GROUPS as readonly string[]).includes(groupBy)) return { ok: false, code: 'invalid_group' }
  const category = input.category ?? null
  if (category !== null && (category.length === 0 || category.length > 200)) return { ok: false, code: 'invalid_category' }
  return { ok: true, scope: { timezone, from: input.from, to: input.to, dateBasis: dateBasis as ReportDateBasis, currency, accountIds, category, groupBy: groupBy as ReportGroup } }
}

/** The currency a screen shows first when it needs ONE: the workspace default, else EUR. It is a presentation default, never a conversion target. */
export const reportDisplayCurrency = (workspaceDefault: string | null | undefined): string =>
  workspaceDefault && isCurrency(workspaceDefault) ? workspaceDefault : REPORT_DEFAULT_CURRENCY

// ---------------------------------------------------------------------------------------------------------------------------------
// The stamp of a result and the figure fold

export type MetricStamp = {
  readonly metricId: MetricId
  readonly metricVersion: number
  /** The instant the read-consistent snapshot was taken (ISO 8601 UTC). Every metric of one report shares it. */
  readonly asOf: string
  readonly scope: ReportScope
  /** The instants the local dates resolved to: [from, to) in UTC. Null for a snapshot metric (the dates do not apply). */
  readonly interval: { readonly from: string; readonly to: string } | null
}

export type StatusCounts = { readonly known: number; readonly estimated: number; readonly incomplete: number; readonly unknown: number }
export const EMPTY_COUNTS: StatusCounts = { known: 0, estimated: 0, incomplete: 0, unknown: 0 }

/** A money total together with how complete it is. `amountMinor` is what is RECORDED (null only when nothing at all is recorded). */
export type ReportFigure = {
  readonly status: FigureStatus
  readonly amountMinor: bigint | null
  readonly currency: string
  /** Over how many units (orders for finance figures, lines for cost, products for inventory) each status applies. */
  readonly counts: StatusCounts
}

/**
 * Folds a recorded sum and per-unit status counts into one figure. No units at all is a known zero (an empty selection has nothing
 * missing). Every unit unknown is `unknown` with a null amount (not zero). Some unknown or incomplete units make the total
 * `incomplete`: the amount is what is recorded. Otherwise estimated if any unit is, else known.
 */
export function foldFigure(sumMinor: bigint, counts: StatusCounts, currency: string): ReportFigure {
  const total = counts.known + counts.estimated + counts.incomplete + counts.unknown
  if (total === 0) return { status: 'known', amountMinor: 0n, currency, counts }
  if (counts.unknown === total) return { status: 'unknown', amountMinor: null, currency, counts }
  const status: FigureStatus = counts.unknown > 0 || counts.incomplete > 0 ? 'incomplete' : counts.estimated > 0 ? 'estimated' : 'known'
  return { status, amountMinor: sumMinor, currency, counts }
}

/**
 * Status of a figure that is a sum of components (contribution). Any component that is incomplete or unknown makes the sum incomplete;
 * otherwise estimated if any is, else known. An unknown component is never read as zero: it is the reason the status is `incomplete`.
 */
export function combineStatuses(statuses: readonly FigureStatus[]): FigureStatus {
  if (statuses.some((s) => s === 'incomplete' || s === 'unknown')) return 'incomplete'
  return statuses.some((s) => s === 'estimated') ? 'estimated' : 'known'
}

/** A figure is a usable number for a derived rate only when it is known or estimated. */
export const figureUsable = (f: ReportFigure): boolean => f.status === 'known' || f.status === 'estimated'

export const RATIO_SCALE = 4

/**
 * numerator / denominator as an exact decimal string with `scale` places, rounded half-even ("0.1250"); null when the denominator is
 * not positive (the ratio is undefined, not zero). Negative numerators keep their sign ("-0.0500").
 */
export function decimalRatio(numerator: bigint, denominator: bigint, scale: number = RATIO_SCALE): string | null {
  if (denominator <= 0n) return null
  const factor = 10n ** BigInt(scale)
  const scaled = divideRounded(numerator * factor, denominator, 'half_even')
  const negative = scaled < 0n
  const digits = (negative ? -scaled : scaled).toString().padStart(scale + 1, '0')
  const whole = digits.slice(0, digits.length - scale)
  const fraction = digits.slice(digits.length - scale)
  return `${negative ? '-' : ''}${whole}${scale > 0 ? '.' + fraction : ''}`
}

/** Age buckets of inventory.age: the lower bounds (days) of every bucket after the first, and their labels. */
export const AGE_BUCKET_LOWER_BOUNDS_DAYS = [31, 91, 181, 366] as const
export const AGE_BUCKET_LABELS = ['0-30', '31-90', '91-180', '181-365', '366+'] as const
/** The bucket index of an age in whole days (a negative age, from a clock skew, counts as 0). */
export function ageBucketIndex(days: number): number {
  let index = 0
  for (const bound of AGE_BUCKET_LOWER_BOUNDS_DAYS) if (days >= bound) index += 1
  return index
}

// ---------------------------------------------------------------------------------------------------------------------------------
// Wire format (JSON, SSE, exports): a bigint never reaches JSON.stringify and a JSON number loses precision above 2^53 (decision #79).

/**
 * Converts a result to a JSON-safe value: every bigint becomes a decimal STRING (so a Money is `{ minor: "1234", currency }`, the
 * shape of `moneyToJSON`, and a figure's `amountMinor` is a string or null), every Date an ISO string. Objects and arrays recurse;
 * nothing is rounded or reformatted.
 */
export function toWire(value: unknown): unknown {
  if (typeof value === 'bigint') return value.toString()
  if (value instanceof Date) return value.toISOString()
  if (Array.isArray(value)) return value.map(toWire)
  if (value !== null && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, toWire(v)]))
  return value
}
