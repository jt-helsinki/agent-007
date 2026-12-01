// Channel overrides (task M04): per-account values that replace the product's shared (canonical) values for ONE listing. They live in
// `listings.overrides` (a JSON object), are part of the revision payload (`ListingPayload.overrides`, so a change makes an approval stale)
// and inherit by default: a field is overridden only while its key is present.
//
// Rules in one place
//  - Fields: title, description, price, category, condition, attributes, keywords (tags), shipping (profile id), policies.
//  - A BLANK override (empty or blank text, empty list or object) is not an override: it means "inherit" (the same rule as `canPublish`'s
//    channel fields) and clears the key. A patch value of `null` clears it explicitly.
//  - `attributes` MERGE over the product's attributes key by key (the override wins); every other field replaces the product value.
//  - Keys of `overrides` this module does not know (`providerFields` and others written by other tasks) are preserved untouched.
//  - Values are canonical-JSON compatible (no floats), bounded, and money is `{ minor: "1999", currency }` with a non-negative amount.
import { canonicalJson, type CanonicalValue } from './canonical.ts'
import { moneyFromJSON, moneyToJSON, type Money } from './money.ts'
import type { JsonObject, MaterialContent } from './revision.ts'

export const CHANNEL_FIELDS = ['title', 'description', 'price', 'category', 'condition', 'attributes', 'keywords', 'shipping', 'policies'] as const
export type ChannelField = (typeof CHANNEL_FIELDS)[number]
export const isChannelField = (value: unknown): value is ChannelField => (CHANNEL_FIELDS as readonly unknown[]).includes(value)

export const OVERRIDE_LIMITS = {
  title: 200, description: 10_000, category: 200, condition: 60, keywords: 50, keyword: 60, attributes: 50, attributeKey: 60, attributesBytes: 16 * 1024,
  shipping: 100, policies: 10, policyKey: 40, policyValue: 100,
} as const

export type OverrideIssueCode = 'unknown_field' | 'invalid_value' | 'too_long' | 'too_many' | 'negative_price'
export type OverrideIssue = { readonly field: string; readonly code: OverrideIssueCode }

export type OverridePatchResult =
  | { readonly ok: true; readonly set: { readonly [field: string]: CanonicalValue }; readonly clear: readonly ChannelField[] }
  | { readonly ok: false; readonly issues: readonly OverrideIssue[] }

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v) && Object.getPrototypeOf(v) === Object.prototype
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
const POLICY_KEY = /^[a-z][a-z0-9_]{0,39}$/
// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/

type Normalised = { readonly kind: 'set'; readonly value: CanonicalValue } | { readonly kind: 'clear' } | { readonly kind: 'issue'; readonly code: OverrideIssueCode }
const set = (value: CanonicalValue): Normalised => ({ kind: 'set', value })
const CLEAR: Normalised = { kind: 'clear' }
const issue = (code: OverrideIssueCode): Normalised => ({ kind: 'issue', code })

function text(value: unknown, max: number): Normalised {
  if (typeof value !== 'string') return issue('invalid_value')
  const trimmed = value.trim()
  if (trimmed === '') return CLEAR
  if (CONTROL.test(trimmed)) return issue('invalid_value')
  return trimmed.length > max ? issue('too_long') : set(trimmed)
}

function normalise(field: ChannelField, value: unknown): Normalised {
  if (value === null) return CLEAR
  switch (field) {
    case 'title': return text(value, OVERRIDE_LIMITS.title)
    case 'description': return text(value, OVERRIDE_LIMITS.description)
    case 'category': return text(value, OVERRIDE_LIMITS.category)
    case 'condition': return text(value, OVERRIDE_LIMITS.condition)
    case 'shipping': return text(value, OVERRIDE_LIMITS.shipping)
    case 'price': {
      if (!isObject(value)) return issue('invalid_value')
      try {
        const money = moneyFromJSON(value)
        return money.minor < 0n ? issue('negative_price') : set(moneyToJSON(money) as unknown as CanonicalValue)
      } catch {
        return issue('invalid_value')
      }
    }
    case 'keywords': {
      if (!Array.isArray(value)) return issue('invalid_value')
      const out: string[] = []
      for (const item of value) {
        const t = text(item, OVERRIDE_LIMITS.keyword)
        if (t.kind === 'issue') return t
        if (t.kind === 'set' && !out.includes(t.value as string)) out.push(t.value as string)
      }
      if (out.length > OVERRIDE_LIMITS.keywords) return issue('too_many')
      return out.length === 0 ? CLEAR : set(out)
    }
    case 'attributes': {
      if (!isObject(value)) return issue('invalid_value')
      const entries = Object.entries(value)
      if (entries.length === 0) return CLEAR
      if (entries.length > OVERRIDE_LIMITS.attributes) return issue('too_many')
      const out: Record<string, CanonicalValue> = {}
      for (const [key, item] of entries) {
        if (key.length === 0 || key.length > OVERRIDE_LIMITS.attributeKey || FORBIDDEN_KEYS.has(key)) return issue('invalid_value')
        const ok = typeof item === 'string' || typeof item === 'boolean' || (typeof item === 'number' && Number.isSafeInteger(item)) || (Array.isArray(item) && item.every((x) => typeof x === 'string'))
        if (!ok) return issue('invalid_value')
        out[key] = item as CanonicalValue
      }
      try {
        if (canonicalJson(out).length > OVERRIDE_LIMITS.attributesBytes) return issue('too_long')
      } catch {
        return issue('invalid_value')
      }
      return set(out)
    }
    case 'policies': {
      if (!isObject(value)) return issue('invalid_value')
      const entries = Object.entries(value)
      if (entries.length === 0) return CLEAR
      if (entries.length > OVERRIDE_LIMITS.policies) return issue('too_many')
      const out: Record<string, CanonicalValue> = {}
      for (const [key, item] of entries) {
        if (!POLICY_KEY.test(key) || typeof item !== 'string' || item.trim() === '' || item.length > OVERRIDE_LIMITS.policyValue || CONTROL.test(item)) return issue('invalid_value')
        out[key] = item.trim()
      }
      return set(out)
    }
  }
}

