// Pure helpers of the Reports screen (task RPT02): URL search state (with the filters that were IGNORED, so the screen can say so), the request for the server, period presets,
// which filters a section does not honour, exact money and ratio text, and the widths of the bar charts. No React and no server calls, so every rule is unit-tested without a DOM.
// Numbers are never recomputed here: money stays the exact decimal string the server sent, a ratio stays its decimal string, and an unknown figure never becomes 0.
import { METRIC_CATALOG, REPORT_DATE_BASES, REPORT_GROUPS, isCurrency, metricDefinition, type MetricId, type ReportFilter } from '@marketplace/domain'
import { z } from 'zod'
import type { ReportDto } from '@/server/reports-dto'
import type { ReportInput } from '@/server/reports-schemas'
import { formatPrice } from './format'
import { figureNote, isKnownFigureStatus } from './sales-messages'

export const REPORT_TABS = ['sales', 'inventory', 'listings', 'operations'] as const
export type ReportTab = (typeof REPORT_TABS)[number]
/** One report call runs the metrics of ONE section, in one snapshot. */
export const TAB_METRICS: Record<ReportTab, readonly MetricId[]> = {
  sales: ['sales.revenue', 'sales.contribution', 'finance.fees_refunds'],
  inventory: ['inventory.valuation', 'inventory.age', 'inventory.sell_through'],
  listings: ['listings.coverage'],
  operations: ['operations.automation'],
}
export const DEFAULT_PERIOD_DAYS = 30
export const REPORT_POLL_MS = 5 * 60_000

const localDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)
const FIELDS = {
  tab: z.enum(REPORT_TABS),
  from: localDate,
  to: localDate,
  basis: z.enum(REPORT_DATE_BASES),
  cur: z.string().regex(/^[A-Z]{3}$/),
  acct: z.uuid(),
  cat: z.string().trim().min(1).max(200),
  group: z.enum(REPORT_GROUPS),
} as const
export type ReportSearch = {
  tab?: ReportTab
  from?: string
  to?: string
  basis?: (typeof REPORT_DATE_BASES)[number]
  cur?: string
  acct?: string
  cat?: string
  group?: (typeof REPORT_GROUPS)[number]
  /** Filters in the address that this build could not read. They are NOT applied; the screen says so. Never written back to the address. */
  ignored?: string[]
}
export const SEARCH_KEYS = Object.keys(FIELDS) as (keyof typeof FIELDS)[]
export const FILTER_NAME: Record<string, string> = { tab: 'section', from: 'start date', to: 'end date', basis: 'date basis', cur: 'currency', acct: 'account', cat: 'category', group: 'grouping' }

/**
 * Reads the address. A value that does not fit is dropped from the search AND named in `ignored` (a report must never quietly run with other filters than the ones in the
 * link). Keys this build does not know are named too.
 */
export function parseReportSearch(raw: Record<string, unknown>): ReportSearch {
  const out: Record<string, unknown> = {}
  const ignored: string[] = []
  for (const [key, value] of Object.entries(raw)) {
    if (key === 'ignored') continue
    if (!Object.hasOwn(FIELDS, key)) { ignored.push(key); continue }
    if (value === undefined || value === '') continue
    const parsed = FIELDS[key as keyof typeof FIELDS].safeParse(typeof value === 'number' ? String(value) : value)
    if (parsed.success) out[key] = parsed.data
    else ignored.push(key)
  }
  if (ignored.length > 0) out.ignored = ignored.slice(0, 10).map((k) => k.slice(0, 40))
  return out as ReportSearch
}

/** The address for a search: defaults and the `ignored` list are never written to it. */
export function compactReportSearch(search: ReportSearch): ReportSearch {
  const next: ReportSearch = { ...search }
  delete next.ignored
  if (next.tab === 'sales') delete next.tab
  if (next.basis === 'ordered') delete next.basis
  if (next.group === 'none') delete next.group
  for (const key of Object.keys(next) as (keyof ReportSearch)[]) if (next[key] === undefined || next[key] === '') delete next[key]
  return next
}
export const ignoredFilterNames = (search: ReportSearch): string[] => (search.ignored ?? []).map((k) => FILTER_NAME[k] ?? 'an unknown option')

// ------------------------------------------------------------------------------------------------------------------ dates

const DAY_MS = 86_400_000
const dayNumber = (text: string): number => { const [y, m, d] = text.split('-').map(Number) as [number, number, number]; return Math.round(Date.UTC(y, m - 1, d) / DAY_MS) }
const dayText = (n: number): string => new Date(n * DAY_MS).toISOString().slice(0, 10)
export const addDays = (date: string, days: number): string => dayText(dayNumber(date) + days)

/** Today's calendar date in a time zone (`YYYY-MM-DD`). An unknown zone falls back to UTC (the report shows its resolved zone, so it is never silently another one). */
export function todayIn(timeZone: string | null | undefined, now: Date): string {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', { timeZone: timeZone ?? 'UTC', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(now)
    const get = (type: string) => parts.find((p) => p.type === type)?.value ?? ''
    return `${get('year')}-${get('month')}-${get('day')}`
  } catch {
    return now.toISOString().slice(0, 10)
  }
}

