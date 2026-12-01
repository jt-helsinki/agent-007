// Pure helpers of the Sales screens (task S05): URL search state, the list input, the exact-money form parsing, idempotency keys and what a figure shows.
// No React and no server calls, so every rule is unit-tested without a DOM.
import { CONFLICT_RESOLUTION_KINDS, FULFILMENT_STATES, MoneyError, PAYMENT_STATES, moneyToJSON, parseMoney, type MoneyJson } from '@marketplace/domain'
import { z } from 'zod'
import type { FigureDto } from '@/server/sales-dto'
import type { listConflictsInput, listSalesInput } from '@/server/sales-schemas'
import { formatPrice } from './format'
import { errorCode, publicMessage } from './messages'
import { figureNote, isKnownFigureStatus, salesErrorText } from './sales-messages'

export const SALES_TABS = ['orders', 'conflicts'] as const
export const SALES_PAGE_SIZE = 25
export const SORT_KEYS = ['ordered', 'order', 'sku'] as const
export const CONFLICT_VIEWS = ['open', 'closed', 'all'] as const
export const MATCH_VALUES = ['matched', 'unmatched'] as const
export const CONFLICT_STATE_VALUES = ['open', 'resolved', 'dismissed', 'none'] as const
export { CONFLICT_RESOLUTION_KINDS }

const asText = (value: unknown) => (typeof value === 'number' ? String(value) : value)
const text = (max: number) => z.preprocess(asText, z.string().trim().min(1).max(max)).optional().catch(undefined)
const day = z.preprocess(asText, z.string().regex(/^\d{4}-\d{2}-\d{2}$/)).optional().catch(undefined)
const pageNumber = z.preprocess(asText, z.coerce.number().int().min(1).max(100_000)).optional().catch(undefined)

export const salesSearchSchema = z.object({
  tab: z.enum(SALES_TABS).optional().catch(undefined),
  q: text(100),
  account: z.preprocess(asText, z.uuid()).optional().catch(undefined),
  provider: z.preprocess(asText, z.string().regex(/^[a-z][a-z0-9_]*$/).max(40)).optional().catch(undefined),
  from: day,
  to: day,
  payment: z.enum(PAYMENT_STATES).optional().catch(undefined),
  fulfilment: z.enum(FULFILMENT_STATES).optional().catch(undefined),
  match: z.enum(MATCH_VALUES).optional().catch(undefined),
  conflict: z.enum(CONFLICT_STATE_VALUES).optional().catch(undefined),
  sort: z.enum(SORT_KEYS).optional().catch(undefined),
  dir: z.enum(['asc', 'desc']).optional().catch(undefined),
  page: pageNumber,
  /** Conflicts tab: which conflicts to list (default open). */
  cview: z.enum(CONFLICT_VIEWS).optional().catch(undefined),
  cpage: pageNumber,
})
export type SalesSearch = z.infer<typeof salesSearchSchema>

export const FILTER_KEYS = ['q', 'account', 'provider', 'from', 'to', 'payment', 'fulfilment', 'match', 'conflict'] as const

export function compactSalesSearch(search: SalesSearch): SalesSearch {
  const next: SalesSearch = { ...search }
  if (next.tab === 'orders') delete next.tab
  if (next.sort === 'ordered' && (next.dir === undefined || next.dir === 'desc')) { delete next.sort; delete next.dir }
  if (next.page === 1) delete next.page
  if (next.cpage === 1) delete next.cpage
  if (next.cview === 'open') delete next.cview
  for (const key of Object.keys(next) as (keyof SalesSearch)[]) if (next[key] === undefined || next[key] === '') delete next[key]
  return next
}
/** A filter change goes back to page one. */
export const withSalesFilters = (search: SalesSearch, change: Partial<SalesSearch>): SalesSearch => compactSalesSearch({ ...search, ...change, page: change.page })
export const withSalesPage = (search: SalesSearch, page: number): SalesSearch => compactSalesSearch({ ...search, page })
export const withConflictsPage = (search: SalesSearch, cpage: number): SalesSearch => compactSalesSearch({ ...search, cpage })
export const clearSalesFilters = (search: SalesSearch): SalesSearch => compactSalesSearch({ tab: search.tab })
export const hasSalesFilters = (s: SalesSearch): boolean => FILTER_KEYS.some((k) => s[k] !== undefined)
export const salesFilterCount = (s: SalesSearch): number => FILTER_KEYS.filter((k) => k !== 'q' && s[k] !== undefined).length

const dayStart = (value: string): Date | null => {
  const date = new Date(`${value}T00:00:00`)
  return Number.isNaN(date.getTime()) ? null : date
}

/** The list input of a search: `from` is the start of that day and `to` the start of the day AFTER it (exclusive bound), in the browser's time zone. */
export function searchToSalesInput(s: SalesSearch): z.input<typeof listSalesInput> {
  const input: Record<string, unknown> = { page: s.page ?? 1, pageSize: SALES_PAGE_SIZE, sort: s.sort ?? 'ordered', direction: s.dir ?? 'desc' }
  if (s.q) input.search = s.q
  if (s.account) input.accountIds = [s.account]
  if (s.provider) input.providerKeys = [s.provider]
  const from = s.from ? dayStart(s.from) : null
  if (from) input.from = from.toISOString()
  const to = s.to ? dayStart(s.to) : null
  if (to) { to.setDate(to.getDate() + 1); input.to = to.toISOString() }
  if (s.payment) input.paymentStates = [s.payment]
  if (s.fulfilment) input.fulfilmentStates = [s.fulfilment]
  if (s.match) input.match = s.match
  if (s.conflict) input.conflict = s.conflict
  return input as never
}

