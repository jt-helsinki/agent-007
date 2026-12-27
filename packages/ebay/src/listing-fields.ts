// Draft to eBay listing fields, and the LOCAL eBay rules (task E02). Pure.
// eBay-only values travel in the draft's `providerFields` (never defaulted, never inferred): `contentLanguage` (the `Content-Language` header the contracts
// require on item and offer writes, e.g. `de-DE`), `brand`, `mpn`, `epid`, `ean`, `upc`, `isbn`, `conditionDescription`.
// Policies: `payment`, `fulfilment`, `returns` are the three business policy ids and `location` is the merchant location key; all four are required to publish.
// The marketplace is the account's region (`ctx.scope.region`), never a default.
import { checkDraftAgainstManifest, issue, type CapabilityManifest, type ListingDraft, type ListingPatch, type ValidationIssue } from '@marketplace/integrations'

/**
 * [D] error 25707 says "Only alphanumeric characters ... not exceed 50 characters". Our SKUs look like P-12, so hyphen and underscore are allowed here by owner decision
 * (2026-12-27); that eBay accepts them is [U] until the sandbox check. A refusal by eBay is a clean validation failure with nothing written.
 */
export const EBAY_SKU = /^[A-Za-z0-9_-]{1,50}$/
export const isEbaySku = (value: unknown): value is string => typeof value === 'string' && EBAY_SKU.test(value)
/** MarketplaceEnum values look like EBAY_US, EBAY_GB, EBAY_MOTORS_US ([D] contracts name EBAY_US, EBAY_CA, EBAY_GB); the full list is [U], so the shape is checked, not the list. */
export const MARKETPLACE_ID = /^EBAY_[A-Z]{2,}(_[A-Z]{2,})*$/
const CATEGORY_ID = /^[0-9]{1,20}$/
/** [adapter] policy ids are numeric strings and the location key at most 36 characters ([D] merchantLocationKey max length); the character set of both is [U]. */
const POLICY_ID = /^[0-9]{1,30}$/
const LOCATION_KEY = /^[A-Za-z0-9_-]{1,36}$/
const CONDITION = /^[A-Z][A-Z0-9_]{2,39}$/
const LANGUAGE = /^[a-z]{2,3}-[A-Z]{2}$/

export const isCategoryId = (value: unknown): value is string => typeof value === 'string' && CATEGORY_ID.test(value)

export type EbayProviderFields = {
  readonly contentLanguage?: string
  readonly brand?: string
  readonly mpn?: string
  readonly epid?: string
  readonly ean?: readonly string[]
  readonly upc?: readonly string[]
  readonly isbn?: readonly string[]
  readonly conditionDescription?: string
}
const KNOWN = ['contentLanguage', 'brand', 'mpn', 'epid', 'ean', 'upc', 'isbn', 'conditionDescription']

const text = (value: unknown, max: number): string | null => (typeof value === 'string' && value.trim().length > 0 && value.length <= max ? value.trim() : null)
const list = (value: unknown, max: number): string[] | null =>
  Array.isArray(value) && value.length > 0 && value.length <= 20 && value.every((v) => text(v, max) !== null) ? value.map((v) => (v as string).trim()) : null

/** Reads the eBay provider fields; `requireLanguage` (create) reports a missing `contentLanguage`. */
export function readProviderFields(fields: Readonly<Record<string, unknown>>, requireLanguage: boolean): { values: EbayProviderFields; issues: ValidationIssue[] } {
  const issues: ValidationIssue[] = []
  const values: { -readonly [K in keyof EbayProviderFields]: EbayProviderFields[K] } = {}
  const has = (k: string) => Object.hasOwn(fields, k)
  const bad = (k: string, what: string) => issues.push(issue(`providerFields.${k}`, 'value_invalid', 'error', `${what} is not valid.`))
  if (has('contentLanguage')) {
    if (typeof fields.contentLanguage === 'string' && LANGUAGE.test(fields.contentLanguage)) values.contentLanguage = fields.contentLanguage
    else issues.push(issue('providerFields.contentLanguage', 'language_invalid', 'error', 'The content language must look like en-US or de-DE.'))
  } else if (requireLanguage) issues.push(issue('providerFields.contentLanguage', 'language_missing', 'error', 'eBay needs the language of the listing text (for example en-US).'))
  for (const k of ['brand', 'mpn', 'epid', 'conditionDescription'] as const) {
    if (!has(k)) continue
    const v = text(fields[k], k === 'conditionDescription' ? 1000 : 65)
    if (v === null) bad(k, k)
    else values[k] = v
  }
  for (const k of ['ean', 'upc', 'isbn'] as const) {
    if (!has(k)) continue
    const v = list(fields[k], 20)
    if (v === null) bad(k, k)
    else values[k] = v
  }
  for (const key of Object.keys(fields)) if (!KNOWN.includes(key)) issues.push(issue(`providerFields.${key.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 60)}`, 'field_unknown', 'warning', 'eBay does not use this field; it is ignored.'))
  return { values, issues }
}