export const PERIOD_PRESETS = [
  { id: 'last30', label: 'Last 30 days' },
  { id: 'last90', label: 'Last 90 days' },
  { id: 'thisMonth', label: 'This month' },
  { id: 'lastMonth', label: 'Last month' },
  { id: 'thisYear', label: 'This year' },
  { id: 'lastYear', label: 'Last year' },
] as const
export type PresetId = (typeof PERIOD_PRESETS)[number]['id']

export function presetRange(id: PresetId, today: string): { from: string; to: string } {
  const [y, m] = today.split('-').map(Number) as [number, number]
  const first = (year: number, month: number) => `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-01`
  switch (id) {
    case 'last30': return { from: addDays(today, -(DEFAULT_PERIOD_DAYS - 1)), to: today }
    case 'last90': return { from: addDays(today, -89), to: today }
    case 'thisMonth': return { from: first(y, m), to: today }
    case 'lastMonth': { const start = m === 1 ? first(y - 1, 12) : first(y, m - 1); return { from: start, to: addDays(first(y, m), -1) } }
    case 'thisYear': return { from: first(y, 1), to: today }
    case 'lastYear': return { from: first(y - 1, 1), to: `${String(y - 1).padStart(4, '0')}-12-31` }
  }
}
/** The preset that exactly matches a range, if any (so the select shows it). */
export const matchingPreset = (from: string, to: string, today: string): PresetId | '' => PERIOD_PRESETS.find((p) => { const r = presetRange(p.id, today); return r.from === from && r.to === to })?.id ?? ''

/** The period of a search with the defaults filled in (last 30 days up to today in the workspace time zone). */
export function effectivePeriod(search: ReportSearch, today: string): { from: string; to: string } {
  const to = search.to ?? today
  const from = search.from ?? addDays(to, -(DEFAULT_PERIOD_DAYS - 1))
  return { from, to }
}

/** What goes to the server. The scope is checked there (real dates, order, length, currency); a refusal comes back as a code the screen shows. */
export function searchToReportInput(search: ReportSearch, today: string): ReportInput {
  const { from, to } = effectivePeriod(search, today)
  const tab = search.tab ?? 'sales'
  return {
    from, to,
    ...(search.basis ? { dateBasis: search.basis } : {}),
    ...(search.cur ? { currency: search.cur } : {}),
    ...(search.acct ? { accountIds: [search.acct] } : {}),
    ...(search.cat ? { category: search.cat } : {}),
    ...(search.group ? { groupBy: search.group } : {}),
    metrics: [...TAB_METRICS[tab]],
  }
}

export const reportFilterCount = (search: ReportSearch): number => [search.basis, search.cur, search.acct, search.cat, search.group].filter((v) => v !== undefined && v !== 'ordered' && v !== 'none').length

// ------------------------------------------------------------------------------------------------------------------ which filters a section honours

const FILTER_WORD: Record<ReportFilter, string> = { dates: 'the period', dateBasis: 'the date basis', accountIds: 'the account', currency: 'the currency', category: 'the category', groupBy: 'the grouping' }

/** The filters the owner chose that NO metric of this section honours (from the catalog), so a filter that does nothing is said to do nothing. */
export function ignoredByTab(tab: ReportTab, search: ReportSearch): string[] {
  const honoured = new Set<ReportFilter>(TAB_METRICS[tab].flatMap((id) => metricDefinition(id).filters))
  const chosen: ReportFilter[] = []
  if (search.basis && search.basis !== 'ordered') chosen.push('dateBasis')
  if (search.cur) chosen.push('currency')
  if (search.acct) chosen.push('accountIds')
  if (search.cat) chosen.push('category')
  if (search.group && search.group !== 'none') chosen.push('groupBy')
  if (search.from || search.to) chosen.push('dates')
  return chosen.filter((f) => !honoured.has(f)).map((f) => FILTER_WORD[f])
}
/** Metrics of the section that are snapshots: they show the state at the as-of time, whatever the period. */
export const snapshotMetrics = (tab: ReportTab): MetricId[] => TAB_METRICS[tab].filter((id) => metricDefinition(id).time === 'snapshot')
export const metricTitle = (id: MetricId): string => metricDefinition(id).title
export const catalogVersions = (): Record<string, number> => Object.fromEntries(METRIC_CATALOG.map((m) => [m.id, m.version]))

// ------------------------------------------------------------------------------------------------------------------ money, figures, ratios

export type AmountWire = { minor: string; currency: string }
/** An exact amount. A currency this build has no exponent for is shown as the stored number plus its code, never converted. */
export function amountText(amount: AmountWire | null | undefined, locale?: string): string {
  if (!amount) return '—'
  if (!isCurrency(amount.currency)) return `${amount.minor} ${amount.currency} (smallest units)`
  return formatPrice({ minor: amount.minor, currency: amount.currency }, locale)
}

