// Local validation of one listing (task M04): what can be checked WITHOUT calling the marketplace, shown before publish and stored with an
// approval. Pure. The provider's own validation (`listing.validate`) runs in the worker at publish time and may find more; this list only
// ever says what we already know to be wrong or risky, and never invents a fact (a missing fact is an issue, not a guess).
//
// Every issue has a stable code (the UI maps codes to text; no code carries data), an optional payload field, a severity and a phase:
//   severity `error`   blocks publishing (and so the readiness of the listing); `warning` informs and never blocks.
//   phase    `content` is about what would be published and blocks APPROVAL when it is an error; `publish` is about the situation right now
//            (stock, account state): it blocks the publish command but not approval (approving content with zero stock is fine).
// Codes: title_required, price_required, price_not_positive, required_field_missing (field), title_too_long, description_too_long (limit),
// currency_unsupported, quantity_out_of_range, too_many_images, no_photos (warning), mode_unsupported, shipping_profile_unknown (field shipping),
// product_archived, product_sold, no_stock_available, account_disabled, account_reauth_required, account_unhealthy (warning), manifest_unavailable.
import type { AccountCapabilities } from './account-capabilities.ts'
import { requiredFieldsOfCapabilities } from './account-capabilities.ts'
import { effectiveChannelContent } from './channel-fields.ts'
import { buildListingPayload, missingChannelFields, type JsonObject, type MaterialContent } from './revision.ts'
import type { ACCOUNT_HEALTH } from './values.ts'

type AccountHealth = (typeof ACCOUNT_HEALTH)[number]

export const VALIDATION_ISSUE_CODES = [
  'title_required', 'price_required', 'price_not_positive', 'required_field_missing', 'title_too_long', 'description_too_long', 'currency_unsupported',
  'quantity_out_of_range', 'too_many_images', 'no_photos', 'mode_unsupported', 'shipping_profile_unknown',
  'product_archived', 'product_sold', 'no_stock_available', 'account_disabled', 'account_reauth_required', 'account_unhealthy', 'manifest_unavailable',
] as const
export type ValidationIssueCode = (typeof VALIDATION_ISSUE_CODES)[number]

export type LocalValidationIssue = {
  readonly code: ValidationIssueCode
  /** The payload field the issue is about (`category`, `price`, `shipping`...), else null. */
  readonly field: string | null
  readonly severity: 'error' | 'warning'
  readonly phase: 'content' | 'publish'
  /** The limit that was exceeded or the bound that was missed, for the codes that have one. */
  readonly limit?: number
}

export type LocalValidationInput = {
  readonly product: { readonly status: 'UNLISTED' | 'LISTED' | 'SOLD'; readonly archived: boolean; readonly available: number; readonly content: MaterialContent }
  readonly account: { readonly enabled: boolean; readonly health: AccountHealth }
  readonly caps: AccountCapabilities
  readonly overrides: JsonObject
  /** The shipping profile ids the account has loaded (`shipping_profiles`); null: none are known, so the override is not checked. */
  readonly knownShippingProfiles?: readonly string[] | null
}

export type LocalValidation = {
  /** No `error` issue at all (content and publish phases). */
  readonly ok: boolean
  /** No content-phase `error`: the content can be approved. */
  readonly approvable: boolean
  readonly issues: readonly LocalValidationIssue[]
  readonly requiredFields: readonly string[]
  readonly errorCount: number
  readonly warningCount: number
}

/** Pure. Collects EVERY issue, in a stable order (content first, in field order; then publish). */
export function validateListingLocally(input: LocalValidationInput): LocalValidation {
  const { product, account, caps } = input
  const issues: LocalValidationIssue[] = []
  const add = (code: ValidationIssueCode, phase: 'content' | 'publish', severity: 'error' | 'warning', field: string | null = null, limit?: number): void => {
    issues.push({ code, field, severity, phase, ...(limit === undefined ? {} : { limit }) })
  }
  const effective = effectiveChannelContent(product.content, input.overrides)
  const requiredFields = requiredFieldsOfCapabilities(caps)

  // content
  if (effective.title === null) add('title_required', 'content', 'error', 'title')
  else if (caps.limits.titleMaxLength !== null && effective.title.length > caps.limits.titleMaxLength) add('title_too_long', 'content', 'error', 'title', caps.limits.titleMaxLength)
  if (effective.description !== null && caps.limits.descriptionMaxLength !== null && effective.description.length > caps.limits.descriptionMaxLength) {
    add('description_too_long', 'content', 'error', 'description', caps.limits.descriptionMaxLength)
  }
  if (effective.price === null) add('price_required', 'content', 'error', 'price')
  else {
    if (effective.price.minor <= 0n) add('price_not_positive', 'content', 'error', 'price')
    if (caps.limits.currencies !== null && !caps.limits.currencies.includes(effective.price.currency)) add('currency_unsupported', 'content', 'error', 'price')
  }
  const payload = buildListingPayload(product.content, input.overrides)
  for (const field of missingChannelFields(payload, requiredFields)) add('required_field_missing', 'content', 'error', field)
  if (caps.known && caps.modes.length > 0 && !caps.modes.includes('fixed_price')) add('mode_unsupported', 'content', 'error')
  if (input.knownShippingProfiles && input.knownShippingProfiles.length > 0 && effective.shipping !== null && !input.knownShippingProfiles.includes(effective.shipping)) {
    add('shipping_profile_unknown', 'content', 'error', 'shipping')
  }
  const photos = product.content.images.length
  if (caps.limits.imagesMax !== null && photos > caps.limits.imagesMax) add('too_many_images', 'content', 'error', 'images', caps.limits.imagesMax)
  if (photos === 0 && (caps.limits.imagesMax === null || caps.limits.imagesMax > 0)) add('no_photos', 'content', 'warning', 'images')

  // publish-time situation
  if (!caps.known) add('manifest_unavailable', 'publish', 'error')
  if (product.archived) add('product_archived', 'publish', 'error')
  if (product.status === 'SOLD') add('product_sold', 'publish', 'error')
  if (product.available <= 0) add('no_stock_available', 'publish', 'error')
  else if (caps.limits.quantityMin !== null && product.available < caps.limits.quantityMin) add('quantity_out_of_range', 'publish', 'error', 'quantity', caps.limits.quantityMin)
  if (!account.enabled) add('account_disabled', 'publish', 'error')
  if (account.health === 'reauth_required') add('account_reauth_required', 'publish', 'error')
  else if (account.health === 'failing' || account.health === 'degraded') add('account_unhealthy', 'publish', 'warning')

  const errorCount = issues.filter((i) => i.severity === 'error').length
  return {
    ok: errorCount === 0,
    approvable: !issues.some((i) => i.severity === 'error' && i.phase === 'content'),
    issues,
    requiredFields,
    errorCount,
    warningCount: issues.length - errorCount,
  }
}
