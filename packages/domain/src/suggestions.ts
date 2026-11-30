// AI suggestion review rules (task C05): pure comparison of a stored suggestion with the product's current values, and the selection
// of fields to apply. No I/O. The suggestion itself is produced elsewhere (C04); this only decides what each field would do.
//
// Rules (docs/product-design.md 4.3: "never overwrite manual content silently", docs/requirements.md R07):
// - A field the suggestion does not provide (absent, null or blank) is `unavailable`: shown as unknown, never filled in.
// - `same`: applying changes nothing.
// - `stale`: the field was edited (by anyone but a suggestion apply) after the suggestion was generated. Applying it needs an explicit
//   confirmation for that field, whatever the field holds now.
// - `replaces`: the field holds a value that differs from the suggestion (title, description, category, condition; or an attribute
//   whose existing value differs). Applying overwrites it; the confirm step shows the before and after.
// - `adds`: the field is empty, or the suggestion only ADDS keywords/attributes. Nothing existing is overwritten.
// Keywords and attributes are additive: applying them keeps every existing entry, so manual content is never deleted by an apply.

export const SUGGESTION_FIELDS = ['title', 'description', 'category', 'condition', 'keywords', 'attributes'] as const
export type SuggestionField = (typeof SUGGESTION_FIELDS)[number]

/** Limits shared with the product patch schema (apps/web product-schemas.ts). */
export const SUGGESTION_LIMITS = { title: 200, description: 10_000, category: 100, condition: 60, keywords: 50, keyword: 60, attributeKeys: 50, attributeBytes: 16 * 1024 } as const

export type SuggestedAttributeValue = string | number | boolean | null

/** The validated payload of `ai_generations.validated_suggestions` (the Zod schema is `suggestionPayloadSchema` in packages/db). */
export type SuggestionContent = {
  title?: string | null
  description?: string | null
  category?: string | null
  condition?: string | null
  keywords?: string[] | null
  /** A null value means the model could not tell: it is shown as unknown and never applied. */
  attributes?: Record<string, SuggestedAttributeValue> | null
  /** Visible defects the model noticed (advisory; the product has no defects field). */
  defects?: string[] | null
  /** Facts the seller should check before listing (advisory). */
  verificationItems?: string[] | null
  /** Per-field note on how sure the model is (advisory). */
  uncertainty?: Partial<Record<SuggestionField, string>> | null
}

export type CurrentValues = {
  title: string | null
  description: string | null
  category: string | null
  condition: string | null
  keywords: readonly string[]
  attributes: Record<string, unknown>
}

export type FieldValue = string | null | string[] | Record<string, unknown>
export type FieldStatus = 'unavailable' | 'same' | 'adds' | 'replaces' | 'stale'

export type FieldComparison = {
  field: SuggestionField
  status: FieldStatus
  /** What the product holds now. */
  current: FieldValue
  /** What the suggestion proposes (the raw suggested value; null when unavailable). */
  suggested: FieldValue
  /** What the product would hold after applying this field (equals `current` when unavailable or same). */
  after: FieldValue
  /** Keywords added, or attribute keys added. */
  added: string[]
  /** Attribute keys whose existing value would change. */
  changed: string[]
  /** Attribute names the model listed without a value (it could not tell): shown as unknown, never applied. */
  unknown: string[]
  /** The field was edited after the suggestion was generated. */
  changedSince: boolean
  /** The model's own note about this field (advisory). */
  note: string | null
}

const blank = (v: string | null | undefined): boolean => v === null || v === undefined || v.trim() === ''
const text = (v: string | null | undefined): string | null => (blank(v) ? null : v!.trim())

// Stryker disable next-line all: compared against primitive suggested values only: key order cannot make a stored object equal a primitive, the sorting is defensive
const stable = (v: unknown): string => JSON.stringify(v, (_k, x) => (x && typeof x === 'object' && !Array.isArray(x) ? Object.fromEntries(Object.entries(x as object).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) : x))

const isSafeAttribute = (v: SuggestedAttributeValue): v is string | boolean | number => v !== null && (typeof v !== 'number' || Number.isSafeInteger(v))
/** Names that would reach the prototype of a plain object. Never merged, whatever the payload says. */
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

/** Appends the suggested keywords the product does not have yet (case-sensitive, like the product's own de-duplication), up to the limit. */
export function mergeKeywords(current: readonly string[], suggested: readonly string[], max: number = SUGGESTION_LIMITS.keywords): { after: string[]; added: string[] } {
  const after = [...current]
  const added: string[] = []
  for (const raw of suggested) {
    const keyword = raw.trim()
    if (!keyword || after.includes(keyword) || after.length >= max) continue
    after.push(keyword)
    added.push(keyword)
  }
  return { after, added }
}

