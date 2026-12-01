// Pure helpers of the Listings screens (task M04): how a cell state looks, the URL search state, selection and the override draft.
// No React and no server calls here, so every rule is unit-tested without a DOM.
import { AlertCircle, CheckCircle, Clock, File06, HelpCircle, Minus, RefreshCw01, ShoppingBag01, UploadCloud01, XCircle } from '@untitledui/icons'
import { CELL_STATES, CHANNEL_FIELDS, CURRENCY_EXPONENTS, MoneyError, isCurrency, moneyToJSON, parseMoney, type CellState, type ChannelField, type ListingCommand, type MoneyJson } from '@marketplace/domain'
import type { FC } from 'react'
import { z } from 'zod'
import type { CellActionDto, CellDto, ChannelDto, ChannelFieldDto } from '@/server/listing-dto'
import type { flatListingsInput, listingMatrixInput } from '@/server/listing-schemas'
import { formatPrice } from './format'
import { STRUCTURAL_REASONS, reasonText } from './listing-messages'

// ------------------------------------------------------------------------------------------------------------------ cell states

type Tone = 'gray' | 'brand' | 'success' | 'warning' | 'error'
export type StateDisplay = { label: string; tone: Tone; icon: FC<{ className?: string }>; /** One line under the badge when the state needs it. */ note?: string }

// Text + icon + colour for every state (docs/product-design.md section 3). `unknown` is deliberately a WARNING with a question mark and a
// note: what the marketplace shows is not confirmed, so it must never read as inactive or safe. `Record<CellState, ...>` makes a new state a compile error.
export const STATE_DISPLAY: Record<CellState, StateDisplay> = {
  not_listed: { label: 'Not listed', tone: 'gray', icon: Minus },
  draft: { label: 'Draft', tone: 'gray', icon: File06 },
  publishing: { label: 'Publishing', tone: 'brand', icon: UploadCloud01 },
  active: { label: 'Active', tone: 'success', icon: CheckCircle },
  updating: { label: 'Updating', tone: 'brand', icon: RefreshCw01 },
  delisting: { label: 'Delisting', tone: 'warning', icon: Clock },
  delisted: { label: 'Delisted', tone: 'gray', icon: XCircle },
  sold: { label: 'Sold', tone: 'brand', icon: ShoppingBag01 },
  failed: { label: 'Failed', tone: 'error', icon: AlertCircle },
  unknown: { label: 'Unknown', tone: 'warning', icon: HelpCircle, note: 'Not confirmed with the marketplace. It may still be live.' },
}

/**
 * A state from a NEWER server than this screen: never a crash and never a quiet gray. It reads as `unknown` (a warning: not confirmed).
 * `Record<CellState, ...>` still makes a state this build knows about a compile error when it has no display.
 */
export const stateDisplay = (state: string): StateDisplay => (Object.hasOwn(STATE_DISPLAY, state) ? STATE_DISPLAY[state as CellState] : STATE_DISPLAY.unknown)
export const stateLabel = (state: string): string => stateDisplay(state).label
/** The desired state as words (`desiredDiffers`: shown next to the observed one). */
export const desiredLabel = (desired: CellDto['desiredState']): string => (desired === 'active' ? 'Wanted: active' : desired === 'inactive' ? 'Wanted: not active' : 'Wanted: not set')

export const APPROVAL_LABEL: Record<CellDto['approval']['status'], { label: string; tone: Tone }> = {
  none: { label: 'Not approved', tone: 'gray' },
  not_approved: { label: 'Not approved', tone: 'gray' },
  valid: { label: 'Approved', tone: 'success' },
  stale: { label: 'Approval out of date', tone: 'warning' },
}

/** An approval status from a newer server is a warning, never a quiet "Not approved". */
export const approvalDisplay = (status: string): { label: string; tone: Tone } =>
  Object.hasOwn(APPROVAL_LABEL, status) ? APPROVAL_LABEL[status as keyof typeof APPROVAL_LABEL] : { label: 'Approval not confirmed', tone: 'warning' }

