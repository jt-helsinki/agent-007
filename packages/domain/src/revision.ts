// Listing revisions and approval (docs/architecture.md section 6, requirement R10).
//
// A revision is an immutable snapshot of the PAYLOAD that would be published to one account. Approval is bound to the revision:
// it records the product version it was made from and the SHA-256 hash of the canonical payload. An approval is CURRENT only while
// the payload computed from today's product content and the account's overrides hashes to the same value.
//
// THE VERSION RULE: `products.version` counts CONTENT edits only (any edit of a field in MATERIAL_FIELDS or
// NON_MATERIAL_CONTENT_FIELDS). Stock and status changes (STATE_FIELDS: on_hand, reserved, status, review status, archive) NEVER
// bump it. So a sale does not 409 the editor and does not touch approvals, and `operation_intents.expected_product_version` means
// "the content I acted on is still the content". A non-material content edit (location, cost, internal notes, ...) bumps the
// version but leaves the payload hash unchanged, so the approval stays valid: staleness is decided by the HASH; the recorded
// product version says which content generation was approved and may never be newer than the current one.
import { hashCanonical, type CanonicalValue } from './canonical.ts'
import { moneyToJSON, type Money } from './money.ts'

export const PAYLOAD_SCHEMA_VERSION = 1

/** The one definition of what the buyer sees. Changing any of these on an approved listing needs a new approval. */
export const MATERIAL_FIELDS = [
  'title', 'description', 'keywords', 'category', 'condition', 'attributes',
  'price', 'currency', // a currency change is a price change
  'images', // the order and which image is primary
  'overrides', // per-account overrides
] as const
/** Content edits that never reach the buyer: they bump `products.version` but do not invalidate approval. */
export const NON_MATERIAL_CONTENT_FIELDS = ['internalNotes', 'location', 'cost', 'sku', 'originalTitle'] as const
/** Stock and status: changed through the ledger and the state machines, they never bump `products.version`. */
export const STATE_FIELDS = ['onHand', 'reserved', 'status', 'reviewStatus', 'archivedAt'] as const

export type MaterialField = (typeof MATERIAL_FIELDS)[number]

export class RevisionError extends Error {
  readonly code: 'unknown_field'
  constructor(code: 'unknown_field', message: string) {
    super(message)
    this.name = 'RevisionError'
    this.code = code
  }
}

export type EditClassification = {
  readonly kind: 'none' | 'state_only' | 'non_material' | 'material'
  /** True when `products.version` must be bumped by the edit. */
  readonly bumpsVersion: boolean
  /** True when existing approvals are invalidated. */
  readonly invalidatesApproval: boolean
}

const MATERIAL = new Set<string>(MATERIAL_FIELDS)
const NON_MATERIAL = new Set<string>(NON_MATERIAL_CONTENT_FIELDS)
const STATE = new Set<string>(STATE_FIELDS)

/** Classifies a product edit by the names of the fields it changes. An unknown field name is an error: classify it first. */
export function classifyEdit(changedFields: readonly string[]): EditClassification {
  let material = false
  let content = false
  let state = false
  for (const field of changedFields) {
    if (MATERIAL.has(field)) material = content = true
    else if (NON_MATERIAL.has(field)) content = true
    else if (STATE.has(field)) state = true
    else throw new RevisionError('unknown_field', `field ${JSON.stringify(field)} is not classified as material, non-material or state`)
  }
  if (material) return { kind: 'material', bumpsVersion: true, invalidatesApproval: true }
  if (content) return { kind: 'non_material', bumpsVersion: true, invalidatesApproval: false }
  if (state) return { kind: 'state_only', bumpsVersion: false, invalidatesApproval: false }
  return { kind: 'none', bumpsVersion: false, invalidatesApproval: false }
}

export type JsonObject = { readonly [key: string]: CanonicalValue | undefined }
export type ImageRef = { readonly id: string; readonly primary: boolean }

/** The material content of a product (everything the buyer can see except per-account overrides). */
export type MaterialContent = {
  readonly title: string | null
  readonly description: string | null
  readonly keywords: readonly string[]
  readonly category: string | null
  readonly condition: string | null
  readonly attributes: JsonObject
  readonly price: Money | null
  /** In display order; array order is part of the payload. */
  readonly images: readonly ImageRef[]
}

export type ListingPayload = MaterialContent & { readonly overrides: JsonObject }

export const buildListingPayload = (content: MaterialContent, overrides: JsonObject = {}): ListingPayload => ({ ...content, overrides })

/** The JSON form of a payload (money as `{minor: string, currency}`): what is stored in `listing_revisions.payload` and hashed. */
export function payloadToJson(payload: ListingPayload): CanonicalValue {
  return {
    schemaVersion: PAYLOAD_SCHEMA_VERSION,
    title: payload.title,
    description: payload.description,
    keywords: [...payload.keywords],
    category: payload.category,
    condition: payload.condition,
    attributes: payload.attributes,
    price: payload.price ? moneyToJSON(payload.price) : null,
    images: payload.images.map((image) => ({ id: image.id, primary: image.primary })),
    overrides: payload.overrides,
  }
}