const POLICY_KINDS = ['payment', 'fulfilment', 'returns', 'location'] as const
/** Policies and location shape (ids only; their existence is checked by eBay at publish). */
export function policyIssues(policies: ListingDraft['policies'], requireAll: boolean): ValidationIssue[] {
  const out: ValidationIssue[] = []
  for (const kind of POLICY_KINDS) {
    const value = policies[kind]
    if (value === undefined) {
      if (requireAll) out.push(issue(`policies.${kind}`, `${kind}_required`, 'error', kind === 'location' ? 'Choose a merchant location from the account.' : `Choose a ${kind} business policy from the account.`))
    } else if (!(kind === 'location' ? LOCATION_KEY : POLICY_ID).test(value)) out.push(issue(`policies.${kind}`, 'policy_invalid', 'error', 'This is not an eBay policy or location id.'))
  }
  for (const kind of Object.keys(policies)) if (!(POLICY_KINDS as readonly string[]).includes(kind)) out.push(issue(`policies.${kind}`, 'policy_unsupported', 'warning', 'eBay does not use this policy; it is ignored.'))
  return out
}

export const marketplaceIssues = (region: string | null): ValidationIssue[] =>
  region !== null && MARKETPLACE_ID.test(region) ? [] : [issue('region', 'marketplace_required', 'error', 'The eBay account has no valid marketplace (site).')]

/** The local checks of a whole draft: manifest limits, SKU, marketplace, condition, policies, language, at least one image (eBay cannot publish without one). */
export function localDraftIssues(manifest: CapabilityManifest, draft: ListingDraft, region: string | null): ValidationIssue[] {
  const out = checkDraftAgainstManifest(manifest, draft)
  if (!isEbaySku(draft.sku)) out.push(issue('sku', 'sku_invalid', 'error', 'eBay accepts only letters and digits in a SKU, at most 50 characters.'))
  out.push(...marketplaceIssues(region))
  out.push(...readProviderFields(draft.providerFields, true).issues)
  out.push(...policyIssues(draft.policies, true))
  if (draft.categoryId !== null && !isCategoryId(draft.categoryId)) out.push(issue('categoryId', 'category_invalid', 'error', 'This is not an eBay category id.'))
  if (draft.condition !== null && !CONDITION.test(draft.condition)) out.push(issue('condition', 'condition_invalid', 'error', 'This is not an eBay condition value.'))
  if (draft.images.length === 0) out.push(issue('images', 'images_required', 'error', 'eBay needs at least one photo to publish a listing.'))
  if (draft.video.length > 0) out.push(issue('video', 'video_unsupported', 'warning', 'Videos are not sent to eBay yet.'))
  return out
}

/** The local checks of a patch (only what it carries). */
export function patchIssues(patch: ListingPatch): ValidationIssue[] {
  const out: ValidationIssue[] = []
  if (patch.title !== undefined && patch.title.trim().length === 0) out.push(issue('title', 'title_required', 'error', 'A title is required.'))
  if (patch.title !== undefined && patch.title.length > 80) out.push(issue('title', 'title_too_long', 'error', 'The title is longer than 80 characters.'))
  if (patch.providerFields !== undefined) out.push(...readProviderFields(patch.providerFields, false).issues)
  if (patch.policies !== undefined) out.push(...policyIssues(patch.policies, false))
  if (patch.categoryId !== undefined && patch.categoryId !== null && !isCategoryId(patch.categoryId)) out.push(issue('categoryId', 'category_invalid', 'error', 'This is not an eBay category id.'))
  if (patch.condition !== undefined && patch.condition !== null && !CONDITION.test(patch.condition)) out.push(issue('condition', 'condition_invalid', 'error', 'This is not an eBay condition value.'))
  if (patch.quantity !== undefined && (patch.quantity < 1 || patch.quantity > 9999)) out.push(issue('quantity', 'quantity_out_of_range', 'error', 'The quantity must be between 1 and 9999.'))
  if (patch.price !== undefined && BigInt(patch.price.minor) <= 0n) out.push(issue('price.minor', 'price_not_positive', 'error', 'The price must be greater than zero.'))
  if (patch.mode !== undefined && patch.mode !== 'fixed_price') out.push(issue('mode', 'mode_unsupported', 'error', 'eBay listings made here have a fixed price.'))
  if (patch.images !== undefined && patch.images.length === 0) out.push(issue('images', 'images_required', 'error', 'eBay needs at least one photo.'))
  if (patch.video !== undefined && patch.video.length > 0) out.push(issue('video', 'video_unsupported', 'warning', 'Videos are not sent to eBay yet.'))
  return out
}

/** Aspect name to string values ([D] `Product.aspects`: name-value pairs, values are arrays). */
export function aspectsOf(attributes: ListingDraft['attributes']): Record<string, string[]> {
  const out: Record<string, string[]> = {}
  for (const [name, raw] of Object.entries(attributes)) out[name] = (Array.isArray(raw) ? raw : [raw]).map((v) => String(v).trim()).filter((v) => v.length > 0)
  return out
}