export const ACTION_LABEL: Record<CellActionDto['action'], string> = {
  prepare: 'Prepare', validate: 'Check', approve: 'Approve', publish: 'Publish', update: 'Update', delist: 'Delist', retry: 'Retry', open: 'Open on marketplace',
}
export const isKnownAction = (action: string): action is CellActionDto['action'] => Object.hasOwn(ACTION_LABEL, action)
export const actionLabel = (action: string): string => (isKnownAction(action) ? ACTION_LABEL[action] : 'Another action')
/** A command this screen can run (a `retry` from a newer server may carry one it does not know). */
export const isListingCommand = (command: unknown): command is ListingCommand => command === 'publish' || command === 'update' || command === 'delist'

/** The actions a cell offers inline: the allowed ones, and the blocked ones that have a reason the owner can act on. `validate` lives in the channel panel. */
export function inlineActions(cell: CellDto): { allowed: CellActionDto[]; blocked: (CellActionDto & { sentence: string })[] } {
  const allowed: CellActionDto[] = []
  const blocked: (CellActionDto & { sentence: string })[] = []
  for (const action of cell.actions) {
    if (action.action === 'validate' || !isKnownAction(action.action)) continue
    // A retry without a command this screen can run would be a dead button: leave it out.
    if (action.action === 'retry' && !isListingCommand(action.command)) continue
    if (action.allowed) allowed.push(action)
    else if (action.reasons.some((r) => !STRUCTURAL_REASONS.has(r))) {
      const reason = action.reasons.find((r) => !STRUCTURAL_REASONS.has(r))!
      blocked.push({ ...action, sentence: reasonText(reason, action.fields) })
    }
  }
  return { allowed, blocked }
}

export const COMMAND_OF_ACTION: Partial<Record<CellActionDto['action'], ListingCommand>> = { publish: 'publish', update: 'update', delist: 'delist' }

// ------------------------------------------------------------------------------------------------------------------ URL state

export const LISTING_VIEWS = ['matrix', 'flat'] as const
export const DRIFT_VALUES = ['any', 'drifted', 'clean'] as const
export const PRODUCT_STATUS_VALUES = ['UNLISTED', 'LISTED', 'SOLD'] as const
export const LISTINGS_PAGE_SIZE = 25
/** At most this many listings can be selected for one command. */
export const SELECT_MAX = 200
/** The URL state that defines WHICH listings are on screen: a change of any of them drops the selection. */
export const searchScopeKey = (s: ListingsSearch): string => JSON.stringify([s.view ?? 'matrix', s.q ?? '', s.account ?? '', s.provider ?? '', s.status ?? '', s.state ?? '', s.drift ?? 'any', s.page ?? 1])

const asText = (value: unknown) => (typeof value === 'number' ? String(value) : value)
const text = (max: number) => z.preprocess(asText, z.string().trim().min(1).max(max)).optional().catch(undefined)

export const listingsSearchSchema = z.object({
  view: z.enum(LISTING_VIEWS).optional().catch(undefined),
  q: text(200),
  account: z.preprocess(asText, z.uuid()).optional().catch(undefined),
  provider: z.preprocess(asText, z.string().regex(/^[a-z][a-z0-9_]*$/).max(40)).optional().catch(undefined),
  status: z.enum(PRODUCT_STATUS_VALUES).optional().catch(undefined),
  state: z.enum(CELL_STATES).optional().catch(undefined),
  drift: z.enum(DRIFT_VALUES).optional().catch(undefined),
  page: z.preprocess(asText, z.coerce.number().int().min(1).max(100_000)).optional().catch(undefined),
})
export type ListingsSearch = z.infer<typeof listingsSearchSchema>