/** Validates and normalises a patch (`{ field: value | null }`). Every problem is reported (field and code, never the value). */
export function normalizeOverridePatch(patch: unknown): OverridePatchResult {
  if (!isObject(patch)) return { ok: false, issues: [{ field: '$', code: 'invalid_value' }] }
  const issues: OverrideIssue[] = []
  const setValues: Record<string, CanonicalValue> = {}
  const clear: ChannelField[] = []
  for (const [field, value] of Object.entries(patch)) {
    if (!isChannelField(field)) {
      issues.push({ field: field.slice(0, 40), code: 'unknown_field' })
      continue
    }
    if (value === undefined) continue
    const n = normalise(field, value)
    if (n.kind === 'issue') issues.push({ field, code: n.code })
    else if (n.kind === 'clear') clear.push(field)
    else setValues[field] = n.value
  }
  return issues.length > 0 ? { ok: false, issues } : { ok: true, set: setValues, clear }
}

/** The overrides object after the patch: set keys written, cleared keys removed, every other key (also unknown ones) kept. */
export function applyOverridePatch(current: JsonObject, patch: Extract<OverridePatchResult, { ok: true }>): JsonObject {
  const next: Record<string, CanonicalValue | undefined> = { ...current }
  for (const field of patch.clear) delete next[field]
  for (const [field, value] of Object.entries(patch.set)) next[field] = value
  return next
}

/** Names of the channel fields whose override differs between two overrides objects (compared canonically). Sorted by `CHANNEL_FIELDS`. */
export function changedOverrideFields(before: JsonObject, after: JsonObject): ChannelField[] {
  const same = (a: unknown, b: unknown): boolean => (a === undefined || b === undefined ? a === b : canonicalJson(a) === canonicalJson(b))
  return CHANNEL_FIELDS.filter((f) => !same(before[f], after[f]))
}

const present = (value: unknown): boolean => value !== undefined && value !== null

export type ChannelFieldView = {
  readonly field: ChannelField
  /** The product's shared value (null: none). Price as `{ minor, currency }`. */
  readonly inherited: CanonicalValue
  /** The channel's own value; absent (undefined) while inherited. */
  readonly override: CanonicalValue | undefined
  /** What would be published: the override, or the inherited value (attributes: merged key by key). */
  readonly effective: CanonicalValue
  readonly overridden: boolean
}

const inheritedOf = (content: MaterialContent, field: ChannelField): CanonicalValue => {
  switch (field) {
    case 'title': return content.title
    case 'description': return content.description
    case 'category': return content.category
    case 'condition': return content.condition
    case 'attributes': return content.attributes as CanonicalValue
    case 'keywords': return [...content.keywords]
    case 'price': return content.price ? (moneyToJSON(content.price) as unknown as CanonicalValue) : null
    case 'shipping': return null
    case 'policies': return null
  }
}

/** Per field: the inherited value, the override, the effective value and whether it is overridden. Pure. */
export function resolveChannelFields(content: MaterialContent, overrides: JsonObject): ChannelFieldView[] {
  return CHANNEL_FIELDS.map((field) => {
    const inherited = inheritedOf(content, field)
    const raw = overrides[field]
    const overridden = present(raw)
    let effective: CanonicalValue = overridden ? (raw as CanonicalValue) : inherited
    if (field === 'attributes' && overridden && isObject(raw)) effective = { ...(content.attributes as Record<string, CanonicalValue>), ...(raw as Record<string, CanonicalValue>) }
    return { field, inherited, override: overridden ? (raw as CanonicalValue) : undefined, effective, overridden }
  })
}

export type EffectiveChannelContent = {
  readonly title: string | null
  readonly description: string | null
  readonly price: Money | null
  readonly category: string | null
  readonly condition: string | null
  readonly attributes: JsonObject
  readonly keywords: readonly string[]
  readonly shipping: string | null
  readonly policies: Readonly<Record<string, string>>
}

const textOf = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v : null)

/** The typed effective values of a listing: what the worker's draft sends (`apps/worker/src/listings/draft.ts` uses this same function). */
export function effectiveChannelContent(content: MaterialContent, overrides: JsonObject): EffectiveChannelContent {
  let price: Money | null = content.price
  if (isObject(overrides.price)) {
    try {
      price = moneyFromJSON(overrides.price as never)
    } catch {
      price = content.price
    }
  }
  const attributes: JsonObject = isObject(overrides.attributes) ? { ...content.attributes, ...(overrides.attributes as JsonObject) } : content.attributes
  const keywords = Array.isArray(overrides.keywords) ? (overrides.keywords as unknown[]).filter((k): k is string => typeof k === 'string') : content.keywords
  const policies: Record<string, string> = {}
  if (isObject(overrides.policies)) for (const [k, v] of Object.entries(overrides.policies)) if (typeof v === 'string') policies[k] = v
  return {
    title: textOf(overrides.title) ?? content.title,
    description: textOf(overrides.description) ?? content.description,
    price,
    category: textOf(overrides.category) ?? content.category,
    condition: textOf(overrides.condition) ?? content.condition,
    attributes,
    keywords,
    shipping: textOf(overrides.shipping),
    policies,
  }
}
