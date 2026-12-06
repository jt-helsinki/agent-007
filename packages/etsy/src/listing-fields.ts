// Draft to Etsy listing fields, and the LOCAL Etsy rules (task E04). Pure.
// Etsy-only values travel in the draft's `providerFields` (decision #133: per listing, never defaulted, never inferred):
//   who_made, when_made, is_supply (eligibility, all three required), tags, materials, should_auto_renew, is_taxable (optional).
// Policies: `shipping` = shipping profile id (required), `fulfilment` = processing profile (`readiness_state_id`, required), `returns` =
// return policy id (optional). The category is a seller taxonomy id. Enumerations are the spec's (docs/etsy-prerequisites.md section 5).
import { checkDraftAgainstManifest, issue, type CapabilityManifest, type ListingDraft, type ListingPatch, type ValidationIssue } from '@marketplace/integrations'
import type { FormValue } from './http.ts'
import { decimalOf } from './mapping.ts'

export const WHO_MADE = ['i_did', 'someone_else', 'collective'] as const
/** The spec's `when_made` enum (it tops out at 2020_2026 and needs re-checking each year). */
export const WHEN_MADE = [
  'made_to_order', '2020_2026', '2010_2019', '2007_2009', 'before_2007', '2000_2006', '1990s', '1980s', '1970s', '1960s', '1950s', '1940s',
  '1930s', '1920s', '1910s', '1900s', '1800s', '1700s', 'before_1700',
] as const

const ID = /^[1-9]\d{0,17}$/
export const isEtsyId = (value: unknown): value is string => typeof value === 'string' && ID.test(value)