/** Adds suggested attributes (unknown/null and non-integer numbers skipped); an existing key with a different value is overwritten and reported in `changed`. */
export function mergeAttributes(
  current: Record<string, unknown>,
  suggested: Record<string, SuggestedAttributeValue>,
  limits: { keys: number; bytes: number } = { keys: SUGGESTION_LIMITS.attributeKeys, bytes: SUGGESTION_LIMITS.attributeBytes },
): { after: Record<string, unknown>; added: string[]; changed: string[] } {
  const after: Record<string, unknown> = { ...current }
  const added: string[] = []
  const changed: string[] = []
  for (const [key, value] of Object.entries(suggested)) {
    if (!isSafeAttribute(value) || FORBIDDEN_KEYS.has(key)) continue
    const exists = Object.prototype.hasOwnProperty.call(current, key)
    if (exists && stable(current[key]) === stable(value)) continue
    if (!exists && Object.keys(after).length >= limits.keys) continue
    const candidate = Object.fromEntries([...Object.entries(after), [key, value]])
    if (JSON.stringify(candidate).length > limits.bytes) continue
    Object.defineProperty(after, key, { value, enumerable: true, writable: true, configurable: true })
    ;(exists ? changed : added).push(key)
  }
  return { after, added, changed }
}

/**
 * Compares every field of the suggestion with the product. `changedSince` is the set of fields edited after the suggestion was
 * generated (from the audit log). Always returns the six fields in a fixed order.
 */
export function compareSuggestion(current: CurrentValues, content: SuggestionContent, changedSince: ReadonlySet<SuggestionField> = new Set()): FieldComparison[] {
  return SUGGESTION_FIELDS.map((field): FieldComparison => {
    const note = text(content.uncertainty?.[field]) ?? null
    const since = changedSince.has(field)
    const base = { field, changedSince: since, note }
    let status: FieldStatus
    let currentValue: FieldValue
    let suggested: FieldValue = null
    let after: FieldValue
    let added: string[] = []
    let changed: string[] = []
    let unknown: string[] = []

    if (field === 'keywords') {
      currentValue = [...current.keywords]
      const list = (content.keywords ?? []).map((k) => k.trim()).filter(Boolean)
      suggested = list.length > 0 ? list : null
      const merged = mergeKeywords(current.keywords, list)
      after = merged.after
      added = merged.added
      status = list.length === 0 ? 'unavailable' : added.length === 0 ? 'same' : 'adds'
    } else if (field === 'attributes') {
      currentValue = { ...current.attributes }
      const entries = Object.entries(content.attributes ?? {}).filter(([k, v]) => isSafeAttribute(v) && !FORBIDDEN_KEYS.has(k))
      suggested = entries.length > 0 ? Object.fromEntries(entries) : null
      const merged = mergeAttributes(current.attributes, Object.fromEntries(entries) as Record<string, SuggestedAttributeValue>)
      after = merged.after
      added = merged.added
      changed = merged.changed
      unknown = Object.entries(content.attributes ?? {}).filter(([, v]) => v === null).map(([k]) => k)
      status = entries.length === 0 ? 'unavailable' : changed.length > 0 ? 'replaces' : added.length > 0 ? 'adds' : 'same'
    } else {
      currentValue = current[field]
      const value = text(content[field])
      suggested = value
      after = value ?? current[field]
      status = value === null ? 'unavailable' : text(current[field]) === value ? 'same' : blank(current[field]) ? 'adds' : 'replaces'
    }
    if (since && (status === 'adds' || status === 'replaces')) status = 'stale'
    return { ...base, status, current: currentValue, suggested, after: status === 'unavailable' || status === 'same' ? currentValue : after, added, changed, unknown }
  })
}

export type FieldPatch = {
  title?: string
  description?: string
  category?: string
  condition?: string
  keywords?: string[]
  attributes?: Record<string, unknown>
}

export type Selection =
  | { ok: true; patch: FieldPatch; apply: SuggestionField[]; skipped: SuggestionField[] }
  | { ok: false; reason: 'nothing_selected' | 'field_not_suggested' | 'stale_unconfirmed'; fields: SuggestionField[] }

/**
 * Turns the owner's selection into a patch. Only selected fields enter it. A selected field the suggestion does not provide is refused
 * (`field_not_suggested`); a selected `stale` field must also be in `confirmStale` (`stale_unconfirmed`); a selected field that already
 * matches is skipped. Confirming a field that is not stale is harmless.
 */
