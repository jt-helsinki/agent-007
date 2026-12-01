// Approved listing revision -> the contract's `ListingDraft` (task M05). Pure. The adapter validates the result again (`callOperation` checks the shape).
import type { CapabilityManifest, ListingDraft, ListingPatch } from '@marketplace/integrations'
import { moneyToJSON, type ListingPayload } from '@marketplace/domain'

type Json = Record<string, unknown>
const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v)
const text = (v: unknown): string | null => (typeof v === 'string' && v.trim() !== '' ? v : null)

/** A per-account override wins over the payload value (the same rule as `canPublish`'s channel fields). */
const channel = (payload: ListingPayload, field: 'category' | 'condition'): string | null => {
  const override = payload.overrides[field]
  return text(override) ?? text(payload[field])
}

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
  if (payload.price === null) return { ok: false, code: 'price_missing' }
  const attributes: ListingDraft['attributes'] = {}
  for (const [key, value] of Object.entries(payload.attributes)) {
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') attributes[key] = value
    else if (Array.isArray(value) && value.every((v) => typeof v === 'string')) attributes[key] = value as string[]
  }
  const policies = isObject(payload.overrides.policies) ? (payload.overrides.policies as ListingDraft['policies']) : {}
  const providerFields = isObject(payload.overrides.providerFields) ? (payload.overrides.providerFields as ListingDraft['providerFields']) : {}
  return {
    ok: true,
    draft: {
      productId: input.productId,
      sku: input.sku,
      mode: manifest.listing.modes.includes('fixed_price') ? 'fixed_price' : (manifest.listing.modes[0] ?? 'fixed_price'),
      title: payload.title ?? '',
      description: payload.description ?? '',
      price: moneyToJSON(payload.price),
      quantity: Math.max(0, Math.min(input.available, manifest.limits.quantityMax, 1_000_000)),
      categoryId: channel(payload, 'category'),
      condition: channel(payload, 'condition'),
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