// Title: letters, numbers, punctuation, maths symbols, spaces and the three marks; `%`, `:`, `&` and `+` at most once each (spec, createDraftListing).
const TITLE_FORBIDDEN = /[^\p{L}\p{Nd}\p{P}\p{Sm}\p{Zs}™©®]/u
const ONCE_ONLY = ['%', ':', '&', '+'] as const
// Tags: letters, numbers, whitespace, `-`, `'` and the three marks. Materials: letters, numbers, whitespace (spec).
const TAG = /^[\p{L}\p{N}\s\-'™©®]+$/u
const MATERIAL = /^[\p{L}\p{N}\s]+$/u

export type EtsyProviderFields = {
  readonly who_made?: (typeof WHO_MADE)[number]
  readonly when_made?: (typeof WHEN_MADE)[number]
  readonly is_supply?: boolean
  readonly tags?: readonly string[]
  readonly materials?: readonly string[]
  readonly should_auto_renew?: boolean
  readonly is_taxable?: boolean
}

const stringList = (value: unknown, pattern: RegExp): string[] | null =>
  Array.isArray(value) && value.every((v) => typeof v === 'string' && v.trim().length > 0 && pattern.test(v)) ? value.map((v) => (v as string).trim()) : null

/** Reads the Etsy provider fields; `requireEligibility` (create) reports the three eligibility fields when missing. */
export function readProviderFields(fields: Readonly<Record<string, unknown>>, requireEligibility: boolean): { values: EtsyProviderFields; issues: ValidationIssue[] } {
  const issues: ValidationIssue[] = []
  const values: { -readonly [K in keyof EtsyProviderFields]: EtsyProviderFields[K] } = {}
  const has = (k: string) => Object.hasOwn(fields, k)
  if (has('who_made')) {
    if ((WHO_MADE as readonly unknown[]).includes(fields.who_made)) values.who_made = fields.who_made as EtsyProviderFields['who_made']
    else issues.push(issue('providerFields.who_made', 'eligibility_invalid', 'error', 'Who made it must be one of the values Etsy offers.'))
  } else if (requireEligibility) issues.push(issue('providerFields.who_made', 'eligibility_missing', 'error', 'Etsy needs to know who made the item.'))
  if (has('when_made')) {
    if ((WHEN_MADE as readonly unknown[]).includes(fields.when_made)) values.when_made = fields.when_made as EtsyProviderFields['when_made']
    else issues.push(issue('providerFields.when_made', 'eligibility_invalid', 'error', 'When it was made must be one of the values Etsy offers.'))
  } else if (requireEligibility) issues.push(issue('providerFields.when_made', 'eligibility_missing', 'error', 'Etsy needs to know when the item was made.'))
  if (has('is_supply')) {
    if (typeof fields.is_supply === 'boolean') values.is_supply = fields.is_supply
    else issues.push(issue('providerFields.is_supply', 'eligibility_invalid', 'error', 'Whether the item is a craft supply must be yes or no.'))
  } else if (requireEligibility) issues.push(issue('providerFields.is_supply', 'eligibility_missing', 'error', 'Etsy needs to know whether the item is a craft supply.'))
  if (has('tags')) {
    const tags = stringList(fields.tags, TAG)
    if (tags === null) issues.push(issue('providerFields.tags', 'tags_invalid', 'error', 'Tags may hold only letters, numbers, spaces, hyphens and apostrophes.'))
    else values.tags = tags
  }
  if (has('materials')) {
    const materials = stringList(fields.materials, MATERIAL)
    if (materials === null) issues.push(issue('providerFields.materials', 'materials_invalid', 'error', 'Materials may hold only letters, numbers and spaces.'))
    else values.materials = materials
  }
  for (const flag of ['should_auto_renew', 'is_taxable'] as const) {
    if (!has(flag)) continue
    if (typeof fields[flag] === 'boolean') values[flag] = fields[flag] as boolean
    else issues.push(issue(`providerFields.${flag}`, 'value_invalid', 'error', 'This setting must be yes or no.'))
  }
  for (const key of Object.keys(fields)) {
    if (!['who_made', 'when_made', 'is_supply', 'tags', 'materials', 'should_auto_renew', 'is_taxable'].includes(key)) {
      issues.push(issue(`providerFields.${key.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 60)}`, 'field_unknown', 'warning', 'Etsy does not use this field; it is ignored.'))
    }
  }
  return { values, issues }
}

export function titleIssues(title: string): ValidationIssue[] {
  if (title.trim().length === 0) return []
  const out: ValidationIssue[] = []
  if (TITLE_FORBIDDEN.test(title)) out.push(issue('title', 'title_characters', 'error', 'The title holds a character Etsy does not accept.'))
  for (const mark of ONCE_ONLY) if (title.split(mark).length > 2) out.push(issue('title', 'title_characters', 'error', `Etsy accepts the character ${mark} at most once in a title.`))
  return out
}

/** Policies and category shape (ids only; their existence is checked against the shop by the adapter). */
export function policyIssues(policies: ListingDraft['policies'], requireAll: boolean): ValidationIssue[] {
  const out: ValidationIssue[] = []
  const check = (kind: 'shipping' | 'fulfilment' | 'returns', required: boolean, code: string, text: string) => {
    const value = policies[kind]
    if (value === undefined) {
      if (required) out.push(issue(`policies.${kind}`, code, 'error', text))
    } else if (!isEtsyId(value)) out.push(issue(`policies.${kind}`, 'policy_invalid', 'error', 'This is not an Etsy profile id.'))
  }
  check('shipping', requireAll, 'shipping_profile_required', 'Choose a shipping profile from the shop.')
  check('fulfilment', requireAll, 'processing_profile_required', 'Choose a processing profile from the shop.')
  check('returns', false, 'return_policy_required', 'Choose a return policy from the shop.')
  for (const kind of Object.keys(policies)) if (!['shipping', 'fulfilment', 'returns'].includes(kind)) out.push(issue(`policies.${kind}`, 'policy_unsupported', 'warning', 'Etsy does not use this policy; it is ignored.'))
  return out
}

/** The local checks of a whole draft: manifest limits, Etsy characters, eligibility, policies, at least one image (Etsy cannot publish without one). */
export function localDraftIssues(manifest: CapabilityManifest, draft: ListingDraft): ValidationIssue[] {
  const out = checkDraftAgainstManifest(manifest, draft)
  out.push(...titleIssues(draft.title))
  out.push(...readProviderFields(draft.providerFields, true).issues)
  out.push(...policyIssues(draft.policies, true))
  if (draft.categoryId !== null && !isEtsyId(draft.categoryId)) out.push(issue('categoryId', 'category_invalid', 'error', 'This is not an Etsy category id.'))
  if (draft.images.length === 0) out.push(issue('images', 'images_required', 'error', 'Etsy needs at least one photo to publish a listing.'))
  if (draft.video.length > 0) out.push(issue('video', 'video_unsupported', 'warning', 'Videos are not sent to Etsy yet.'))
  return out
}

/** Form fields of `createDraftListing` (spec: form encoded; price in major units; the marker in `materials` until the draft is complete). */
export function createForm(draft: ListingDraft, marker: string): Record<string, FormValue> {
  const p = readProviderFields(draft.providerFields, true).values
  return {
    quantity: draft.quantity,
    title: draft.title,
    description: draft.description,
    price: decimalOf(draft.price),
    who_made: p.who_made,
    when_made: p.when_made,
    is_supply: p.is_supply,
    taxonomy_id: draft.categoryId,
    shipping_profile_id: draft.policies.shipping,
    return_policy_id: draft.policies.returns,
    readiness_state_id: draft.policies.fulfilment,
    tags: p.tags,
    materials: [...(p.materials ?? []), marker],
    should_auto_renew: p.should_auto_renew,
    is_taxable: p.is_taxable,
    type: 'physical',
  }
}

/** Form fields of `updateListing` for the parts of a draft or patch the PATCH accepts (not price, quantity, SKU or processing profile). */
export function patchForm(patch: ListingPatch): Record<string, FormValue> {
  const out: Record<string, FormValue> = {}
  if (patch.title !== undefined) out.title = patch.title
  if (patch.description !== undefined) out.description = patch.description
  if (patch.categoryId !== undefined && patch.categoryId !== null) out.taxonomy_id = patch.categoryId
  if (patch.policies?.shipping !== undefined) out.shipping_profile_id = patch.policies.shipping
  if (patch.policies?.returns !== undefined) out.return_policy_id = patch.policies.returns
  if (patch.providerFields !== undefined) {
    const p = readProviderFields(patch.providerFields, false).values
    if (p.who_made !== undefined) out.who_made = p.who_made
    if (p.when_made !== undefined) out.when_made = p.when_made
    if (p.is_supply !== undefined) out.is_supply = p.is_supply
    if (p.tags !== undefined) out.tags = p.tags
    // Always sent with a patch that carries provider fields, so the create marker is cleared even when the owner has no materials.
    out.materials = p.materials ?? []
    if (p.should_auto_renew !== undefined) out.should_auto_renew = p.should_auto_renew
    if (p.is_taxable !== undefined) out.is_taxable = p.is_taxable
  }
  return out
}

/** The local checks of a patch (only what it carries). */
export function patchIssues(patch: ListingPatch, shopCurrency: string | null): ValidationIssue[] {
  const out: ValidationIssue[] = []
  if (patch.title !== undefined) {
    if (patch.title.trim().length === 0) out.push(issue('title', 'title_required', 'error', 'A title is required.'))
    out.push(...titleIssues(patch.title))
  }
  if (patch.providerFields !== undefined) out.push(...readProviderFields(patch.providerFields, false).issues)
  if (patch.policies !== undefined) out.push(...policyIssues(patch.policies, false))
  if (patch.categoryId !== undefined && patch.categoryId !== null && !isEtsyId(patch.categoryId)) out.push(issue('categoryId', 'category_invalid', 'error', 'This is not an Etsy category id.'))
  if (patch.price !== undefined && shopCurrency !== null && patch.price.currency !== shopCurrency) out.push(issue('price.currency', 'currency_mismatch', 'error', 'The price must be in the shop currency.'))
  if (patch.quantity !== undefined && (patch.quantity < 1 || patch.quantity > 999)) out.push(issue('quantity', 'quantity_out_of_range', 'error', 'The quantity must be between 1 and 999.'))
  if (patch.mode !== undefined && patch.mode !== 'fixed_price') out.push(issue('mode', 'mode_unsupported', 'error', 'Etsy listings have a fixed price.'))
  if (patch.video !== undefined && patch.video.length > 0) out.push(issue('video', 'video_unsupported', 'warning', 'Videos are not sent to Etsy yet.'))
  return out
}
