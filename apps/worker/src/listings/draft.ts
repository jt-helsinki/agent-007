// Approved listing revision -> the contract's `ListingDraft` (task M05). Pure. The adapter validates the result again (`callOperation` checks the shape).
import type { CapabilityManifest, ListingDraft, ListingPatch } from '@marketplace/integrations'
import { effectiveChannelContent, moneyToJSON, type ListingPayload } from '@marketplace/domain'

type Json = Record<string, unknown>
const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v)

export type DraftInput = {
  readonly productId: string
  readonly sku: string
  readonly payload: ListingPayload
  readonly manifest: CapabilityManifest
  /** Stock available now (on_hand - reserved): the quantity offered. */
  readonly available: number
  readonly media: readonly { imageId: string; mimeType: string; bytes: number }[]
}

export type DraftResult = { readonly ok: true; readonly draft: ListingDraft } | { readonly ok: false; readonly code: 'price_missing' }

export function buildDraft(input: DraftInput): DraftResult {
  const { payload, manifest } = input
  // Channel overrides (task M04): title, description, price, category, condition, attributes (merged), shipping and policies of the listing win over the product's values.
  const effective = effectiveChannelContent(payload, payload.overrides)
  if (effective.price === null) return { ok: false, code: 'price_missing' }
  const attributes: ListingDraft['attributes'] = {}
  for (const [key, value] of Object.entries(effective.attributes)) {
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') attributes[key] = value
    else if (Array.isArray(value) && value.every((v) => typeof v === 'string')) attributes[key] = value as string[]
  }
  const policies = { ...(isObject(payload.overrides.policies) ? (payload.overrides.policies as ListingDraft['policies']) : {}), ...(effective.shipping !== null ? { shipping: effective.shipping } : {}) }
  const providerFields = isObject(payload.overrides.providerFields) ? (payload.overrides.providerFields as ListingDraft['providerFields']) : {}
  return {
    ok: true,
    draft: {
      productId: input.productId,
      sku: input.sku,
      mode: manifest.listing.modes.includes('fixed_price') ? 'fixed_price' : (manifest.listing.modes[0] ?? 'fixed_price'),
      title: effective.title ?? '',
      description: effective.description ?? '',
      price: moneyToJSON(effective.price),
      quantity: Math.max(0, Math.min(input.available, manifest.limits.quantityMax, 1_000_000)),
      categoryId: effective.category,
      condition: effective.condition,
      attributes,
      policies,
      images: input.media.map((m) => ({ imageId: m.imageId, mimeType: m.mimeType, bytes: m.bytes })),
      video: [],
      providerFields,
    },
  }
}

/** An update sends everything that can change; identity (product id, SKU) is not patchable. */
export function draftToPatch(draft: ListingDraft): ListingPatch {
  const { productId: _productId, sku: _sku, ...rest } = draft
  return rest
}

/** The payload fields an account's adapter requires, from its manifest (the rule `canPublish` checks with the revision). */
export const requiredFieldsOfManifest = (manifest: CapabilityManifest): string[] => [
  ...(manifest.listing.requiresCategory ? ['category'] : []),
  ...(manifest.listing.requiresCondition ? ['condition'] : []),
]
