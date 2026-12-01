// Validation (task M01): a normalised draft is checked against provider rules and answered with structured field-level issues for
// the listing matrix. User data never makes validation throw: a malformed draft is itself an issue list.
import { z } from 'zod'
import { adapterError, type Err, type ValidationIssue, validationIssueSchema, MAX_ISSUES } from './errors.ts'
import { listingDraftSchema, type ListingDraft } from './draft.ts'
import type { CapabilityManifest } from './manifest.ts'
import { redactText } from './redact.ts'
import { isoTimestampSchema } from './common.ts'

export const validationReportSchema = z
  .strictObject({
    /** True when there is no `error` issue (warnings and info do not block). */
    valid: z.boolean(),
    issues: z.array(validationIssueSchema).max(MAX_ISSUES),
    checkedAt: isoTimestampSchema,
  })
  .refine((r) => r.valid === !r.issues.some((i) => i.severity === 'error'), { message: 'valid must equal "no error issue"', path: ['valid'] })
export type ValidationReport = z.infer<typeof validationReportSchema>

export const issue = (path: string, code: string, severity: ValidationIssue['severity'], message: string): ValidationIssue => ({
  path,
  code,
  severity,
  message: redactText(message) || 'See the field.',
})

export function buildReport(issues: readonly ValidationIssue[], checkedAt: string): ValidationReport {
  const bounded = issues.slice(0, MAX_ISSUES)
  return { valid: !bounded.some((i) => i.severity === 'error'), issues: bounded, checkedAt }
}

/** Dotted/bracketed path of a zod issue ("images[2].mimeType"); "$" for the root. */
export function zodPath(path: readonly PropertyKey[]): string {
  let out = ''
  for (const segment of path) {
    if (typeof segment === 'number') out += `[${segment}]`
    else out += `${out === '' ? '' : '.'}${String(segment).replace(/[^A-Za-z0-9_-]/g, '_')}`
  }
  return out === '' ? '$' : out.slice(0, 200)
}

/** Turns a zod failure into field-level issues (never includes the offending value). */
export function issuesFromZod(error: z.ZodError): ValidationIssue[] {
  return error.issues.slice(0, MAX_ISSUES).map((i) => issue(zodPath(i.path), 'invalid_shape', 'error', i.message))
}

/** A `validation_rejected` error for input that does not have the contract's shape. */
export const invalidShape = (error: z.ZodError): Err => ({ ok: false, error: adapterError('validation_rejected', { issues: issuesFromZod(error), message: 'The input does not match the adapter contract.' }) })

/**
 * Provider-neutral checks every adapter can reuse (and the core can run without a network call) against the capability manifest:
 * mode, currency, title and description length, quantity bounds, media counts, sizes and types, category and condition presence.
 * Pure. Adapters add provider-specific rules on top. Unknown data yields `invalid_shape` issues, never an exception.
 */
export function checkDraftAgainstManifest(manifest: CapabilityManifest, input: unknown): ValidationIssue[] {
  const parsed = listingDraftSchema.safeParse(input)
  if (!parsed.success) return issuesFromZod(parsed.error)
  const d: ListingDraft = parsed.data
  const out: ValidationIssue[] = []
  const lim = manifest.limits
  if (!manifest.listing.modes.includes(d.mode)) out.push(issue('mode', 'mode_unsupported', 'error', `This marketplace does not support the ${d.mode} listing mode.`))
  if (!lim.currencies.includes(d.price.currency)) out.push(issue('price.currency', 'currency_unsupported', 'error', `The currency ${d.price.currency} is not supported by this marketplace.`))
  if (BigInt(d.price.minor) <= 0n) out.push(issue('price.minor', 'price_not_positive', 'error', 'The price must be greater than zero.'))
  if (d.title.trim().length === 0) out.push(issue('title', 'title_required', 'error', 'A title is required.'))
  else if (d.title.length > lim.titleMaxLength) out.push(issue('title', 'title_too_long', 'error', `The title is longer than ${lim.titleMaxLength} characters.`))
  if (d.description.length > lim.descriptionMaxLength) out.push(issue('description', 'description_too_long', 'error', `The description is longer than ${lim.descriptionMaxLength} characters.`))
  if (d.quantity < lim.quantityMin || d.quantity > lim.quantityMax) out.push(issue('quantity', 'quantity_out_of_range', 'error', `The quantity must be between ${lim.quantityMin} and ${lim.quantityMax}.`))
  if (manifest.listing.requiresCategory && d.categoryId === null) out.push(issue('categoryId', 'category_required', 'error', 'A category is required.'))
  if (manifest.listing.requiresCondition && d.condition === null) out.push(issue('condition', 'condition_required', 'error', 'A condition is required.'))
  const media = (kind: 'images' | 'video', items: readonly ListingDraft['images'][number][], l: CapabilityManifest['limits']['images']) => {
    if (items.length > l.max) out.push(issue(kind, `${kind}_too_many`, 'error', `At most ${l.max} ${kind === 'images' ? 'images' : 'videos'} are allowed.`))
    items.forEach((m, i) => {
      if (m.bytes > l.maxBytes) out.push(issue(`${kind}[${i}].bytes`, `${kind}_too_large`, 'error', `The file is larger than ${l.maxBytes} bytes.`))
      if (!l.mimeTypes.includes(m.mimeType)) out.push(issue(`${kind}[${i}].mimeType`, `${kind}_type_unsupported`, 'error', `The file type ${m.mimeType} is not supported.`))
    })
  }
  media('images', d.images, lim.images)
  media('video', d.video, lim.video)
  return out
}