export function compactListingsSearch(search: ListingsSearch): ListingsSearch {
  const next: ListingsSearch = { ...search }
  if (next.view === 'matrix') delete next.view
  if (next.drift === 'any') delete next.drift
  if (next.page === 1) delete next.page
  for (const key of Object.keys(next) as (keyof ListingsSearch)[]) if (next[key] === undefined || next[key] === '') delete next[key]
  return next
}
/** A filter change goes back to page 1. */
export const withListingFilters = (search: ListingsSearch, change: Partial<ListingsSearch>): ListingsSearch => compactListingsSearch({ ...search, ...change, page: change.page })
export const withListingsPage = (search: ListingsSearch, page: number): ListingsSearch => compactListingsSearch({ ...search, page })
export const clearListingFilters = (search: ListingsSearch): ListingsSearch => compactListingsSearch({ view: search.view })
export const hasListingFilters = (s: ListingsSearch): boolean => Boolean(s.q || s.account || s.provider || s.status || s.state || (s.drift && s.drift !== 'any'))

type MatrixInput = z.input<typeof listingMatrixInput>
type FlatInput = z.input<typeof flatListingsInput>

function sharedFilters(s: ListingsSearch) {
  const f: Pick<MatrixInput, 'accountIds' | 'providerKeys' | 'statuses' | 'search' | 'listingStates' | 'drift'> = {}
  if (s.account) f.accountIds = [s.account]
  if (s.provider) f.providerKeys = [s.provider]
  if (s.status) f.statuses = [s.status]
  if (s.q) f.search = s.q
  if (s.state) f.listingStates = [s.state]
  if (s.drift && s.drift !== 'any') f.drift = s.drift
  return f
}
export const searchToMatrixInput = (s: ListingsSearch): MatrixInput => ({ ...sharedFilters(s), page: s.page ?? 1, pageSize: LISTINGS_PAGE_SIZE })
export const searchToFlatInput = (s: ListingsSearch): FlatInput => ({ ...sharedFilters(s), page: s.page ?? 1, pageSize: LISTINGS_PAGE_SIZE, sort: 'sku' })

// ------------------------------------------------------------------------------------------------------------------ targets and selection

export type Target = { listingId: string; productId: string; accountId: string; /** Words that name it in dialogs and results: "P-12 Brass holder on Main shop". */ label: string }
export const targetKey = (t: { listingId: string }) => t.listingId
export const isSelectable = (cell: CellDto): boolean => cell.listingId !== null

export type Selection = ReadonlyMap<string, Target>
export function toggleTarget(selection: Selection, target: Target, on: boolean): Selection {
  const next = new Map(selection)
  if (on) next.set(target.listingId, target)
  else next.delete(target.listingId)
  return next
}
/** Selected targets grouped per account (the bulk bar names the scope). */
export function selectionByAccount(selection: Selection, accountName: (id: string) => string): { accountId: string; name: string; count: number }[] {
  const counts = new Map<string, number>()
  for (const t of selection.values()) counts.set(t.accountId, (counts.get(t.accountId) ?? 0) + 1)
  return [...counts].map(([accountId, count]) => ({ accountId, name: accountName(accountId), count })).sort((a, b) => a.name.localeCompare(b.name))
}

export const targetLabel = (product: { sku: string; title: string | null; originalTitle: string }, account: { displayName: string }): string =>
  `${product.sku} ${product.title ?? product.originalTitle} on ${account.displayName}`