export type FigureWire = { status: string; amountMinor: string | null; currency: string; counts: { known: number; estimated: number; incomplete: number; unknown: number } }
export type FigureUnit = 'orders' | 'lines' | 'products' | 'generations'
export type FigureView = { text: string; unknown: boolean; /** The sentence under the amount: what is missing, never blank for anything but a known figure. */ note: string; status: string }

/**
 * A figure for display. Known: the amount. Estimated and incomplete: the amount that IS recorded with a sentence saying how much is missing. Unknown (or a status this build does not
 * know): the word Unknown, or "not confirmed", and the reason. An unknown figure is never 0.
 */
export function figureView(figure: FigureWire, unit: FigureUnit, locale?: string): FigureView {
  const total = figure.counts.known + figure.counts.estimated + figure.counts.incomplete + figure.counts.unknown
  const missing = figure.counts.unknown + figure.counts.incomplete
  const amount = figure.amountMinor === null ? null : amountText({ minor: figure.amountMinor, currency: figure.currency }, locale)
  if (!isKnownFigureStatus(figure.status)) return { text: amount ?? 'Unknown', unknown: true, note: figureNote(figure.status), status: figure.status }
  if (figure.status === 'unknown' || amount === null) {
    return { text: 'Unknown', unknown: true, note: total === 0 ? 'Nothing is recorded.' : total === 1 ? `Not recorded for this ${unitOne(unit)}.` : `Not recorded for any of the ${total} ${unit}.`, status: 'unknown' }
  }
  if (figure.status === 'incomplete') return { text: amount, unknown: false, note: `Incomplete: ${missing} of ${total} ${unit} missing or partly recorded. The amount is only what is recorded.`, status: 'incomplete' }
  if (figure.status === 'estimated') return { text: amount, unknown: false, note: 'Estimated: part of this is an estimate, not a confirmed amount.', status: 'estimated' }
  return { text: amount, unknown: false, note: '', status: 'known' }
}
const unitOne = (unit: FigureUnit): string => ({ orders: 'order', lines: 'order line', products: 'product', generations: 'generation' })[unit]
/** One plain string for a figure (accessible names, chart labels). */
export const figureText = (view: FigureView): string => (view.unknown ? (view.text === 'Unknown' ? 'Unknown' : `${view.text} (not confirmed)`) : view.status === 'known' ? view.text : `${view.text} (${view.status})`)

/** `"0.1250"` -> `"12.50%"`, exactly (string arithmetic, no float). A null ratio is not a number: the caller says why. Anything not shaped like a 4-place ratio shows as not confirmed. */
export function ratioPercent(ratio: string | null | undefined): string | null {
  if (ratio === null || ratio === undefined) return null
  const m = /^(-?)(\d+)\.(\d{4})$/.exec(ratio)
  if (!m) return null
  const whole = BigInt(m[2]!) * 100n + BigInt(m[3]!.slice(0, 2))
  return `${m[1]}${whole.toString()}.${m[3]!.slice(2)}%`
}

/** AI cost in millionths of a currency unit, as text. Exact: bigint arithmetic on the decimal string. */
export function microsText(micros: string | null, currency: string): string {
  if (micros === null || !/^-?\d+$/.test(micros)) return 'Unknown'
  const negative = micros.startsWith('-')
  const digits = (negative ? micros.slice(1) : micros).padStart(7, '0')
  const whole = digits.slice(0, -6)
  const frac = digits.slice(-6).replace(/0+$/, '').padEnd(2, '0')
  return `${negative ? '-' : ''}${whole}.${frac} ${currency}`
}

// ------------------------------------------------------------------------------------------------------------------ chart geometry

/** Bar widths in percent (0 to 100, one decimal) of the largest absolute value. A null (unknown) value has NO bar (width null), never a zero-width one. Exact bigint arithmetic. */
export function barWidths(values: readonly (string | null)[]): (number | null)[] {
  const parsed = values.map((v) => (v !== null && /^-?\d+$/.test(v) ? BigInt(v) : null))
  const abs = parsed.map((v) => (v === null ? null : v < 0n ? -v : v))
  const max = abs.reduce<bigint>((a, v) => (v !== null && v > a ? v : a), 0n)
  return abs.map((v) => (v === null ? null : max === 0n ? 0 : Number((v * 1000n) / max) / 10))
}

/** `2026-05` -> `May 2026` (a month bucket of the report time zone). Anything else is shown as it is. */
export function monthLabel(bucket: string, locale = 'en'): string {
  const m = /^(\d{4})-(\d{2})$/.exec(bucket)
  if (!m) return bucket
  return new Intl.DateTimeFormat(locale, { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, 1)))
}

export type ReportMetricWire<K extends MetricId> = NonNullable<ReportDto['metrics'][K]>
export const sumUnits = (rows: readonly { units: number }[]): number => rows.reduce((a, r) => a + r.units, 0)
