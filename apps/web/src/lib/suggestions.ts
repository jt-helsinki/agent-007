// Pure helpers of the AI suggestion review panel (task C05): wording, default selection, the summary of a selection. No React, no I/O.
// Copy is plain: it says what happens to the product. A value the model did not provide is "unknown", never a guess.
import { SUGGESTION_FIELD_LABELS, SUGGESTION_FIELDS, type FieldStatus, type RegenerationReason, type SuggestionField } from '@marketplace/domain'
import type { Json } from '../server/product-dto'
import type { SuggestionFieldDto, SuggestionPanelDto } from '../server/suggestion-dto'
import { AI_FAILURE_CODES, type AiFailureCode } from '../server/suggestion-schemas'
import { browserLocale } from './format'

export const fieldLabel = (field: SuggestionField): string => SUGGESTION_FIELD_LABELS[field]

/** Whether a field can be ticked at all: there is something to apply. */
export const isSelectable = (f: Pick<SuggestionFieldDto, 'status'>): boolean => f.status === 'adds' || f.status === 'replaces' || f.status === 'stale'

export const STATUS_TEXT: Record<FieldStatus, string> = {
  adds: 'Fills an empty field or adds to it',
  replaces: 'Replaces the current value',
  stale: 'You edited this after the suggestion was made',
  same: 'Already matches the product',
  unavailable: 'Not suggested (unknown)',
}

/** Short label shown beside the field name (text plus icon in the UI; never colour alone). */
export const STATUS_LABEL: Record<FieldStatus, string> = {
  adds: 'New', replaces: 'Replaces', stale: 'You edited', same: 'Matches', unavailable: 'Unknown',
}

/** Ticked when the panel opens: only fields that add to an empty or additive field. Replacing or edited-since fields are the owner's decision. */
export function defaultSelection(fields: readonly SuggestionFieldDto[]): SuggestionField[] {
  return SUGGESTION_FIELDS.filter((field) => fields.find((f) => f.field === field)?.status === 'adds')
}

export const selectedStale = (fields: readonly SuggestionFieldDto[], selected: readonly SuggestionField[]): SuggestionField[] =>
  fields.filter((f) => f.status === 'stale' && selected.includes(f.field)).map((f) => f.field)

export const EMPTY = 'Empty'
export const UNKNOWN = 'Unknown'

const scalar = (v: Json | undefined): string => (v === null || v === undefined ? UNKNOWN : typeof v === 'string' ? v : JSON.stringify(v))

/** Lines of key and value for an attributes object. */
export const attributeLines = (value: Json): { key: string; value: string }[] =>
  value && typeof value === 'object' && !Array.isArray(value) ? Object.entries(value).map(([key, v]) => ({ key, value: scalar(v) })) : []

export const keywordList = (value: Json): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [])

/** What applying this field does, in one plain sentence (used in the confirm step and read by screen readers). */
export function describeChange(f: SuggestionFieldDto): string {
  if (f.field === 'keywords') return f.added.length > 0 ? `Adds ${f.added.join(', ')}. Existing keywords stay.` : 'No change.'
  if (f.field === 'attributes') {
    const current = f.current && typeof f.current === 'object' && !Array.isArray(f.current) ? f.current : {}
    const after = f.after && typeof f.after === 'object' && !Array.isArray(f.after) ? f.after : {}
    const parts = [
      ...f.added.map((k) => `adds ${k}: ${scalar(after[k])}`),
      ...f.changed.map((k) => `changes ${k} from ${scalar(current[k])} to ${scalar(after[k])}`),
    ]
    return parts.length > 0 ? `${parts.join('; ').replace(/^./, (c) => c.toUpperCase())}. Other attributes stay.` : 'No change.'
  }
  const before = typeof f.current === 'string' && f.current.trim() ? f.current : EMPTY
  return `${before} to ${scalar(f.after)}`
}