export function searchToConflictsInput(s: SalesSearch): z.input<typeof listConflictsInput> {
  const view = s.cview ?? 'open'
  return { page: s.cpage ?? 1, pageSize: SALES_PAGE_SIZE, ...(view === 'all' ? {} : { status: view }) }
}

// ------------------------------------------------------------------------------------------------------------------ figures

export type FigureView = { text: string; /** `unknown` / `incomplete` / `estimated` or '' */ note: string; unknown: boolean }

/** A recorded figure shows its amount; an unknown one reads "Unknown" (never 0, never blank); incomplete and estimated ones say so next to the amount. */
export function figureView(f: FigureDto, locale?: string): FigureView {
  if (!isKnownFigureStatus(f.status)) return { text: f.amount ? formatPrice(f.amount, locale) : 'Unknown', note: figureNote(f.status), unknown: true }
  if (f.status === 'unknown' || f.amount === null) return { text: 'Unknown', note: '', unknown: true }
  return { text: formatPrice(f.amount, locale), note: figureNote(f.status), unknown: false }
}
/** One readable string for a figure (cards, accessible names). */
export const figureText = (f: FigureDto, locale?: string): string => {
  const v = figureView(f, locale)
  return v.note && v.text !== 'Unknown' ? `${v.text} (${v.note.toLowerCase()})` : v.text
}

// ------------------------------------------------------------------------------------------------------------------ forms

/** One client-generated key per form instance (8 to 64 of A-Za-z0-9_-; a UUID fits). */
export function newIdempotencyKey(): string {
  const c = globalThis.crypto
  if (c && typeof c.randomUUID === 'function') return c.randomUUID()
  return `k${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`
}

export type MoneyParse = { ok: true; money: MoneyJson } | { ok: false; error: string }
const MONEY_ERRORS: Record<string, string> = {
  invalid_format: 'Enter a plain amount such as 12.50 (digits and one decimal point).',
  too_many_decimals: 'This currency does not have that many decimal places.',
  negative_not_allowed: 'The amount cannot be negative here.',
  overflow: 'The amount is too large.',
  unknown_currency: 'Choose a currency.',
}
/** Exact decimal text to `{ minor, currency }` (no floats). */
export function parseAmount(textValue: string, currency: string, options: { allowNegative?: boolean } = {}): MoneyParse {
  const trimmed = textValue.trim()
  if (trimmed === '') return { ok: false, error: 'Enter an amount.' }
  try {
    return { ok: true, money: moneyToJSON(parseMoney(trimmed, currency, options)) }
  } catch (error) {
    const code = error instanceof MoneyError ? error.code : 'invalid_format'
    return { ok: false, error: Object.hasOwn(MONEY_ERRORS, code) ? MONEY_ERRORS[code]! : MONEY_ERRORS.invalid_format! }
  }
}

export const MIN_NOTE = 3
export const MAX_NOTE = 1000
export function noteError(value: string, what: string): string | undefined {
  const n = value.trim().length
  if (n < MIN_NOTE) return `Write a ${what} of at least ${MIN_NOTE} characters.`
  if (n > MAX_NOTE) return `The ${what} is too long (at most ${MAX_NOTE} characters).`
  return undefined
}

/** Whole units from text, or null. */
export function parseUnits(value: string, max: number): number | null {
  const t = value.trim()
  if (!/^\d{1,9}$/.test(t)) return null
  const n = Number(t)
  return n >= 1 && n <= max ? n : null
}

/** `YYYY-MM-DDTHH:mm` in the browser's local time (the value of a datetime-local input), for "now". */
export function localDateTimeNow(now: Date = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0')
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}T${p(now.getHours())}:${p(now.getMinutes())}`
}
export function localDateTimeToIso(value: string): string | null {
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2})?$/.test(value)) return null
  const d = new Date(value)
  return Number.isNaN(d.getTime()) ? null : d.toISOString()
}

/** Focus a stable element after something closed and the opener may be gone: the selector first, then the fallback. */
export function restoreFocus(selector: string | null, fallback: () => HTMLElement | null) {
  requestAnimationFrame(() => {
    const active = document.activeElement
    if (active && active !== document.body && document.contains(active)) return
    const target = (selector ? document.querySelector<HTMLElement>(selector) : null) ?? fallback()
    target?.focus()
  })
}

/** A bounded poll of the removal progress (the detail while something is in flight). */
export const REMOVAL_POLL_MS = 5000
export const REMOVAL_POLL_MAX = 24
export const REMOVAL_POLL_MAX_FAILURES = 3
export const CONFLICT_COUNT_STALE_MS = 60_000

/** The sentence for a failed sales call: the sales code first, then the shared wording, never the raw error. */
export const salesPublicMessage = (error: unknown): string => salesErrorText(errorCode(error)) ?? publicMessage(error)
export const salesErrorCodeOf = (error: unknown): string | undefined => errorCode(error)

/** An address from marketplace data is a link only when it is plain http(s) (the server already filters; this is the second check). */
export const safeExternalUrl = (url: string | null | undefined): string | null => {
  if (!url) return null
  try {
    const u = new URL(url)
    return u.protocol === 'https:' || u.protocol === 'http:' ? u.toString() : null
  } catch {
    return null
  }
}