// Stryker disable next-line ArrayDeclaration: a placeholder string in the default list never equals a real field name
export function selectFields(comparisons: readonly FieldComparison[], selected: readonly SuggestionField[], confirmStale: readonly SuggestionField[] = []): Selection {
  const chosen = SUGGESTION_FIELDS.filter((f) => selected.includes(f))
  if (chosen.length === 0) return { ok: false, reason: 'nothing_selected', fields: [] }
  const by = new Map(comparisons.map((c) => [c.field, c]))
  const missing = chosen.filter((f) => by.get(f)?.status === 'unavailable' || !by.has(f))
  if (missing.length > 0) return { ok: false, reason: 'field_not_suggested', fields: missing }
  const unconfirmed = chosen.filter((f) => by.get(f)!.status === 'stale' && !confirmStale.includes(f))
  if (unconfirmed.length > 0) return { ok: false, reason: 'stale_unconfirmed', fields: unconfirmed }
  const skipped = chosen.filter((f) => by.get(f)!.status === 'same')
  const apply = chosen.filter((f) => !skipped.includes(f))
  const patch: FieldPatch = {}
  for (const field of apply) {
    const after = by.get(field)!.after
    // Stryker disable ConditionalExpression,StringLiteral: the generic branch below assigns the same property, so skipping a specific branch gives the same patch
    if (field === 'keywords') patch.keywords = after as string[]
    else if (field === 'attributes') patch.attributes = after as Record<string, unknown>
    // Stryker restore ConditionalExpression,StringLiteral
    else patch[field] = after as string
  }
  return { ok: true, patch, apply, skipped }
}

/** The label used for a field in messages. */
export const SUGGESTION_FIELD_LABELS: Record<SuggestionField, string> = {
  title: 'Title', description: 'Description', category: 'Category', condition: 'Condition', keywords: 'Keywords', attributes: 'Attributes',
}

// --------------------------------------------------------------------------------------------------------------- regeneration

export type RegenerationReason =
  /** Allowed: no suggestion has been made yet. */
  | 'no_suggestion'
  /** Allowed: the last attempt failed (or its saved result could not be read). */
  | 'previous_failed'
  /** Allowed: photos or the title changed since the last successful suggestion. */
  | 'inputs_changed'
  /** Refused: the owner dismissed the last suggestion and nothing changed since. The same input has the same stored result (one call per unchanged input: the unique key would collide), so asking again would only bring the dismissed result back; it is refused (C04, issue #33). A changed photo or title allows a new request. */
  | 'dismissed'
  /** Refused: AI is off or not set up for this workspace. */
  | 'ai_disabled'
  /** Refused: a generation is already running. */
  | 'generation_in_progress'
  /** Refused: a request is already recorded and has not been picked up yet. */
  | 'already_requested'
  /** Refused: nothing the suggestion was based on changed; the saved result is reused (no new call, no cost). */
  | 'unchanged_input'

export type RegenerationInput = {
  aiEnabled: boolean
  /** The newest generation row: its status, or none. A succeeded row whose saved payload cannot be read counts as `failed`. */
  latest: 'none' | 'pending' | 'failed' | 'succeeded'
  /** The newest succeeded suggestion was dismissed by the owner. */
  dismissed: boolean
  /** Photos or title changed after the newest succeeded suggestion was generated. */
  inputsChanged: boolean
  /** A regeneration request is recorded and no generation has started since. */
  requested: boolean
}

export type RegenerationDecision = { allowed: boolean; reason: RegenerationReason }

/**
 * Whether a regeneration may be requested (R07, N04: one successful call per unchanged input, results are cached). Order matters:
 * a disabled AI and a running or already requested generation refuse first; then an unchanged, still-wanted suggestion is reused.
 */
export function decideRegeneration(input: RegenerationInput): RegenerationDecision {
  if (!input.aiEnabled) return { allowed: false, reason: 'ai_disabled' }
  if (input.latest === 'pending') return { allowed: false, reason: 'generation_in_progress' }
  if (input.requested) return { allowed: false, reason: 'already_requested' }
  if (input.latest === 'none') return { allowed: true, reason: 'no_suggestion' }
  if (input.latest === 'failed') return { allowed: true, reason: 'previous_failed' }
  if (input.inputsChanged) return { allowed: true, reason: 'inputs_changed' }
  if (input.dismissed) return { allowed: false, reason: 'dismissed' }
  return { allowed: false, reason: 'unchanged_input' }
}