/** A fresh batch id for one CONFIRM (a double click on the same confirm reuses it, so the server answers `already_requested`, not a second batch). */
export function newBatchId(): string {
  const c = globalThis.crypto
  if (c && typeof c.randomUUID === 'function') return c.randomUUID()
  const bytes = new Uint8Array(16)
  c?.getRandomValues?.(bytes)
  bytes[6] = (bytes[6]! & 0x0f) | 0x40
  bytes[8] = (bytes[8]! & 0x3f) | 0x80
  const h = [...bytes].map((b) => b.toString(16).padStart(2, '0')).join('')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`
}

// ------------------------------------------------------------------------------------------------------------------ polling

export const BATCH_POLL_MS = 2500
export const BATCH_POLL_MAX = 120 // about five minutes, then the owner is told and can check again by hand
/** Consecutive failed checks after which polling stops (a success starts the count again). */
export const BATCH_POLL_MAX_FAILURES = 5
/** While a cell shows an open operation the matrix is read again at this interval, at most LIST_REFRESH_MAX times in a row (about five minutes). */
export const LIST_REFRESH_MS = 5000
export const LIST_REFRESH_MAX = 60
/** A cell whose last operation is not settled: queued, running or of uncertain outcome. */
export const hasOpenIntent = (cells: readonly Pick<CellDto, 'lastIntent'>[]): boolean =>
  cells.some((c) => c.lastIntent !== null && (c.lastIntent.status === 'pending' || c.lastIntent.status === 'in_progress' || c.lastIntent.status === 'uncertain'))

// ------------------------------------------------------------------------------------------------------------------ override draft

/** One editable line of the channel panel: the text the owner sees for the OVERRIDE ('' = inherit) plus, for the price, its currency. */
export type OverrideDraft = Record<ChannelField, string> & { priceCurrency: string }
export type OverrideErrors = Partial<Record<ChannelField, string>>

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v)

/** The text form of a stored override value. Attributes and policies are JSON (their values are not always plain text). */
export function overrideToText(field: ChannelField, value: unknown): string {
  if (value === null || value === undefined) return ''
  switch (field) {
    case 'price': return isRecord(value) && typeof value.minor === 'string' && typeof value.currency === 'string' ? decimalOf(value.minor, value.currency) : ''
    case 'keywords': return Array.isArray(value) ? value.join(', ') : ''
    case 'attributes':
    case 'policies': return isRecord(value) && Object.keys(value).length > 0 ? JSON.stringify(value, null, 2) : ''
    default: return typeof value === 'string' ? value : ''
  }
}
function decimalOf(minor: string, currency: string): string {
  if (!isCurrency(currency) || !/^-?\d+$/.test(minor)) return ''
  try { return moneyDecimal(minor, currency) } catch { return '' }
}
function moneyDecimal(minor: string, currency: string): string {
  const exponent = CURRENCY_EXPONENTS[currency as keyof typeof CURRENCY_EXPONENTS]
  const negative = minor.startsWith('-')
  const digits = (negative ? minor.slice(1) : minor).padStart(exponent + 1, '0')
  const whole = digits.slice(0, digits.length - exponent)
  return `${negative ? '-' : ''}${whole}${exponent > 0 ? '.' + digits.slice(digits.length - exponent) : ''}`
}

/** The same text for what the product shares (shown read-only as the inherited value). */
export function inheritedText(field: ChannelFieldDto): string {
  const v = field.inherited
  if (v === null || v === undefined) return ''
  if (field.field === 'price') return isRecord(v) && typeof v.minor === 'string' && typeof v.currency === 'string' ? `${decimalOf(v.minor, v.currency)} ${v.currency}`.trim() : ''
  return overrideToText(field.field, v)
}

export function draftFromChannel(channel: Pick<ChannelDto, 'fields' | 'product'>): OverrideDraft {
  const draft = { priceCurrency: channel.product.currency ?? '' } as OverrideDraft
  for (const f of CHANNEL_FIELDS) draft[f] = ''
  for (const f of channel.fields) {
    draft[f.field] = overrideToText(f.field, f.override)
    if (f.field === 'price' && isRecord(f.override) && typeof f.override.currency === 'string') draft.priceCurrency = f.override.currency
  }
  return draft
}

export const splitKeywordText = (t: string): string[] => [...new Set(t.split(',').map((k) => k.trim()).filter(Boolean))]

export function changedDraftFields(base: OverrideDraft, draft: OverrideDraft): ChannelField[] {
  return CHANNEL_FIELDS.filter((f) => {
    if (f === 'price') return draft.price.trim() !== base.price.trim() || (draft.price.trim() !== '' && draft.priceCurrency !== base.priceCurrency)
    if (f === 'keywords') return splitKeywordText(draft.keywords).join('\u0000') !== splitKeywordText(base.keywords).join('\u0000')
    return draft[f].trim() !== base[f].trim()
  })
}

/** Builds the server patch (`{ field: value | null }`) from the changed lines; local errors are named per field and nothing is sent. */
export function buildOverridePatch(base: OverrideDraft, draft: OverrideDraft): { ok: true; patch: Record<string, unknown>; changed: ChannelField[] } | { ok: false; errors: OverrideErrors } {
  const changed = changedDraftFields(base, draft)
  const errors: OverrideErrors = {}
  const patch: Record<string, unknown> = {}
  for (const f of changed) {
    const raw = draft[f].trim()
    if (raw === '') { patch[f] = null; continue }
    if (f === 'price') {
      if (!isCurrency(draft.priceCurrency)) { errors.price = 'Choose a currency for the price.'; continue }
      try { patch.price = moneyToJSON(parseMoney(raw, draft.priceCurrency)) } catch (error) {
        errors.price = error instanceof MoneyError && error.code === 'too_many_decimals' ? `${draft.priceCurrency} allows ${CURRENCY_EXPONENTS[draft.priceCurrency]} decimal places.` : 'Enter an amount such as 12.50.'
      }
    } else if (f === 'keywords') patch.keywords = splitKeywordText(raw)
    else if (f === 'attributes' || f === 'policies') {
      try {
        const parsed: unknown = JSON.parse(raw)
        if (!isRecord(parsed)) errors[f] = 'Enter a JSON object, for example {"Material": "Brass"}.'
        else patch[f] = parsed
      } catch { errors[f] = 'Enter a JSON object, for example {"Material": "Brass"}.' }
    } else patch[f] = raw
  }
  return Object.keys(errors).length > 0 ? { ok: false, errors } : { ok: true, patch, changed }
}

/** "Reset to inherited": clears the draft line (an empty line means no override). */
export const resetField = (draft: OverrideDraft, field: ChannelField): OverrideDraft => ({ ...draft, [field]: '' })

/** Fields whose draft differs from the latest server version AND from the base this edit started from (a conflict on that field). */
export function conflictingFields(base: OverrideDraft, mine: OverrideDraft, latest: OverrideDraft): ChannelField[] {
  return changedDraftFields(base, mine).filter((f) => changedDraftFields(base, latest).includes(f) && changedDraftFields(latest, mine).includes(f))
}
/** Re-applies MY changed fields on top of the latest server values. */
export function reapplyDraft(base: OverrideDraft, mine: OverrideDraft, latest: OverrideDraft): OverrideDraft {
  const out = { ...latest }
  for (const f of changedDraftFields(base, mine)) {
    out[f] = mine[f]
    if (f === 'price') out.priceCurrency = mine.priceCurrency
  }
  return out
}

// ------------------------------------------------------------------------------------------------------------------ display of channel values

/** What would be published for a field, as text (price through the exact money formatter). */
export function effectiveText(field: ChannelFieldDto, locale?: string): string {
  const v = field.effective
  if (v === null || v === undefined || v === '') return 'Nothing'
  if (field.field === 'price') return isRecord(v) ? formatPriceJson(v, locale) : 'Nothing'
  if (field.field === 'keywords') return Array.isArray(v) && v.length > 0 ? v.join(', ') : 'Nothing'
  if (field.field === 'attributes' || field.field === 'policies') return isRecord(v) && Object.keys(v).length > 0 ? JSON.stringify(v) : 'Nothing'
  return typeof v === 'string' ? v : 'Nothing'
}
function formatPriceJson(v: Record<string, unknown>, locale?: string): string {
  return typeof v.minor === 'string' && typeof v.currency === 'string' ? formatPrice({ minor: v.minor, currency: v.currency } as MoneyJson, locale) : 'Nothing'
}