/** Plain sentence for each reason a regeneration is allowed or refused. */
export const REGENERATION_TEXT: Record<RegenerationReason, string> = {
  no_suggestion: 'No suggestion has been made yet. A request would use the photos and the title.',
  previous_failed: 'The last attempt failed. A new request would make one new AI call.',
  inputs_changed: 'Photos or the title changed after this suggestion was made. A new request would make one AI call.',
  dismissed: 'Not available: you dismissed this suggestion and nothing changed since. Change a photo or the title to request a new one.',
  ai_disabled: 'Not available: AI suggestions are off for this workspace.',
  generation_in_progress: 'Not available: a suggestion is being generated.',
  already_requested: 'Not available: a request is already recorded.',
  unchanged_input: 'Not needed: the photos and title are the same as when this suggestion was made, so the saved suggestion is reused at no cost. Change a photo or the title to request a new one.',
}

/** Said after a request is recorded: the worker picks it up (task C04); the result, or the reason it failed, appears in this panel. */
export const RECORDED_TEXT = 'Requested. The result appears here when it is ready.'

/** "title and category", "title, category and keywords" in the viewer's language. */
export function formatList(items: readonly string[], locale: string = browserLocale()): string {
  try {
    return new Intl.ListFormat(locale, { style: 'long', type: 'conjunction' }).format(items)
  } catch {
    return items.join(', ')
  }
}

/** Label of the agreement checkbox of an edited-since field. Keywords and attributes are only ever added to, never replaced. */
export const agreementLabel = (field: SuggestionField): string =>
  field === 'keywords' || field === 'attributes'
    ? `Apply anyway: I edited ${fieldLabel(field).toLowerCase()} after this suggestion was made`
    : `Replace my edit of ${fieldLabel(field).toLowerCase()}`

/** Millionths of a currency as text, such as "€0.0123". Exact (decimal string through Intl), never a float of the micros. */
export function formatCostMicros(micros: string, currency: string, locale: string = browserLocale()): string {
  if (!/^\d{1,20}$/.test(micros)) return '—'
  const padded = micros.padStart(7, '0')
  const whole = padded.slice(0, -6)
  const fraction = padded.slice(-6).replace(/0+$/, '').padEnd(2, '0')
  const decimal = `${whole}.${fraction}`
  try {
    return new Intl.NumberFormat(locale, { style: 'currency', currency, minimumFractionDigits: 2, maximumFractionDigits: 6 }).format(decimal as unknown as number)
  } catch {
    return `${decimal} ${currency}`
  }
}

export function costSentence(regenerate: SuggestionPanelDto['regenerate'], locale?: string): string {
  if (!regenerate.allowed) return ''
  return regenerate.lastCost
    ? `The last run cost about ${formatCostMicros(regenerate.lastCost.micros, regenerate.lastCost.currency, locale)}. The cost of a new run is recorded after it finishes.`
    : 'The cost is not known in advance. It is recorded after the run.'
}

const FAILURE_TEXT: Record<AiFailureCode, string> = {
  provider_timeout: 'The AI provider did not answer in time.',
  timeout: 'The AI provider did not answer in time.',
  rate_limited: 'The AI provider asked us to slow down.',
  provider_error: 'The AI provider reported an error.',
  invalid_output: 'The AI provider returned a result that did not pass validation.',
  budget_exceeded: 'The AI budget limit was reached.',
  images_unavailable: 'The photos could not be read for the request.',
  superseded: 'The photos or title changed while the request was running, so it was replaced.',
}

export function failureText(errorCode: string | null, reason: 'failed' | 'unreadable'): string {
  if (reason === 'unreadable') return 'The saved suggestion could not be read, so none of it is used.'
  return ((AI_FAILURE_CODES as readonly string[]).includes(errorCode ?? '') && FAILURE_TEXT[errorCode as AiFailureCode]) || 'The request failed.'
}

export const AI_OFF_TEXT = {
  disabled: 'AI suggestions are turned off for this workspace.',
  not_configured: 'AI suggestions are not set up yet.',
} as const