/** SHA-256 (lowercase hex, 64 characters) of the canonical JSON of the payload. Stable across runs; sensitive to every material field. */
export const payloadHash = (payload: ListingPayload): string => hashCanonical(payloadToJson(payload))

/** True when the edit changes what would be published (the approval no longer covers it). */
export const isMaterialEdit = (before: ListingPayload, after: ListingPayload): boolean => payloadHash(before) !== payloadHash(after)

export type RevisionRecord = {
  readonly productVersion: number
  readonly payload: ListingPayload
  readonly payloadHash: string
  /** approved_by and approved_at are both set. */
  readonly approved: boolean
}

export type ApprovalStatus = 'not_approved' | 'valid' | 'stale'

/** `current` is the product version and the hash of the payload computed from the product's content TODAY. */
export function approvalStatus(
  revision: Pick<RevisionRecord, 'approved' | 'productVersion' | 'payloadHash'>,
  current: { readonly productVersion: number; readonly payloadHash: string },
): ApprovalStatus {
  if (!revision.approved) return 'not_approved'
  if (revision.payloadHash !== current.payloadHash) return 'stale'
  if (revision.productVersion > current.productVersion) return 'stale' // approved against a version that does not exist yet
  return 'valid'
}

export type PublishBlock =
  | { readonly code: 'product_archived' }
  | { readonly code: 'product_sold' }
  | { readonly code: 'no_stock_available' }
  | { readonly code: 'account_disabled' }
  | { readonly code: 'revision_not_approved' }
  | { readonly code: 'approval_stale' }
  | { readonly code: 'revision_payload_corrupt' }
  | { readonly code: 'missing_channel_fields'; readonly fields: readonly string[] }

export type PublishDecision = { readonly ok: true } | { readonly ok: false; readonly blocks: readonly PublishBlock[] }

export type PublishProduct = {
  readonly status: 'UNLISTED' | 'LISTED' | 'SOLD'
  readonly archived: boolean
  readonly version: number
  /** on_hand - reserved. */
  readonly available: number
  readonly content: MaterialContent
}

export type PublishAccount = {
  readonly enabled: boolean
  readonly overrides: JsonObject
  /** Payload fields this channel needs (from the adapter capabilities), for example `category` or `condition`. */
  readonly requiredFields: readonly string[]
}

function isMissing(value: unknown): boolean {
  if (value === undefined || value === null) return true
  if (typeof value === 'string') return /^[\s ]*$/.test(value)
  // Stryker disable next-line ConditionalExpression: the object branch below gives the same answer for arrays (Object.keys of an empty array is empty)
  if (Array.isArray(value)) return value.length === 0
  if (typeof value === 'object') return Object.keys(value).length === 0
  return false
}

/** A channel field is the account override when set, otherwise the payload value. */
const channelValue = (payload: ListingPayload, field: string): unknown =>
  field in payload.overrides && !isMissing(payload.overrides[field]) ? payload.overrides[field] : (payload as Record<string, unknown>)[field]

/** The required channel fields (payload field names) that are blank in the payload, an account override counting over the product value. Task M04 reuses it for the local validation shown before publish. */
export const missingChannelFields = (payload: ListingPayload, requiredFields: readonly string[]): string[] =>
  requiredFields.filter((field) => isMissing(channelValue(payload, field)))

/**
 * May this revision be published to this account right now? Collects EVERY blocking reason (the UI shows them all).
 * Rules: the product is not archived and not SOLD and has stock available; the account is enabled; the revision is approved and the
 * approval matches the CURRENT payload (not an older one); the stored payload still hashes to its recorded hash; every channel
 * field the account requires is present in the revision (missing fields block publishing). Pure: it reads nothing and writes nothing,
 * and the worker repeats it with fresh data right before the side effect (architecture section 6, step 4).
 */
export function canPublish(revision: RevisionRecord, product: PublishProduct, account: PublishAccount): PublishDecision {
  const blocks: PublishBlock[] = []
  if (product.archived) blocks.push({ code: 'product_archived' })
  if (product.status === 'SOLD') blocks.push({ code: 'product_sold' })
  if (product.available <= 0) blocks.push({ code: 'no_stock_available' })
  if (!account.enabled) blocks.push({ code: 'account_disabled' })

  const storedHash = payloadHash(revision.payload)
  if (storedHash !== revision.payloadHash) blocks.push({ code: 'revision_payload_corrupt' })
  const current = payloadHash(buildListingPayload(product.content, account.overrides))
  const status = approvalStatus(revision, { productVersion: product.version, payloadHash: current })
  if (status === 'not_approved') blocks.push({ code: 'revision_not_approved' })
  else if (status === 'stale') blocks.push({ code: 'approval_stale' })

  const missing = missingChannelFields(revision.payload, account.requiredFields)
  if (missing.length > 0) blocks.push({ code: 'missing_channel_fields', fields: missing })
  return blocks.length === 0 ? { ok: true } : { ok: false, blocks }
}
